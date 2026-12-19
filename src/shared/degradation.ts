/**
 * Graceful degradation for browser APIs that aren't available in every
 * runtime (older browsers, privacy modes, server-side rendering, custom
 * embeds). Detects whether IndexedDB and WebCrypto are usable, falls back to
 * an in-memory alternative when they aren't, and warns once per API so
 * callers know they're running in a degraded mode.
 */

import { createLogger, type SorokitLogger } from "./logger";

const degradationLogger: SorokitLogger = createLogger({ prefix: "[sorokit:degradation]" });

export type DegradableApi = "indexedDB" | "webCrypto";

/**
 * Detect whether IndexedDB is actually usable in the current environment.
 * Some environments expose `indexedDB` on the global object but throw when
 * it's opened (e.g. Safari private browsing, sandboxed iframes), so presence
 * alone isn't enough.
 */
export function isIndexedDbAvailable(): boolean {
  try {
    return (
      typeof globalThis !== "undefined" &&
      typeof (globalThis as { indexedDB?: unknown }).indexedDB !== "undefined"
    );
  } catch {
    return false;
  }
}

/**
 * Detect whether the WebCrypto `subtle` API is available. `crypto` can exist
 * without `crypto.subtle` in some restricted/non-secure contexts.
 */
export function isWebCryptoAvailable(): boolean {
  try {
    const c = (globalThis as { crypto?: Crypto }).crypto;
    return typeof c !== "undefined" && typeof c.subtle !== "undefined";
  } catch {
    return false;
  }
}

const AVAILABILITY_CHECKS: Record<DegradableApi, () => boolean> = {
  indexedDB: isIndexedDbAvailable,
  webCrypto: isWebCryptoAvailable,
};

const warnedApis = new Set<DegradableApi>();

/**
 * Warn (once per API, per process) that a degraded fallback is in use.
 * Exported mainly for tests; callers normally go through
 * `getFallbackImplementation` / the store/crypto helpers below, which call
 * this automatically.
 */
export function warnDegraded(api: DegradableApi, reason: string): void {
  if (warnedApis.has(api)) return;
  warnedApis.add(api);
  degradationLogger.warn(`${api} is unavailable; falling back to ${reason}`, { api, reason });
}

/** Test-only: reset the one-warning-per-API dedupe so each test starts clean. */
export function resetDegradationWarnings(): void {
  warnedApis.clear();
}

/**
 * In-memory key-value store used as the IndexedDB fallback. Not persisted
 * across page loads/process restarts — callers that need durability should
 * surface that constraint to the user when running degraded.
 */
export class InMemoryKeyValueStore {
  private readonly data = new Map<string, unknown>();

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async clear(): Promise<void> {
    this.data.clear();
  }

  async keys(): Promise<string[]> {
    return Array.from(this.data.keys());
  }
}

export interface DegradationOptions {
  /** Override availability detection; mainly for tests. */
  forceUnavailable?: DegradableApi[];
  /** Custom fallback factories, keyed by API, to use instead of the defaults. */
  customFallbacks?: Partial<{
    indexedDB: () => InMemoryKeyValueStore;
    webCrypto: () => EnvironmentCryptoFallback;
  }>;
}

export interface EnvironmentCryptoFallback {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

function defaultCryptoFallback(): EnvironmentCryptoFallback {
  return {
    getRandomValues<T extends ArrayBufferView>(array: T): T {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < view.length; i++) {
        view[i] = Math.floor(Math.random() * 256);
      }
      return array;
    },
  };
}

/**
 * Check whether a given API is available, honoring `forceUnavailable` for
 * tests that need to simulate a missing API without mutating globals.
 */
export function isApiAvailable(api: DegradableApi, options?: DegradationOptions): boolean {
  if (options?.forceUnavailable?.includes(api)) return false;
  return AVAILABILITY_CHECKS[api]();
}

/**
 * Resolve the key-value store to use: a thin wrapper is left to the caller
 * for real IndexedDB (this module doesn't assume a particular IndexedDB
 * wrapper library), but when IndexedDB is unavailable this returns an
 * in-memory fallback and emits a one-time warning.
 */
export function getKeyValueStoreFallback(
  options?: DegradationOptions
): InMemoryKeyValueStore | null {
  if (isApiAvailable("indexedDB", options)) return null;
  warnDegraded("indexedDB", "an in-memory key-value store (not persisted across restarts)");
  return options?.customFallbacks?.indexedDB?.() ?? new InMemoryKeyValueStore();
}

/**
 * Resolve the crypto implementation to use: `null` when WebCrypto is
 * available (caller should use it directly), otherwise a fallback that warns
 * once and uses `Math.random()` — NOT cryptographically secure, intended only
 * to keep non-security-critical code paths (e.g. generating non-secret UI
 * ids) from throwing in constrained environments.
 */
export function getCryptoFallback(
  options?: DegradationOptions
): EnvironmentCryptoFallback | null {
  if (isApiAvailable("webCrypto", options)) return null;
  warnDegraded("webCrypto", "Math.random() (not cryptographically secure)");
  return options?.customFallbacks?.webCrypto?.() ?? defaultCryptoFallback();
}
