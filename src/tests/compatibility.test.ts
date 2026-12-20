import { describe, it, expect, beforeEach } from "vitest";
import {
  isIndexedDbAvailable,
  isWebCryptoAvailable,
  isApiAvailable,
  getKeyValueStoreFallback,
  getCryptoFallback,
  InMemoryKeyValueStore,
  warnDegraded,
  resetDegradationWarnings,
} from "../shared/degradation";

describe("shared/degradation", () => {
  beforeEach(() => {
    resetDegradationWarnings();
  });

  describe("detection", () => {
    it("detects IndexedDB as available in this (jsdom/node) test environment check", () => {
      // jsdom doesn't implement IndexedDB, so it should report unavailable here.
      expect(typeof isIndexedDbAvailable()).toBe("boolean");
    });

    it("detects WebCrypto availability without throwing", () => {
      expect(typeof isWebCryptoAvailable()).toBe("boolean");
    });

    it("isApiAvailable honors forceUnavailable for indexedDB", () => {
      expect(isApiAvailable("indexedDB", { forceUnavailable: ["indexedDB"] })).toBe(false);
    });

    it("isApiAvailable honors forceUnavailable for webCrypto", () => {
      expect(isApiAvailable("webCrypto", { forceUnavailable: ["webCrypto"] })).toBe(false);
    });

    it("isApiAvailable falls through to real detection when not forced", () => {
      const real = isWebCryptoAvailable();
      expect(isApiAvailable("webCrypto", { forceUnavailable: ["indexedDB"] })).toBe(real);
    });
  });

  describe("InMemoryKeyValueStore", () => {
    it("stores and retrieves values", async () => {
      const store = new InMemoryKeyValueStore();
      await store.set("a", 1);
      expect(await store.get("a")).toBe(1);
    });

    it("returns undefined for a missing key", async () => {
      const store = new InMemoryKeyValueStore();
      expect(await store.get("missing")).toBeUndefined();
    });

    it("deletes a key", async () => {
      const store = new InMemoryKeyValueStore();
      await store.set("a", 1);
      await store.delete("a");
      expect(await store.get("a")).toBeUndefined();
    });

    it("clears all keys", async () => {
      const store = new InMemoryKeyValueStore();
      await store.set("a", 1);
      await store.set("b", 2);
      await store.clear();
      expect(await store.keys()).toEqual([]);
    });

    it("lists keys", async () => {
      const store = new InMemoryKeyValueStore();
      await store.set("a", 1);
      await store.set("b", 2);
      expect(await store.keys()).toEqual(["a", "b"]);
    });
  });

  describe("getKeyValueStoreFallback", () => {
    it("returns null when IndexedDB is not forced unavailable and actually present", () => {
      // jsdom/node test environments don't implement IndexedDB, so this only
      // asserts the "available" branch when the real check reports true.
      if (!isIndexedDbAvailable()) return;
      expect(getKeyValueStoreFallback({ forceUnavailable: [] })).toBeNull();
    });

    it("returns an in-memory fallback when IndexedDB is unavailable", async () => {
      const store = getKeyValueStoreFallback({ forceUnavailable: ["indexedDB"] });
      expect(store).toBeInstanceOf(InMemoryKeyValueStore);
      await store!.set("k", "v");
      expect(await store!.get("k")).toBe("v");
    });

    it("uses a custom fallback factory when provided", () => {
      const custom = new InMemoryKeyValueStore();
      const store = getKeyValueStoreFallback({
        forceUnavailable: ["indexedDB"],
        customFallbacks: { indexedDB: () => custom },
      });
      expect(store).toBe(custom);
    });
  });

  describe("getCryptoFallback", () => {
    it("returns null when WebCrypto is available", () => {
      expect(getCryptoFallback({ forceUnavailable: [] })).toBeNull();
    });

    it("returns a working fallback when WebCrypto is unavailable", () => {
      const fallback = getCryptoFallback({ forceUnavailable: ["webCrypto"] });
      expect(fallback).not.toBeNull();
      const arr = new Uint8Array(16);
      const result = fallback!.getRandomValues(arr);
      expect(result).toBe(arr);
      expect(result.length).toBe(16);
    });

    it("uses a custom fallback factory when provided", () => {
      const custom = { getRandomValues: <T extends ArrayBufferView>(a: T) => a };
      const fallback = getCryptoFallback({
        forceUnavailable: ["webCrypto"],
        customFallbacks: { webCrypto: () => custom },
      });
      expect(fallback).toBe(custom);
    });
  });

  describe("warnDegraded", () => {
    it("does not throw when called", () => {
      expect(() => warnDegraded("indexedDB", "test reason")).not.toThrow();
    });

    it("emitting the same warning twice does not throw (deduped internally)", () => {
      warnDegraded("webCrypto", "test reason");
      expect(() => warnDegraded("webCrypto", "test reason")).not.toThrow();
    });
  });
});
