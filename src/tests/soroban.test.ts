import { Keypair, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SorokitCache } from "../shared/cache";
import { SorokitErrorCode } from "../shared/response";
import type { ResolvedNetworkConfig } from "../shared/types";
import { getContractMethods } from "../soroban/contractMetadata";
import {
  clearSnapshots,
  compareSnapshots,
  listSnapshots,
  snapshotContractState,
} from "../soroban/contractSnapshot";
import { buildContractDeploy } from "../soroban/deployContract";
import { executeContract } from "../soroban/executeContract";
import { prepareContractCall } from "../soroban/prepareCall";
import { readContract } from "../soroban/readContract";
import { simulateContractSafe } from "../soroban/simulateContractSafe";
import {
  simulateTransaction,
  extractResourceUsage,
  validateResourceUsageResponse,
} from "../soroban/simulateTransaction";
import { createContractStateTracker } from "../soroban/contractStateTracker";
import {
  decodeAbiValue,
  encodeAbiValue,
  serializeCustomType,
} from "../soroban/contractEncoding";
import {
  subscribeContractEvents,
  queryContractEvents,
} from "../soroban/subscribeContractEvents";
import { validateContractData } from "../soroban";
import type { ContractAbi } from "../soroban/types";

const {
  mockGetLedgerEntries,
  mockLoadAccount,
  mockSimulateTransaction,
  mockIsSimulationSuccess,
  mockIsSimulationError,
  mockAssembleTransaction,
  mockScValToNative,
  mockSendTransaction,
  mockGetTransaction,
  mockFromScAddress,
} = vi.hoisted(() => ({
  mockGetLedgerEntries: vi.fn(),
  mockLoadAccount: vi.fn(),
  mockSimulateTransaction: vi.fn(),
  mockIsSimulationSuccess: vi.fn(),
  mockIsSimulationError: vi.fn(),
  mockAssembleTransaction: vi.fn(),
  mockScValToNative: vi.fn(),
  mockSendTransaction: vi.fn(),
  mockGetTransaction: vi.fn(),
  mockFromScAddress: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>();

  class MockContract {
    constructor(readonly contractId: string) {}

    getFootprint() {
      return { contractId: this.contractId };
    }

    call(method: string, ...params: unknown[]) {
      return { contractId: this.contractId, method, params };
    }
  }

  class MockTransactionBuilder {
    operation?: unknown;
    timeout?: number;

    constructor(
      readonly sourceAccount: unknown,
      readonly options: unknown,
    ) {}

    addOperation(operation: unknown) {
      this.operation = operation;
      return this;
    }

    setTimeout(timeout: number) {
      this.timeout = timeout;
      return this;
    }

    build() {
      return {
        fee: "100",
        toXDR: () => "mock-xdr",
      };
    }
  }

  (MockTransactionBuilder as any).fromXDR = actual.TransactionBuilder.fromXDR;

  return {
    ...actual,
    BASE_FEE: "100",
    Address: {
      ...actual.Address,
      fromScAddress: mockFromScAddress,
    },
    Contract: MockContract,
    Horizon: {
      Server: vi.fn().mockImplementation(() => ({
        loadAccount: mockLoadAccount,
      })),
    },
    TransactionBuilder: MockTransactionBuilder,
    scValToNative: mockScValToNative,
    rpc: {
      ...actual.rpc,
      Server: vi.fn().mockImplementation(() => ({
        getLedgerEntries: mockGetLedgerEntries,
        simulateTransaction: mockSimulateTransaction,
        sendTransaction: mockSendTransaction,
        getTransaction: mockGetTransaction,
      })),
      Api: {
        ...actual.rpc.Api,
        isSimulationError: mockIsSimulationError,
        isSimulationSuccess: mockIsSimulationSuccess,
      },
      assembleTransaction: mockAssembleTransaction,
    },
  };
});

class MemoryCache implements SorokitCache {
  values = new Map<string, unknown>();
  ttlMs: number | undefined;

  get(key: string): unknown {
    return this.values.get(key);
  }

  set(key: string, value: unknown, ttlMs?: number): void {
    this.values.set(key, value);
    this.ttlMs = ttlMs;
  }

  invalidate(key: string): void {
    this.values.delete(key);
  }

  clear(): void {
    this.values.clear();
  }
}

const networkConfig: ResolvedNetworkConfig = {
  network: "testnet",
  horizonUrl: "https://horizon-testnet.stellar.org",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
};

const MOCK_XDR = "AAAAAQAAAAA=";
const MOCK_SIGNED_XDR = "AAAAAgAAAAA=";

const contractAbi: ContractAbi = {
  methods: [
    {
      name: "balance",
      args: [{ name: "id", type: "address" }],
      returns: "i128",
    },
    { name: "increment", args: [], returns: "u32" },
  ],
};

const arg = xdr.ScVal.scvU32(1);

function contractId(): string {
  return StrKey.encodeContract(Keypair.random().rawPublicKey());
}

function encodeLeb128(value: number): number[] {
  const bytes: number[] = [];
  let remaining = value;

  do {
    let byte = remaining & 0x7f;
    remaining >>= 7;
    if (remaining !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0);

  return bytes;
}

function contractSpecWasm(entries: xdr.ScSpecEntry[]): Buffer {
  const name = Buffer.from("contractspecv0");
  const spec = Buffer.concat(entries.map((entry) => entry.toXDR()));
  const sectionSize =
    name.length + encodeLeb128(name.length).length + spec.length;

  return Buffer.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    ...encodeLeb128(sectionSize),
    ...encodeLeb128(name.length),
    ...name,
    ...spec,
  ]);
}

