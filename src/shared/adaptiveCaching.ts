/**
 * Cache TTL auto-adjustment (#1176).
 *
 * Wraps a {@link SorokitCache} and tunes the TTL of each entry type from its
 * hit rate: a type that is mostly hit is kept longer, one that is mostly missed
 * expires sooner. A TTL passed to `set`, or pinned with `setTtlOverride`, is
 * always used as given.
 *
 * A longer TTL means older data can be served, so give types whose data must be
 * fresh (balances, sequence numbers) an override or a low `maxTtlMs`.
 */

import type { SorokitCache } from "./cache";

export interface AdaptiveCacheOptions {
  /** Entry type of a key. Default: the part before the first ":". */
  typeOf?: (key: string) => string;
  /** TTL a type starts with. Default 5 minutes. */
  initialTtlMs?: number;
  /** Default 1 minute. */
  minTtlMs?: number;
  /** Default 24 hours. */
  maxTtlMs?: number;
  /** Lookups of a type between adjustments. Default 20. */
  windowSize?: number;
  /** Hit rate above which the TTL is increased. Default 0.8. */
  increaseAbove?: number;
  /** Hit rate below which the TTL is decreased. Default 0.2. */
  decreaseBelow?: number;
  /** Multiplier for each adjustment. Default 1.5. */
  factor?: number;
}

export interface AdaptiveTtlStats {
  ttlMs: number;
  overridden: boolean;
  hits: number;
  misses: number;
  /** Over all lookups; 0 before the first one. */
  hitRate: number;
  adjustments: number;
}

export interface AdaptiveCache extends SorokitCache {
  /** TTL that `set` would use now for this entry type. */
  getTtlMs(type: string): number;
  /** Pins a type's TTL; pass `undefined` to resume auto-adjustment. */
  setTtlOverride(type: string, ttlMs: number | undefined): void;
  getStats(): Record<string, AdaptiveTtlStats>;
}

interface TypeState {
  ttlMs: number;
  overrideMs?: number;
  hits: number;
  misses: number;
  windowHits: number;
  windowLookups: number;
  adjustments: number;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

export function createAdaptiveCache(cache: SorokitCache, options: AdaptiveCacheOptions = {}): AdaptiveCache {
  const {
    typeOf = (key: string) => key.split(":", 1)[0]!,
    initialTtlMs = 5 * 60_000,
    minTtlMs = 60_000,
    maxTtlMs = 24 * 60 * 60_000,
    windowSize = 20,
    increaseAbove = 0.8,
    decreaseBelow = 0.2,
    factor = 1.5,
  } = options;

  assertPositiveInteger(initialTtlMs, "initialTtlMs");
  assertPositiveInteger(minTtlMs, "minTtlMs");
  assertPositiveInteger(maxTtlMs, "maxTtlMs");
  assertPositiveInteger(windowSize, "windowSize");
  if (minTtlMs > maxTtlMs) throw new RangeError("minTtlMs must not exceed maxTtlMs");
  if (!(decreaseBelow >= 0 && decreaseBelow < increaseAbove && increaseAbove <= 1)) {
    throw new RangeError("thresholds must satisfy 0 <= decreaseBelow < increaseAbove <= 1");
  }
  if (!(Number.isFinite(factor) && factor > 1)) throw new RangeError("factor must be greater than 1");

  const clamp = (ttlMs: number) => Math.min(maxTtlMs, Math.max(minTtlMs, Math.round(ttlMs)));
  const states = new Map<string, TypeState>();

  const stateFor = (type: string): TypeState => {
    let state = states.get(type);
    if (!state) {
      state = { ttlMs: clamp(initialTtlMs), hits: 0, misses: 0, windowHits: 0, windowLookups: 0, adjustments: 0 };
      states.set(type, state);
    }
    return state;
  };

  const record = (state: TypeState, hit: boolean): void => {
    if (hit) state.hits += 1;
    else state.misses += 1;
    state.windowLookups += 1;
    if (hit) state.windowHits += 1;
    if (state.windowLookups < windowSize) return;

    const rate = state.windowHits / state.windowLookups;
    state.windowHits = 0;
    state.windowLookups = 0;
    if (state.overrideMs !== undefined) return;
    let next = state.ttlMs;
    if (rate > increaseAbove) next = clamp(state.ttlMs * factor);
    else if (rate < decreaseBelow) next = clamp(state.ttlMs / factor);
    if (next !== state.ttlMs) {
      state.ttlMs = next;
      state.adjustments += 1;
    }
  };

  const wrapped: AdaptiveCache = {
    get(key) {
      const value = cache.get(key);
      record(stateFor(typeOf(key)), value !== undefined && value !== null);
      return value;
    },
    set(key, value, ttlMs) {
      const state = stateFor(typeOf(key));
      cache.set(key, value, ttlMs ?? state.overrideMs ?? state.ttlMs);
    },
    invalidate: (key) => cache.invalidate(key),
    clear: () => cache.clear(),
    getTtlMs(type) {
      const state = stateFor(type);
      return state.overrideMs ?? state.ttlMs;
    },
    setTtlOverride(type, ttlMs) {
      if (ttlMs !== undefined) assertPositiveInteger(ttlMs, "ttlMs");
      const state = stateFor(type);
      if (ttlMs === undefined) delete state.overrideMs;
      else state.overrideMs = ttlMs;
    },
    getStats() {
      return Object.fromEntries(
        [...states].map(([type, state]) => {
          const lookups = state.hits + state.misses;
          return [
            type,
            {
              ttlMs: state.overrideMs ?? state.ttlMs,
              overridden: state.overrideMs !== undefined,
              hits: state.hits,
              misses: state.misses,
              hitRate: lookups === 0 ? 0 : state.hits / lookups,
              adjustments: state.adjustments,
            },
          ];
        }),
      );
    },
  };

  // Only offered when the underlying cache supports it, as callers check for it.
  if (cache.invalidateByPrefix) {
    wrapped.invalidateByPrefix = (prefix) => cache.invalidateByPrefix!(prefix);
  }
  return wrapped;
}
