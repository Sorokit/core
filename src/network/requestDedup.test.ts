import { describe, it, expect, vi } from "vitest";
import {
  createRequestDeduplicator,
  isDedupEnabledFor,
  moduleOfKey,
} from "./requestDedup";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const HORIZON = "https://horizon-testnet.stellar.org";
const ACCOUNT = "GABC";

describe("createRequestDeduplicator (#1075)", () => {
  it("shares one in-flight request and its response across identical callers", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const gate = deferred<{ id: string }>();
    const fetcher = vi.fn(() => gate.promise);

    const calls = [1, 2, 3].map(() =>
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher),
    );
    gate.resolve({ id: ACCOUNT });
    const results = await Promise.all(calls);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(results[0]).toBe(results[1]);
    expect(results[1]).toBe(results[2]);
    expect(dedup.stats()).toEqual({ inFlight: 0, executed: 1, deduplicated: 2 });
  });

  it("treats parameter key order as identical", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const fetcher = vi.fn(async () => "ok");

    await Promise.all([
      dedup.deduplicate(["soroban.read", HORIZON, { contract: "C1", fn: "balance" }], fetcher),
      dedup.deduplicate(["soroban.read", HORIZON, { fn: "balance", contract: "C1" }], fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not share requests with different account, contract or path", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const fetcher = vi.fn(async () => "ok");

    await Promise.all([
      dedup.deduplicate(["account.get", HORIZON, "GA"], fetcher),
      dedup.deduplicate(["account.get", HORIZON, "GB"], fetcher),
      dedup.deduplicate(["account.getBalances", HORIZON, "GA"], fetcher),
      dedup.deduplicate(["account.get", "https://other", "GA"], fetcher),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("removes the entry after success so the next call fetches again", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const fetcher = vi.fn(async () => "ok");
    const key = ["account.get", HORIZON, ACCOUNT];

    await dedup.deduplicate(key, fetcher);
    expect(dedup.stats().inFlight).toBe(0);
    await dedup.deduplicate(key, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects every joined caller with the same error and then forgets the entry", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const gate = deferred<string>();
    const fetcher = vi.fn(() => gate.promise);
    const key = ["transaction.getStatus", HORIZON, "hash"];

    const a = dedup.deduplicate(key, fetcher);
    const b = dedup.deduplicate(key, fetcher);
    const error = new Error("horizon down");
    gate.reject(error);

    await expect(a).rejects.toBe(error);
    await expect(b).rejects.toBe(error);
    expect(dedup.stats().inFlight).toBe(0);

    fetcher.mockImplementation(async () => "recovered");
    await expect(dedup.deduplicate(key, fetcher)).resolves.toBe("recovered");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("turns a synchronous throw into a shared rejection and cleans up", async () => {
    const dedup = createRequestDeduplicator({ enabled: true });
    const fetcher = vi.fn((): Promise<string> => {
      throw new Error("boom");
    });

    await expect(dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher)).rejects.toThrow("boom");
    expect(dedup.stats().inFlight).toBe(0);
  });

  it("is disabled by default and passes the caller signal straight through", async () => {
    const dedup = createRequestDeduplicator();
    const fetcher = vi.fn(async (_signal?: AbortSignal) => "ok");
    const signal = new AbortController().signal;

    await Promise.all([
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher, signal),
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher, signal),
    ]);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledWith(signal);
    expect(dedup.stats()).toEqual({ inFlight: 0, executed: 0, deduplicated: 0 });
  });

  it("can disable a single module while the rest stay deduplicated", async () => {
    const dedup = createRequestDeduplicator({ enabled: true, modules: { soroban: false } });
    const fetcher = vi.fn(async () => "ok");

    await Promise.all([
      dedup.deduplicate(["soroban.read", HORIZON, "C1"], fetcher),
      dedup.deduplicate(["soroban.read", HORIZON, "C1"], fetcher),
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher),
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher),
    ]);

    // Two soroban reads + one shared account read.
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("can enable a single module while the global default stays off", async () => {
    const dedup = createRequestDeduplicator({ modules: { account: true } });
    const fetcher = vi.fn(async () => "ok");

    await Promise.all([
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher),
      dedup.deduplicate(["account.get", HORIZON, ACCOUNT], fetcher),
      dedup.deduplicate(["transaction.getStatus", HORIZON, "h"], fetcher),
      dedup.deduplicate(["transaction.getStatus", HORIZON, "h"], fetcher),
    ]);

    // One shared account read + two transaction status reads.
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe("dedup module helpers (#1075)", () => {
  it("derives the module from the first key part", () => {
    expect(moduleOfKey(["account.getBalances", HORIZON])).toBe("account");
    expect(moduleOfKey(["soroban", HORIZON])).toBe("soroban");
    expect(moduleOfKey([42])).toBeUndefined();
    expect(moduleOfKey([])).toBeUndefined();
  });

  it("lets per-module settings override the global flag", () => {
    expect(isDedupEnabledFor(undefined, "account")).toBe(false);
    expect(isDedupEnabledFor({ enabled: true }, "account")).toBe(true);
    expect(isDedupEnabledFor({ enabled: true, modules: { account: false } }, "account")).toBe(false);
    expect(isDedupEnabledFor({ enabled: false, modules: { account: true } }, "account")).toBe(true);
    expect(isDedupEnabledFor({ enabled: true, modules: { account: false } }, "soroban")).toBe(true);
    expect(isDedupEnabledFor({ enabled: true }, undefined)).toBe(true);
  });
});