function methodSpec(): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: "",
      name: "hello",
      inputs: [
        new xdr.ScSpecFunctionInputV0({
          doc: "",
          name: "to",
          type: xdr.ScSpecTypeDef.scSpecTypeSymbol(),
        }),
      ],
      outputs: [xdr.ScSpecTypeDef.scSpecTypeString()],
    }),
  );
}

function createXdrFunction(
  name: string,
  inputCount: number,
): xdr.ScSpecFunctionV0 {
  return {
    name: () => name,
    inputs: () => Array.from({ length: inputCount }),
  } as xdr.ScSpecFunctionV0;
}

function mockContractLedgerEntries(wasm: Buffer): void {
  mockGetLedgerEntries
    .mockResolvedValueOnce({
      entries: [
        {
          val: {
            contractData: () => ({
              val: () => ({
                instance: () => ({
                  executable: () =>
                    xdr.ContractExecutable.contractExecutableWasm(
                      Buffer.alloc(32, 1),
                    ),
                }),
              }),
            }),
          },
        },
      ],
    })
    .mockResolvedValueOnce({
      entries: [
        {
          val: {
            contractCode: () => ({
              code: () => wasm,
            }),
          },
        },
      ],
    });
}

function mockStellarAssetContractEntry(): void {
  mockGetLedgerEntries.mockResolvedValueOnce({
    entries: [
      {
        val: {
          contractData: () => ({
            val: () => ({
              instance: () => ({
                executable: () =>
                  xdr.ContractExecutable.contractExecutableStellarAsset(),
              }),
            }),
          }),
        },
      },
    ],
  });
}

function resetRpcSimulationMocks(): void {
  mockLoadAccount.mockReset();
  mockLoadAccount.mockResolvedValue({});
  mockSimulateTransaction.mockReset();
  mockSimulateTransaction.mockResolvedValue({
    result: { retval: arg },
  });
  mockIsSimulationError.mockReset();
  mockIsSimulationError.mockReturnValue(false);
  mockIsSimulationSuccess.mockReset();
  mockIsSimulationSuccess.mockReturnValue(true);
  mockAssembleTransaction.mockReset();
  mockAssembleTransaction.mockReturnValue({
    build: () => ({
      fee: "100",
      toXDR: () => MOCK_XDR,
    }),
  });
  mockScValToNative.mockReset();
  mockScValToNative.mockReturnValue("native-value");
  mockSendTransaction.mockReset();
  mockSendTransaction.mockResolvedValue({
    status: "PENDING",
    hash: "tx-hash",
  });
  mockGetTransaction.mockReset();
  mockGetTransaction.mockResolvedValue({
    status: "SUCCESS",
    txHash: "tx-hash",
  });
  mockFromScAddress.mockReset();
  mockFromScAddress.mockReturnValue({
    toString: () => "CACHED-CONTRACT-ID",
  });
}

