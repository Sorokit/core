import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdaptiveCache } from "./adaptiveCaching";
import { createInMemoryCache, type SorokitCache } from "./cache";

const MINUTE = 60_000;

const spyCache = () => {
  const inner = createInMemoryCache();
  return { inner, set: vi.spyOn(inner, "set") };
};

describe("adaptive caching", () => {
  afterEach(() => vi.useRealTimers());

  it("lengthens the TTL of a type that is mostly hit, per type", () => {
    const { inner, set } = spyCache();
    const cache = createAdaptiveCache(inner, { windowSize: 10 });
    cache.set("account:a", 1);
    for (let i = 0; i < 10; i += 1) cache.get("account:a");

    expect(cache.getTtlMs("account")).toBe(7.5 * MINUTE);
    expect(cache.getTtlMs("fee")).toBe(5 * MINUTE);
    cache.set("account:b", 2);
    expect(set).toHaveBeenLastCalledWith("account:b", 2, 7.5 * MINUTE);
  });

  it("shortens the TTL of a type that is mostly missed", () => {
    const cache = createAdaptiveCache(createInMemoryCache(), { windowSize: 5 });
    for (let i = 0; i < 5; i += 1) cache.get(`fee:${i}`);
    expect(cache.getTtlMs("fee")).toBe(200_000);
  });

  it("leaves the TTL alone between the thresholds, including exactly on them", () => {
    const cache = createAdaptiveCache(createInMemoryCache(), { windowSize: 5 });
    cache.set("a:x", 1);
    for (const key of ["a:x", "a:x", "a:x", "a:x", "a:no"]) cache.get(key); // 80%
    cache.set("b:x", 1);
    for (const key of ["b:x", "b:no", "b:no", "b:no", "b:no"]) cache.get(key); // 20%
    expect(cache.getTtlMs("a")).toBe(5 * MINUTE);
    expect(cache.getTtlMs("b")).toBe(5 * MINUTE);
  });

  it("stays within one minute and 24 hours", () => {
    const cache = createAdaptiveCache(createInMemoryCache(), { windowSize: 1 });
    cache.set("hot:x", 1);
    for (let i = 0; i < 40; i += 1) {
      cache.get("hot:x");
      cache.get("cold:x");
    }
    expect(cache.getTtlMs("hot")).toBe(24 * 60 * MINUTE);
    expect(cache.getTtlMs("cold")).toBe(MINUTE);
  });

  it("honours manual overrides", () => {
    const { inner, set } = spyCache();
    const cache = createAdaptiveCache(inner, { windowSize: 2 });
    cache.set("balance:a", 1, 1234);
    expect(set).toHaveBeenLastCalledWith("balance:a", 1, 1234);

    cache.setTtlOverride("balance", 2000);
    for (let i = 0; i < 4; i += 1) cache.get("balance:a");
    cache.set("balance:b", 2);
    expect(set).toHaveBeenLastCalledWith("balance:b", 2, 2000);

    cache.setTtlOverride("balance", undefined);
    expect(cache.getTtlMs("balance")).toBe(5 * MINUTE);
  });

  it("raises the hit rate once the TTL has grown", () => {
    vi.useFakeTimers();
    const cache = createAdaptiveCache(createInMemoryCache(), { windowSize: 5, initialTtlMs: MINUTE });
    cache.set("account:a", 1);
    for (let i = 0; i < 5; i += 1) cache.get("account:a");
    cache.set("account:a", 1);
    vi.advanceTimersByTime(80_000);
    expect(cache.get("account:a")).toBe(1);
  });

  it("reports stats and passes invalidation through", () => {
    const cache = createAdaptiveCache(createInMemoryCache());
    cache.set("account:a", 1);
    cache.get("account:a");
    cache.get("account:missing");
    expect(cache.getStats().account).toMatchObject({ hits: 1, misses: 1, hitRate: 0.5, overridden: false });
    cache.invalidate("account:a");
    expect(cache.get("account:a")).toBeUndefined();

    const bare: SorokitCache = { get: () => undefined, set: () => {}, invalidate: () => {}, clear: () => {} };
    expect(createAdaptiveCache(bare).invalidateByPrefix).toBeUndefined();
  });

  it("rejects invalid options", () => {
    const inner = createInMemoryCache();
    expect(() => createAdaptiveCache(inner, { factor: 1 })).toThrow(RangeError);
    expect(() => createAdaptiveCache(inner, { minTtlMs: 10, maxTtlMs: 5 })).toThrow(RangeError);
    expect(() => createAdaptiveCache(inner, { decreaseBelow: 0.9 })).toThrow(RangeError);
    expect(() => createAdaptiveCache(inner).setTtlOverride("a", 0)).toThrow(RangeError);
  });
});
