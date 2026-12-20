/**
 * Unified runtime environment abstraction layer for browser, Node.js, and React Native.
 * Centralizes runtime detection, timers, crypto, storage, and environment-specific
 * defaults/polyfills (#1133).
 */

export type RuntimeEnvironment = "browser" | "node" | "react-native" | "unknown";

/**
 * Safely detect whether the current runtime environment is React Native.
 *
 * React Native sets a `navigator.product === "ReactNative"` marker, and typically has
 * no `window.document` (so it must be checked before {@link isBrowser}).
 */
export function isReactNative(): boolean {
  return (
    typeof navigator !== "undefined" &&
    (navigator as { product?: string }).product === "ReactNative"
  );
}

/**
 * Safely detect whether the current runtime environment is a browser.
 */
export function isBrowser(): boolean {
  return (
    !isReactNative() && typeof window !== "undefined" && typeof window.document !== "undefined"
  );
}

/**
 * Safely detect whether the current runtime environment is Node.js.
 */
export function isNode(): boolean {
  return (
    !isReactNative() &&
    typeof process !== "undefined" &&
    process.versions !== undefined &&
    process.versions.node !== undefined
  );
}

/**
 * Get the current runtime environment type.
 */
export function getEnvironment(): RuntimeEnvironment {
  if (isReactNative()) return "react-native";
  if (isBrowser()) return "browser";
  if (isNode()) return "node";
  return "unknown";
}

/**
 * Per-environment defaults applied automatically by {@link getEnvironmentDefaults}.
 */
export interface EnvironmentDefaults {
  /** Preferred storage backend for this environment. */
  storage: "localStorage" | "asyncStorage" | "memory";
  /** Whether a secure, synchronous crypto source is assumed to be present. */
  hasSyncCrypto: boolean;
  /** Network request timeout recommended for this environment, in ms. */
  requestTimeoutMs: number;
}

const ENVIRONMENT_DEFAULTS: Record<RuntimeEnvironment, EnvironmentDefaults> = {
  browser: { storage: "localStorage", hasSyncCrypto: true, requestTimeoutMs: 15_000 },
  node: { storage: "memory", hasSyncCrypto: true, requestTimeoutMs: 30_000 },
  "react-native": { storage: "asyncStorage", hasSyncCrypto: false, requestTimeoutMs: 20_000 },
  unknown: { storage: "memory", hasSyncCrypto: false, requestTimeoutMs: 30_000 },
};

/**
 * Get the recommended defaults for the current (or an explicitly given) environment.
 * Consumers can override individual fields with their own config.
 */
export function getEnvironmentDefaults(
  env: RuntimeEnvironment = getEnvironment(),
  overrides?: Partial<EnvironmentDefaults>,
): EnvironmentDefaults {
  return { ...ENVIRONMENT_DEFAULTS[env], ...overrides };
}

/**
 * Silently apply any polyfills this environment is missing. Safe to call multiple times.
 * Currently covers `globalThis.crypto.getRandomValues` (needed on older React Native /
 * JSC runtimes that lack WebCrypto) using the same Node fallback as {@link crypto}.
 */
export function applyEnvironmentPolyfills(): void {
  const g = globalThis as { crypto?: { getRandomValues?: unknown } };
  if (typeof g.crypto?.getRandomValues === "function") return;

  if (isNode()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const nodeCrypto = require("crypto");
      if (nodeCrypto.webcrypto) {
        (globalThis as { crypto?: unknown }).crypto = nodeCrypto.webcrypto;
      }
    } catch {
      // No Node crypto module available (e.g. restricted sandbox) — leave unpolyfilled.
    }
  }
}

/**
 * Unified Timers Interface
 */
export interface EnvironmentTimers {
  setTimeout(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
  clearTimeout(timeoutId: any): void;
  setInterval(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
  clearInterval(intervalId: any): void;
}

export const timers: EnvironmentTimers = {
  setTimeout: (cb, ms, ...args) => globalThis.setTimeout(cb, ms, ...args),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (cb, ms, ...args) => globalThis.setInterval(cb, ms, ...args),
  clearInterval: (id) => globalThis.clearInterval(id),
};

/**
 * Unified Crypto Interface
 */
export interface EnvironmentCrypto {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
  randomBytes(length: number): Uint8Array;
}

export const crypto: EnvironmentCrypto = {
  getRandomValues<T extends ArrayBufferView>(array: T): T {
    if (
      typeof globalThis.crypto !== "undefined" &&
      typeof globalThis.crypto.getRandomValues === "function"
    ) {
      return globalThis.crypto.getRandomValues(array);
    }
    if (isNode()) {
      try {
        const nodeCrypto = require("crypto");
        if (nodeCrypto.webcrypto && typeof nodeCrypto.webcrypto.getRandomValues === "function") {
          return nodeCrypto.webcrypto.getRandomValues(array);
        }
        if (typeof nodeCrypto.randomBytes === "function") {
          const bytes: Buffer = nodeCrypto.randomBytes(array.byteLength);
          const uint8 = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
          uint8.set(bytes);
          return array;
        }
      } catch {
        // Fallback
      }
    }
    throw new Error("No secure random value generator available in this environment.");
  },
  randomBytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    return this.getRandomValues(bytes);
  },
};

/**
 * Key-Value Storage Interface
 */
export interface EnvironmentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
}

export class MemoryStorage implements EnvironmentStorage {
  private _store = new Map<string, string>();

  getItem(key: string): string | null {
    return this._store.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this._store.set(key, String(value));
  }
  removeItem(key: string): void {
    this._store.delete(key);
  }
  clear(): void {
    this._store.clear();
  }
}

/**
 * Retrieve the active storage abstraction (localStorage if supported, else memory storage fallback).
 */
export function getStorage(): EnvironmentStorage {
  if (isBrowser()) {
    try {
      if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
        return window.localStorage;
      }
    } catch {
      // In sandboxed iframe localStorage may throw
    }
  }
  return new MemoryStorage();
}