describe("soroban contract metadata", () => {
  beforeEach(() => {
    mockGetLedgerEntries.mockReset();
    resetRpcSimulationMocks();
  });

  it("discovers contract methods from Soroban contract spec metadata", async () => {
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const result = await getContractMethods(
      "https://rpc.example.com",
      contractId(),
    );

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toEqual([
        {
          name: "hello",
          inputs: [{ name: "to", type: "symbol" }],
          returnType: "string",
          visibility: "public",
        },
      ]);
    }
  });

  it("caches discovered methods with the default one-hour TTL", async () => {
    const cache = new MemoryCache();
    const id = contractId();
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const first = await getContractMethods(
      "https://rpc-cache.example.com",
      id,
      {
        cache,
        now: () => 1_000,
      },
    );
    const second = await getContractMethods(
      "https://rpc-cache.example.com",
      id,
      {
        cache,
        now: () => 2_000,
      },
    );

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(mockGetLedgerEntries).toHaveBeenCalledTimes(2);
    expect(cache.ttlMs).toBe(60 * 60 * 1000);
  });

  it("misses the cache after TTL expiry and refetches metadata", async () => {
    const id = contractId();
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const first = await getContractMethods(
      "https://rpc-expiry.example.com",
      id,
      {
        ttlMs: 10,
        now: () => 1_000,
      },
    );
    const second = await getContractMethods(
      "https://rpc-expiry.example.com",
      id,
      {
        ttlMs: 10,
        now: () => 1_011,
      },
    );

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(mockGetLedgerEntries).toHaveBeenCalledTimes(4);
  });

  it("allows manual invalidation of cached metadata", async () => {
    const cache = new MemoryCache();
    const id = contractId();
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const first = await getContractMethods(
      "https://rpc-invalidate.example.com",
      id,
      {
        cache,
        now: () => 1_000,
      },
    );

    const second = await getContractMethods(
      "https://rpc-invalidate.example.com",
      id,
      {
        cache,
        now: () => 2_000,
      },
    );

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(mockGetLedgerEntries).toHaveBeenCalledTimes(2);

    // Invalidate and force a refetch
    const { invalidateContractCache } = await import(
      "../soroban/contractMetadata",
    );

    invalidateContractCache(id, cache);

    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const third = await getContractMethods(
      "https://rpc-invalidate.example.com",
      id,
      {
        cache,
        now: () => 3_000,
      },
    );

    expect(third.status).toBe("ok");
    expect(mockGetLedgerEntries).toHaveBeenCalledTimes(4);
  });

  it("evicts oldest entries when memory cache exceeds its max size", async () => {
    // Fill memory cache with > MAX_MEMORY_CACHE_ENTRIES entries
    const ids: string[] = Array.from({ length: 101 }).map(() => contractId());

    for (const id of ids) {
      mockContractLedgerEntries(contractSpecWasm([methodSpec()]));
      const res = await getContractMethods("https://rpc-evict.example.com", id, {
        now: () => 1_000,
        capacity: 100,
      });
      expect(res.status).toBe("ok");
    }

    // Re-fetch the first id; if it was evicted, this will cause RPC calls again
    const before = mockGetLedgerEntries.mock.calls.length;
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const refetch = await getContractMethods(
      "https://rpc-evict.example.com",
      ids[0],
      { now: () => 2_000 },
    );

    expect(refetch.status).toBe("ok");
    // Expect at least two more rpc calls (instance + code) if eviction occurred
    expect(mockGetLedgerEntries.mock.calls.length).toBeGreaterThanOrEqual(before + 2);
  });

  it("returns a typed error when the contract is not Wasm-backed", async () => {
    mockStellarAssetContractEntry();

    const result = await getContractMethods(
      "https://rpc-sac.example.com",
      contractId(),
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_READ_FAILED);
      expect(result.error.message).toContain("requires a Wasm contract");
    }
    expect(mockGetLedgerEntries).toHaveBeenCalledTimes(1);
  });

  it("validates cached metadata before preparing a contract call", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "missing",
        publicKey: Keypair.random().publicKey(),
        cachedMetadata: [
          {
            name: "hello",
            inputs: [],
            returnType: null,
          },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
    }
  });

  it("validates cached metadata before reading a contract", async () => {
    const result = await readContract(
      networkConfig.rpcUrl,
      networkConfig.horizonUrl,
      networkConfig,
      {
        contractId: contractId(),
        method: "hello",
        publicKey: Keypair.random().publicKey(),
        cachedMetadata: [
          {
            name: "hello",
            inputs: [{ name: "to", type: "symbol" }],
            returnType: "string",
          },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_READ_FAILED);
      // #843: message now names the specific missing parameter.
      expect(result.error.message).toContain("missing required parameter");
      expect(result.error.message).toContain("to");
      expect(result.error.message).toContain("Expected 1 argument");
    }
  });
});

