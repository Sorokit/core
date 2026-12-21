import { describe, it, expect, vi } from "vitest";
import { createInMemoryCache } from "./cache";
import {
  createInvalidationConflictResolver,
  type CacheInvalidationMessage,
} from "./conflictResolution";

const msg = (overrides: Partial<CacheInvalidationMessage> = {}): CacheInvalidationMessage => ({
  key: "account:G1",
  kind: "update",
  timestamp: 1000,
  source: "a",
  value: "v1",
  ...overrides,
});

const setup = (extra: Partial<Parameters<typeof createInvalidationConflictResolver>[0]> = {}) => {
  const cache = createInMemoryCache();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const resolver = createInvalidationConflictResolver({ cache, logger, ...extra });
  return { cache, logger, resolver };
};

const permutations = <T>(items: T[]): T[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

describe("cache invalidation conflict resolution", () => {
  it("applies newer messages without reporting a conflict", () => {
    const { cache, logger, resolver } = setup();
    expect(resolver.apply(msg())).toEqual({ outcome: "applied", conflict: false });
    expect(resolver.apply(msg({ timestamp: 2000, value: "v2" }))).toEqual({ outcome: "applied", conflict: false });
    expect(cache.get("account:G1")).toBe("v2");
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("does not let a late update bring back invalidated data, and logs it", () => {
    const { cache, logger, resolver } = setup();
    resolver.apply(msg({ kind: "invalidate", timestamp: 2000 }));
    expect(resolver.apply(msg({ timestamp: 1000, value: "stale" }))).toEqual({
      outcome: "discarded",
      conflict: true,
    });
    expect(cache.get("account:G1")).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("prefers the version over the timestamp when both messages have one", () => {
    const { cache, resolver } = setup();
    resolver.apply(msg({ version: 7, timestamp: 1000, value: "new" }));
    resolver.apply(msg({ version: 6, timestamp: 9000, value: "old" }));
    expect(cache.get("account:G1")).toBe("new");
  });

  it("breaks ties in favour of invalidation, then of the greater source", () => {
    const { cache, resolver } = setup();
    resolver.apply(msg({ source: "z" }));
    expect(resolver.apply(msg({ kind: "invalidate", source: "a" })).outcome).toBe("applied");
    expect(cache.get("account:G1")).toBeUndefined();

    const other = setup();
    other.resolver.apply(msg({ source: "a", value: "from-a" }));
    other.resolver.apply(msg({ source: "b", value: "from-b" }));
    expect(other.cache.get("account:G1")).toBe("from-b");
  });

  it("reaches the same final state whatever order messages arrive in", () => {
    const messages = [
      msg({ timestamp: 1000, source: "a", value: "first" }),
      msg({ timestamp: 3000, source: "a", value: "latest-a" }),
      msg({ timestamp: 3000, source: "b", value: "latest-b" }),
      msg({ timestamp: 2000, source: "c", kind: "invalidate" }),
    ];
    for (const order of permutations(messages)) {
      const { cache, resolver } = setup();
      order.forEach((m) => resolver.apply(m));
      expect(cache.get("account:G1")).toBe("latest-b");
    }
  });

  it("ignores a redelivered message without counting a conflict", () => {
    const { resolver } = setup();
    resolver.apply(msg());
    expect(resolver.apply(msg())).toEqual({ outcome: "duplicate", conflict: false });
    expect(resolver.getStats()).toMatchObject({ applied: 1, duplicates: 1, conflicts: 0 });
  });

  it("uses a custom strategy for conflicts only", () => {
    const strategy = vi.fn(() => "incoming" as const);
    const { cache, resolver } = setup({ strategy });
    resolver.apply(msg({ timestamp: 2000, value: "v2" }));
    resolver.apply(msg({ timestamp: 3000, value: "v3" }));
    expect(strategy).not.toHaveBeenCalled();
    resolver.apply(msg({ timestamp: 1000, value: "v1" }));
    expect(strategy).toHaveBeenCalledTimes(1);
    expect(cache.get("account:G1")).toBe("v1");
  });

  it("falls back to last-write-wins when the custom strategy throws", () => {
    const { cache, resolver } = setup({
      strategy: () => {
        throw new Error("boom");
      },
    });
    resolver.apply(msg({ timestamp: 2000, value: "newer" }));
    expect(resolver.apply(msg({ timestamp: 1000, value: "older" })).outcome).toBe("discarded");
    expect(cache.get("account:G1")).toBe("newer");
  });

  it("rejects malformed messages without touching the cache", () => {
    const { cache, resolver } = setup();
    cache.set("account:G1", "kept");
    for (const bad of [
      msg({ key: "" }),
      msg({ timestamp: Number.NaN }),
      msg({ source: "" }),
      msg({ version: -1 }),
      msg({ kind: "drop" as never }),
    ]) {
      expect(resolver.apply(bad).outcome).toBe("invalid");
    }
    expect(cache.get("account:G1")).toBe("kept");
    expect(resolver.getStats().invalid).toBe(5);
  });

  it("forgets the least recently updated key beyond the limit, and on reset", () => {
    const { resolver } = setup({ maxTrackedKeys: 2 });
    resolver.apply(msg({ key: "a", timestamp: 5000 }));
    resolver.apply(msg({ key: "b", timestamp: 5000 }));
    resolver.apply(msg({ key: "c", timestamp: 5000 }));
    expect(resolver.apply(msg({ key: "a", timestamp: 1 })).conflict).toBe(false);
    expect(resolver.apply(msg({ key: "c", timestamp: 1 })).conflict).toBe(true);
    resolver.reset();
    expect(resolver.apply(msg({ key: "c", timestamp: 1 })).conflict).toBe(false);
  });
});
