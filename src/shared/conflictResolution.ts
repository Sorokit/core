/**
 * Conflict resolution for cache invalidation messages (#1179).
 *
 * When several instances share a cache, messages about the same key can arrive
 * late, out of order or with the same timestamp. Applying them in arrival order
 * would leave instances disagreeing, and could put an outdated value back after
 * it was invalidated. The resolver keeps the message that last won for each key
 * and decides every later one against it.
 *
 * Order (the default "last write wins"):
 *   1. higher `version` when both messages carry one, otherwise later `timestamp`;
 *   2. on a tie, "invalidate" beats "update" (dropping is the safe choice);
 *   3. then the greater `source` id wins.
 * Because this does not depend on arrival order, instances that see the same
 * messages in a different order end in the same state. Versions should be used
 * by all publishers of a key or by none: mixing the two has no consistent order.
 */

import type { SorokitCache } from "./cache";
import type { SorokitLogger } from "./logger";

export interface CacheInvalidationMessage {
  key: string;
  /** "invalidate" drops the entry; "update" replaces it with `value`. */
  kind: "invalidate" | "update";
  /** Publisher's clock, in milliseconds. */
  timestamp: number;
  /** Id of the publishing instance. Used as the final tie-break. */
  source: string;
  /** Monotonic version of the data, if the publisher has one (e.g. a ledger sequence). */
  version?: number;
  value?: unknown;
  ttlMs?: number;
}

/** Picks the winner of a conflict. It must not depend on arrival order. */
export type ConflictStrategy = (
  current: CacheInvalidationMessage,
  incoming: CacheInvalidationMessage,
) => "current" | "incoming";

export type ConflictResolutionOutcome = "applied" | "discarded" | "duplicate" | "invalid";

export interface ConflictResolutionResult {
  outcome: ConflictResolutionOutcome;
  /** True when the message disagreed with a newer or equally new one. */
  conflict: boolean;
}

export interface ConflictResolverStats {
  applied: number;
  discarded: number;
  duplicates: number;
  invalid: number;
  conflicts: number;
}

export interface ConflictResolverConfig {
  cache: SorokitCache;
  /** Called only for conflicts. Defaults to {@link lastWriteWins}. */
  strategy?: ConflictStrategy;
  logger?: SorokitLogger;
  /** How many keys to remember; the least recently updated is forgotten first. */
  maxTrackedKeys?: number;
}

export interface InvalidationConflictResolver {
  apply(message: CacheInvalidationMessage): ConflictResolutionResult;
  getStats(): ConflictResolverStats;
  /** Forget all tracked keys. The cache itself is not touched. */
  reset(): void;
}

const DEFAULT_MAX_TRACKED_KEYS = 10_000;

/** Positive when `a` is newer than `b` by version or timestamp, 0 on a tie. */
function compareAge(a: CacheInvalidationMessage, b: CacheInvalidationMessage): number {
  if (a.version !== undefined && b.version !== undefined) return a.version - b.version;
  return a.timestamp - b.timestamp;
}

export const lastWriteWins: ConflictStrategy = (current, incoming) => {
  const age = compareAge(incoming, current);
  if (age !== 0) return age > 0 ? "incoming" : "current";
  if (incoming.kind !== current.kind) {
    return incoming.kind === "invalidate" ? "incoming" : "current";
  }
  return incoming.source > current.source ? "incoming" : "current";
};

function isValidMessage(m: CacheInvalidationMessage): boolean {
  return (
    typeof m?.key === "string" &&
    m.key.length > 0 &&
    (m.kind === "invalidate" || m.kind === "update") &&
    Number.isFinite(m.timestamp) &&
    typeof m.source === "string" &&
    m.source.length > 0 &&
    (m.version === undefined || (Number.isInteger(m.version) && m.version >= 0))
  );
}

function isSameMessage(a: CacheInvalidationMessage, b: CacheInvalidationMessage): boolean {
  return (
    a.kind === b.kind &&
    a.source === b.source &&
    a.timestamp === b.timestamp &&
    a.version === b.version
  );
}

export function createInvalidationConflictResolver(
  config: ConflictResolverConfig,
): InvalidationConflictResolver {
  const { cache, logger } = config;
  const strategy = config.strategy ?? lastWriteWins;
  const maxTrackedKeys = Math.max(1, config.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS);
  const latest = new Map<string, CacheInvalidationMessage>();
  const stats: ConflictResolverStats = {
    applied: 0,
    discarded: 0,
    duplicates: 0,
    invalid: 0,
    conflicts: 0,
  };

  const resolve = (
    current: CacheInvalidationMessage,
    incoming: CacheInvalidationMessage,
  ): "current" | "incoming" => {
    try {
      return strategy(current, incoming);
    } catch (error) {
      logger?.warn("Cache conflict strategy threw; using last-write-wins", {
        key: incoming.key,
        error: error instanceof Error ? error.message : String(error),
      });
      return lastWriteWins(current, incoming);
    }
  };

  const write = (message: CacheInvalidationMessage): void => {
    if (message.kind === "update") {
      cache.set(message.key, message.value, message.ttlMs);
    } else {
      cache.invalidate(message.key);
    }
    // Re-insert so the Map order reflects how recently each key changed.
    latest.delete(message.key);
    latest.set(message.key, message);
    if (latest.size > maxTrackedKeys) {
      latest.delete(latest.keys().next().value as string);
    }
    stats.applied += 1;
  };

  return {
    apply(message) {
      if (!isValidMessage(message)) {
        stats.invalid += 1;
        logger?.warn("Ignoring malformed cache invalidation message");
        return { outcome: "invalid", conflict: false };
      }

      const current = latest.get(message.key);
      if (current && isSameMessage(current, message)) {
        stats.duplicates += 1;
        return { outcome: "duplicate", conflict: false };
      }

      // Strictly newer messages are the normal case, not a conflict.
      if (!current || compareAge(message, current) > 0) {
        write(message);
        return { outcome: "applied", conflict: false };
      }

      stats.conflicts += 1;
      const winner = resolve(current, message);
      logger?.warn("Conflicting cache invalidation messages", {
        key: message.key,
        currentSource: current.source,
        incomingSource: message.source,
        winner,
      });

      if (winner === "incoming") {
        write(message);
        return { outcome: "applied", conflict: true };
      }
      stats.discarded += 1;
      return { outcome: "discarded", conflict: true };
    },
    getStats: () => ({ ...stats }),
    reset: () => latest.clear(),
  };
}