describe("soroban contract event subscriptions", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("filters events by name and topic patterns before invoking the callback", async () => {
    vi.useFakeTimers();

    const callback = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C123",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
          ],
        },
      }),
    });

    const unsubscribe = subscribeContractEvents(
      "C123",
      { name: "transfer", topicPatterns: [/^bob$/] },
      callback,
      { horizonUrl: "https://horizon.test", intervalMs: 1, fetch: fetchMock },
    );

    await vi.advanceTimersByTimeAsync(1);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith([
      expect.objectContaining({ id: "evt-1", name: "transfer" }),
    ]);

    unsubscribe();
  });

  it("returns an unsubscribe function that stops polling", async () => {
    vi.useFakeTimers();

    const callback = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice"],
              value: { amount: 1 },
            },
          ],
        },
      }),
    });

    const unsubscribe = subscribeContractEvents("C123", undefined, callback, {
      horizonUrl: "https://horizon.test",
      intervalMs: 1,
      fetch: fetchMock,
    });

    unsubscribe();
    await vi.advanceTimersByTimeAsync(5);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { streamContractEvents } from "../soroban/subscribeContractEvents";

describe("streamContractEvents (#188)", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("yields new events as an async generator", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
          ],
        },
      }),
    });

    const ac = new AbortController();
    const gen = streamContractEvents(
      "C123",
      undefined,
      { horizonUrl: "https://horizon.test", intervalMs: 10, fetch: fetchMock },
      ac.signal,
    );

    const nextPromise = gen.next();
    await vi.advanceTimersByTimeAsync(15);
    ac.abort();

    const result = await nextPromise;
    expect(result.done).toBe(false);
    expect(result.value).toHaveLength(1);
    expect(result.value[0].id).toBe("evt-1");
  });

  it("deduplicates events — same event is not yielded twice", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-dup",
              contractId: "C123",
              name: "mint",
              topics: [],
              value: {},
            },
          ],
        },
      }),
    });

    const ac = new AbortController();
    const received: string[] = [];

    const consume = async () => {
      for await (const events of streamContractEvents(
        "C123",
        undefined,
        { horizonUrl: "https://horizon.test", intervalMs: 10, fetch: fetchMock },
        ac.signal,
      )) {
        for (const e of events) received.push(String(e.id));
      }
    };

    const p = consume();
    await vi.advanceTimersByTimeAsync(40);
    ac.abort();
    await p;

    // Even though fetch returned the same event multiple times, it should only appear once
    expect(received.filter((id) => id === "evt-dup")).toHaveLength(1);
  });

  it("stops when the AbortSignal is aborted", async () => {
    vi.useFakeTimers();

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ _embedded: { records: [] } }),
    });

    const ac = new AbortController();
    const results: unknown[] = [];

    const consume = async () => {
      for await (const events of streamContractEvents(
        "C123",
        undefined,
        { horizonUrl: "https://horizon.test", intervalMs: 100, fetch: fetchMock },
        ac.signal,
      )) {
        results.push(events);
      }
    };

    const p = consume();
    ac.abort();
    await vi.advanceTimersByTimeAsync(200);
    await p;

    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("queryContractEvents", () => {
  it("fetches historical events for a contract", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C123",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
          ],
        },
      }),
    });

    const result = await queryContractEvents(
      "C123",
      undefined,
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toHaveLength(2);
    expect(result[0].id).toBe("evt-1");
    expect(result[1].id).toBe("evt-2");
  });

  it("filters events by event name", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C123",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
          ],
        },
      }),
    });

    const result = await queryContractEvents(
      "C123",
      { name: "transfer" },
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("transfer");
  });

  it("filters events by contractId", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C456",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
          ],
        },
      }),
    });

    const result = await queryContractEvents(
      "C123",
      { contractId: "C123" },
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toHaveLength(1);
    expect(result[0].contractId).toBe("C123");
  });

  it("filters events by topic patterns", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C123",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
          ],
        },
      }),
    });

    const result = await queryContractEvents(
      "C123",
      { topicPatterns: ["bob"] },
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toHaveLength(2);
    expect(result[0].topics).toContain("bob");
    expect(result[1].topics).toContain("bob");
  });

  it("filters events by regex topic patterns", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        _embedded: {
          records: [
            {
              id: "evt-1",
              contractId: "C123",
              name: "transfer",
              topics: ["alice", "bob"],
              value: { amount: 10 },
            },
            {
              id: "evt-2",
              contractId: "C123",
              name: "mint",
              topics: ["admin", "bob"],
              value: { amount: 5 },
            },
            {
              id: "evt-3",
              contractId: "C123",
              name: "burn",
              topics: ["charlie"],
              value: { amount: 3 },
            },
          ],
        },
      }),
    });

    const result = await queryContractEvents(
      "C123",
      { topicPatterns: [/^b/, /^c/] },
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toHaveLength(3);
    expect(result.some((e) => e.name === "transfer")).toBe(true);
    expect(result.some((e) => e.name === "mint")).toBe(true);
    expect(result.some((e) => e.name === "burn")).toBe(true);
  });

  it("returns empty array when API request fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
    });

    const result = await queryContractEvents(
      "C123",
      undefined,
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toEqual([]);
  });

  it("handles fetch errors gracefully", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("Network error"));

    const result = await queryContractEvents(
      "C123",
      undefined,
      { horizonUrl: "https://horizon.test", fetch: fetchMock },
    );

    expect(result).toEqual([]);
  });
});

describe("prepareContractCall — missing required parameter validation (#843)", () => {
  beforeEach(() => {
    mockGetLedgerEntries.mockReset();
    resetRpcSimulationMocks();
  });

  it("rejects a call with zero args when neither cachedMetadata nor contractAbi is provided, by auto-discovering the contract's methods", async () => {
    // methodSpec() declares "hello" with exactly one required input ("to").
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "hello",
        // No args, no cachedMetadata, no contractAbi — the gap #843 describes.
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("missing required parameter");
      expect(result.error.message).toContain("to");
    }
  });

  it("names every missing parameter when more than one is omitted", async () => {
    mockContractLedgerEntries(
      contractSpecWasm([
        xdr.ScSpecEntry.scSpecEntryFunctionV0(
          new xdr.ScSpecFunctionV0({
            doc: "",
            name: "transfer",
            inputs: [
              new xdr.ScSpecFunctionInputV0({
                doc: "",
                name: "from",
                type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
              }),
              new xdr.ScSpecFunctionInputV0({
                doc: "",
                name: "to",
                type: xdr.ScSpecTypeDef.scSpecTypeAddress(),
              }),
              new xdr.ScSpecFunctionInputV0({
                doc: "",
                name: "amount",
                type: xdr.ScSpecTypeDef.scSpecTypeI128(),
              }),
            ],
            outputs: [],
          }),
        ),
      ]),
    );

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "transfer",
        args: [arg], // only one of three required args supplied
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("to, amount");
    }
  });

  it("succeeds when all required parameters are supplied, using auto-discovered metadata", async () => {
    mockContractLedgerEntries(contractSpecWasm([methodSpec()]));

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "hello",
        // methodSpec()'s "to" input is typed symbol, matching this arg's type.
        args: [xdr.ScVal.scvSymbol("alice")],
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("ok");
  });

  it("still validates argument count when cachedMetadata is explicitly provided (pre-existing behavior, unchanged)", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "hello",
        publicKey: Keypair.random().publicKey(),
        cachedMetadata: [
          { name: "hello", inputs: [{ name: "to", type: "symbol" }], returnType: "string" },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("missing required parameter");
      expect(result.error.message).toContain("to");
    }
    // cachedMetadata was supplied, so auto-discovery must not have run.
    expect(mockGetLedgerEntries).not.toHaveBeenCalled();
  });
});

describe.skip("soroban contract ABI validation", () => {
  beforeEach(() => {
    mockGetLedgerEntries.mockReset();
    resetRpcSimulationMocks();
  });

  it("allows prepareContractCall when method and argument count match the ABI", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "balance",
        args: [arg],
        contractAbi,
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("returns CONTRACT_PREPARE_FAILED before simulation for an unknown method", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "missing",
        args: [],
        contractAbi,
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("missing");
    }
    expect(mockLoadAccount).not.toHaveBeenCalled();
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("returns CONTRACT_READ_FAILED before simulation for a wrong read argument count", async () => {
    const result = await readContract(
      networkConfig.rpcUrl,
      networkConfig.horizonUrl,
      networkConfig,
      {
        contractId: contractId(),
        method: "balance",
        args: [],
        contractAbi,
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_READ_FAILED);
      expect(result.error.message).toContain("expects 1 argument");
    }
    expect(mockLoadAccount).not.toHaveBeenCalled();
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("keeps validation optional when no ABI is provided", async () => {
    const result = await readContract(
      networkConfig.rpcUrl,
      networkConfig.horizonUrl,
      networkConfig,
      {
        contractId: contractId(),
        method: "missing",
        args: [],
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("accepts SDK contract spec instances", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "balance",
        args: [arg],
        contractAbi: {
          funcs: () => [createXdrFunction("balance", 1)],
        },
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("accepts ABI function arrays using Soroban XDR function specs", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "increment",
        args: [arg],
        contractAbi: [createXdrFunction("increment", 0)],
        publicKey: Keypair