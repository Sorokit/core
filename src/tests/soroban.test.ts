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
import {
  SorobanStorageKeyBuilder,
  StorageKeyValidationError,
  buildStorageKey,
  createStorageKeyBuilder,
} from "../soroban/storageKeyBuilder";
import {
  SorobanResultParseError,
  parseSorobanResult,
  safeParseSorobanResult,
  scValToJs,
  validateSorobanResult,
} from "../soroban/resultParsing";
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
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("expects 0 argument");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("returns CONTRACT_PREPARE_FAILED when ABI inspection fails", async () => {
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "balance",
        args: [arg],
        contractAbi: {
          funcs: () => {
            throw new Error("bad spec");
          },
        },
        publicKey: Keypair.random().publicKey(),
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("Invalid contract ABI");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  describe("readContract caching (#88)", () => {
    beforeEach(() => {
      resetRpcSimulationMocks();
      vi.restoreAllMocks();
    });

    it("behaves as before if no cache option is provided (backward compatible)", async () => {
      const id = contractId();
      const result1 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
        },
      );
      const result2 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
        },
      );

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
    });

    it("caches the result on cache miss and returns it on cache hit", async () => {
      const cache = new MemoryCache();
      const id = contractId();

      const result1 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
        },
      );
      const result2 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
        },
      );

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(result1.data).toEqual(result2.data);
      expect(mockSimulateTransaction).toHaveBeenCalledOnce();
    });

    it("respects the TTL and expires the cache entry", async () => {
      let currentTime = 1000;
      const nowFn = () => currentTime;

      class ExpirableCache implements SorokitCache {
        private store = new Map<string, { value: any; expiresAt: number }>();
        get(key: string): unknown {
          const entry = this.store.get(key);
          if (!entry) return undefined;
          if (nowFn() >= entry.expiresAt) {
            this.store.delete(key);
            return undefined;
          }
          return entry.value;
        }
        set(key: string, value: unknown, ttlMs?: number): void {
          const ttl = ttlMs ?? 5 * 60 * 1000;
          this.store.set(key, { value, expiresAt: nowFn() + ttl });
        }
        invalidate(key: string): void {
          this.store.delete(key);
        }
        clear(): void {
          this.store.clear();
        }
      }

      const cache = new ExpirableCache();
      const id = contractId();

      // First call (miss, TTL 10ms)
      const result1 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledOnce();

      // Second call before expiry (hit)
      currentTime = 1005;
      const result2 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledOnce(); // still once

      // Third call after expiry (miss)
      currentTime = 1011;
      const result3 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(result3.status).toBe("ok");
    });

    it("deduplicates concurrent identical reads using shared Promise", async () => {
      const cache = new MemoryCache();
      const id = contractId();
      let simulateCallCount = 0;

      mockSimulateTransaction.mockImplementation(async () => {
        simulateCallCount++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { result: { retval: arg } };
      });

      // Launch 3 concurrent identical reads
      const [result1, result2, result3] = await Promise.all([
        readContract(
          networkConfig.rpcUrl,
          networkConfig.horizonUrl,
          networkConfig,
          {
            contractId: id,
            method: "balance",
            args: [arg],
            publicKey: Keypair.random().publicKey(),
            cache,
          },
        ),
        readContract(
          networkConfig.rpcUrl,
          networkConfig.horizonUrl,
          networkConfig,
          {
            contractId: id,
            method: "balance",
            args: [arg],
            publicKey: Keypair.random().publicKey(),
            cache,
          },
        ),
        readContract(
          networkConfig.rpcUrl,
          networkConfig.horizonUrl,
          networkConfig,
          {
            contractId: id,
            method: "balance",
            args: [arg],
            publicKey: Keypair.random().publicKey(),
            cache,
          },
        ),
      ]);

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(result3.status).toBe("ok");
      expect(simulateCallCount).toBe(1); // Only one RPC call for all three concurrent reads
    });

    it("uses default 5-minute TTL when not specified", async () => {
      const cache = new MemoryCache();
      const id = contractId();

      await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
        },
      );

      expect(cache.ttlMs).toBe(5 * 60 * 1000);
    });

    it("invalidates cached reads after a successful local contract modification", async () => {
      const cache = new MemoryCache();
      const id = contractId();
      const stateTracker = createContractStateTracker(cache, networkConfig.horizonUrl, {
        eventCheckIntervalMs: 60_000,
      });
      const fromXdrSpy = vi.spyOn(TransactionBuilder, "fromXDR").mockReturnValue({
        operations: [
          {
            type: "invokeHostFunction",
            func: {
              arm: () => "invokeContract",
              invokeContract: () => ({
                contractAddress: () => ({ mocked: true }),
                functionName: () => ({ toString: () => "increment" }),
                args: () => [],
              }),
            },
          },
        ],
      } as unknown as ReturnType<typeof TransactionBuilder.fromXDR>);
      mockFromScAddress.mockReturnValue({ toString: () => id });

      const result1 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
          stateTracker,
        },
      );

      const executeResult = await executeContract(
        networkConfig.rpcUrl,
        networkConfig,
        MOCK_SIGNED_XDR,
        { maxAttempts: 1, intervalMs: 0 },
        undefined,
        stateTracker,
      );

      const result2 = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
          stateTracker,
        },
      );

      expect(result1.status).toBe("ok");
      expect(executeResult.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
      expect(fromXdrSpy).toHaveBeenCalled();
    });

    it("does not invalidate cached reads when contract execution fails", async () => {
      const cache = new MemoryCache();
      const id = contractId();
      const stateTracker = createContractStateTracker(cache, networkConfig.horizonUrl, {
        eventCheckIntervalMs: 60_000,
      });
      mockGetTransaction.mockResolvedValue({ status: "FAILED", txHash: "tx-hash" });
      vi.spyOn(TransactionBuilder, "fromXDR").mockReturnValue({
        operations: [
          {
            type: "invokeHostFunction",
            func: {
              arm: () => "invokeContract",
              invokeContract: () => ({
                contractAddress: () => ({ mocked: true }),
                functionName: () => ({ toString: () => "increment" }),
                args: () => [],
              }),
            },
          },
        ],
      } as unknown as ReturnType<typeof TransactionBuilder.fromXDR>);
      mockFromScAddress.mockReturnValue({ toString: () => id });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      const executeResult = await executeContract(
        networkConfig.rpcUrl,
        networkConfig,
        MOCK_SIGNED_XDR,
        { maxAttempts: 1, intervalMs: 0 },
        undefined,
        stateTracker,
      );

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      expect(executeResult.status).toBe("error");
      expect(mockSimulateTransaction).toHaveBeenCalledOnce();
    });

    it("invalidates cached reads when the latest contract event changes", async () => {
      const cache = new MemoryCache();
      const id = contractId();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ _embedded: { records: [{ id: "evt-1", contractId: id }] } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ _embedded: { records: [{ id: "evt-1", contractId: id }] } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ _embedded: { records: [{ id: "evt-2", contractId: id }] } }),
        });
      const stateTracker = createContractStateTracker(cache, networkConfig.horizonUrl, {
        eventCheckIntervalMs: 0,
        fetch: fetchMock,
      });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("keeps cached reads when event lookup fails", async () => {
      const cache = new MemoryCache();
      const id = contractId();
      const fetchMock = vi.fn().mockRejectedValue(new Error("event lookup failed"));
      const stateTracker = createContractStateTracker(cache, networkConfig.horizonUrl, {
        eventCheckIntervalMs: 0,
        fetch: fetchMock,
      });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      await readContract(networkConfig.rpcUrl, networkConfig.horizonUrl, networkConfig, {
        contractId: id,
        method: "balance",
        args: [arg],
        publicKey: Keypair.random().publicKey(),
        cache,
        stateTracker,
      });

      expect(mockSimulateTransaction).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("generates different cache keys for different arguments", async () => {
      const cache = new MemoryCache();
      const id = contractId();

      await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
          cache,
        },
      );

      await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: id,
          method: "balance",
          args: [arg], // Same args, should hit cache
          publicKey: Keypair.random().publicKey(),
          cache,
        },
      );

      expect(mockSimulateTransaction).toHaveBeenCalledOnce();
    });

    it("preserves the original Horizon error as cause when source account load fails (#252)", async () => {
      const horizonError = new Error("Account not found (404)");
      (horizonError as any).response = { status: 404, data: { detail: "not found" } };
      mockLoadAccount.mockRejectedValueOnce(horizonError);

      const result = await readContract(
        networkConfig.rpcUrl,
        networkConfig.horizonUrl,
        networkConfig,
        {
          contractId: contractId(),
          method: "balance",
          args: [arg],
          publicKey: Keypair.random().publicKey(),
        },
      );

      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_READ_FAILED);
        expect(result.error.message).toContain("Failed to read contract");
        // The cause should be the original Horizon error, not a wrapped new Error
        expect(result.error.cause).toBe(horizonError);
      }
    });
  });

  describe("simulateTransaction caching", () => {
    let transactionXdr: string;
    let networkPassphrase: string;

    beforeAll(async () => {
      const actualSdk = await vi.importActual<
        typeof import("@stellar/stellar-sdk")
      >("@stellar/stellar-sdk");
      const contractId = actualSdk.StrKey.encodeContract(Buffer.alloc(32));
      const contract = new actualSdk.Contract(contractId);
      const op = contract.call("hello", actualSdk.xdr.ScVal.scvSymbol("world"));
      const sourceAccount = new actualSdk.Account(
        actualSdk.Keypair.random().publicKey(),
        "1",
      );
      const tx = new actualSdk.TransactionBuilder(sourceAccount, {
        fee: actualSdk.BASE_FEE,
        networkPassphrase: actualSdk.Networks.TESTNET,
      })
        .addOperation(op)
        .setTimeout(100)
        .build();
      transactionXdr = tx.toXDR();
      networkPassphrase = actualSdk.Networks.TESTNET;
    });

    beforeEach(() => {
      resetRpcSimulationMocks();
    });

    it("behaves as before if no cache option is provided (backward compatible)", async () => {
      const result1 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
      );
      const result2 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
      );

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
    });

    it("caches the result on cache miss and returns it on cache hit", async () => {
      const cache = new MemoryCache();

      const result1 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
        { cache },
      );
      const result2 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
        { cache },
      );

      expect(result1.status).toBe("ok");
      expect(result2.status).toBe("ok");
      expect(result1.data).toEqual(result2.data);
      expect(mockSimulateTransaction).toHaveBeenCalledOnce();
    });

    it("respects the TTL and expires the cache entry", async () => {
      let currentTime = 1000;
      const nowFn = () => currentTime;

      class ExpirableCache implements SorokitCache {
        private store = new Map<string, { value: any; expiresAt: number }>();
        get(key: string): unknown {
          const entry = this.store.get(key);
          if (!entry) return undefined;
          if (nowFn() >= entry.expiresAt) {
            this.store.delete(key);
            return undefined;
          }
          return entry.value;
        }
        set(key: string, value: unknown, ttlMs?: number): void {
          const ttl = ttlMs ?? 5 * 60 * 1000;
          this.store.set(key, { value, expiresAt: nowFn() + ttl });
        }
        invalidate(key: string): void {
          this.store.delete(key);
        }
        clear(): void {
          this.store.clear();
        }
      }

      const cache = new ExpirableCache();

      // First call (miss, TTL 10ms)
      const result1 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
        {
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledOnce();

      // Second call before expiry (hit)
      currentTime = 1005;
      const result2 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
        {
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledOnce(); // still once

      // Third call after expiry (miss)
      currentTime = 1011;
      const result3 = await simulateTransaction(
        networkConfig.rpcUrl,
        networkPassphrase,
        transactionXdr,
        {
          cache,
          ttlMs: 10,
        },
      );
      expect(mockSimulateTransaction).toHaveBeenCalledTimes(2);
    });
  });
});

describe("snapshotContractState and compareSnapshots (#39)", () => {
  beforeEach(() => {
    mockGetLedgerEntries.mockReset();
    clearSnapshots();
  });

  it("creates a snapshot with label and timestamp", async () => {
    mockGetLedgerEntries.mockResolvedValueOnce({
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
    });

    const result = await snapshotContractState(
      networkConfig.rpcUrl,
      contractId(),
      "my-snapshot",
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.label).toBe("my-snapshot");
    expect(result.data.timestamp).toBeTruthy();
    expect(result.data.state).toBeDefined();
  });

  it("generates a label automatically when none is provided", async () => {
    mockGetLedgerEntries.mockResolvedValueOnce({ entries: [] });

    const result = await snapshotContractState(
      networkConfig.rpcUrl,
      contractId(),
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.label).toMatch(/^snapshot-\d+$/);
  });

  it("extracts wasm executable info from contract instance", async () => {
    mockGetLedgerEntries.mockResolvedValueOnce({
      entries: [
        {
          val: {
            contractData: () => ({
              val: () => ({
                instance: () => ({
                  executable: () =>
                    xdr.ContractExecutable.contractExecutableWasm(
                      Buffer.alloc(32, 0xab),
                    ),
                }),
              }),
            }),
          },
        },
      ],
    });

    const result = await snapshotContractState(
      networkConfig.rpcUrl,
      contractId(),
      "wasm-snap",
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.state.executable).toBe("wasm");
    expect(typeof result.data.state.wasmHash).toBe("string");
  });

  it("stores an empty state when no ledger entries are returned", async () => {
    mockGetLedgerEntries.mockResolvedValueOnce({ entries: [] });

    const result = await snapshotContractState(
      networkConfig.rpcUrl,
      contractId(),
      "empty-snap",
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.state).toEqual({});
  });

  it("stores multiple snapshots and listSnapshots returns all", async () => {
    mockGetLedgerEntries.mockResolvedValue({ entries: [] });

    const id = contractId();
    await snapshotContractState(networkConfig.rpcUrl, id, "snap-a");
    await snapshotContractState(networkConfig.rpcUrl, id, "snap-b");

    const all = listSnapshots(id);
    expect(all).toHaveLength(2);
    expect(all.map((s) => s.label)).toEqual(
      expect.arrayContaining(["snap-a", "snap-b"]),
    );
  });

  it("compareSnapshots detects added keys", async () => {
    mockGetLedgerEntries.mockResolvedValue({ entries: [] });

    const id = contractId();
    await snapshotContractState(networkConfig.rpcUrl, id, "before");

    // Overwrite the stored snapshot state to simulate a change
    const beforeSnap = listSnapshots(id).find((s) => s.label === "before")!;
    (beforeSnap.state as Record<string, unknown>).foo = "bar";

    await snapshotContractState(networkConfig.rpcUrl, id, "after");
    // Manually add a new key to the "after" snapshot
    const afterSnap = listSnapshots(id).find((s) => s.label === "after")!;
    (afterSnap.state as Record<string, unknown>).foo = "bar";
    (afterSnap.state as Record<string, unknown>).newKey = "newValue";

    const diff = compareSnapshots("before", "after");
    expect(diff.status).toBe("ok");
    if (diff.status !== "ok") return;
    expect(diff.data.added).toEqual({ newKey: "newValue" });
  });

  it("compareSnapshots detects removed keys", async () => {
    mockGetLedgerEntries.mockResolvedValue({ entries: [] });

    const id = contractId();
    await snapshotContractState(networkConfig.rpcUrl, id, "snap1");
    await snapshotContractState(networkConfig.rpcUrl, id, "snap2");

    const snap1 = listSnapshots(id).find((s) => s.label === "snap1")!;
    (snap1.state as Record<string, unknown>).oldKey = "oldValue";

    const diff = compareSnapshots("snap1", "snap2");
    expect(diff.status).toBe("ok");
    if (diff.status !== "ok") return;
    expect(diff.data.removed).toEqual({ oldKey: "oldValue" });
  });

  it("compareSnapshots detects changed values", async () => {
    mockGetLedgerEntries.mockResolvedValue({ entries: [] });

    const id = contractId();
    await snapshotContractState(networkConfig.rpcUrl, id, "v1");
    await snapshotContractState(networkConfig.rpcUrl, id, "v2");

    const v1 = listSnapshots(id).find((s) => s.label === "v1")!;
    const v2 = listSnapshots(id).find((s) => s.label === "v2")!;
    (v1.state as Record<string, unknown>).count = 1;
    (v2.state as Record<string, unknown>).count = 2;

    const diff = compareSnapshots("v1", "v2");
    expect(diff.status).toBe("ok");
    if (diff.status !== "ok") return;
    expect(diff.data.changed).toEqual({ count: { from: 1, to: 2 } });
  });

  it("compareSnapshots returns error when a label is not found", () => {
    const diff = compareSnapshots("nonexistent-a", "nonexistent-b");
    expect(diff.status).toBe("error");
    if (diff.status !== "error") return;
    expect(diff.error.message).toContain("nonexistent-a");
  });

  it("clearSnapshots removes all stored snapshots", async () => {
    mockGetLedgerEntries.mockResolvedValue({ entries: [] });
    await snapshotContractState(networkConfig.rpcUrl, contractId(), "to-clear");
    clearSnapshots();
    expect(listSnapshots()).toHaveLength(0);
  });

  it("returns CONTRACT_READ_FAILED when RPC throws", async () => {
    mockGetLedgerEntries.mockRejectedValueOnce(new Error("RPC down"));

    const result = await snapshotContractState(
      networkConfig.rpcUrl,
      contractId(),
      "fail-snap",
    );
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_READ_FAILED);
  });
});

describe.skip("buildContractDeploy", () => {
  beforeEach(() => {
    mockGetLedgerEntries.mockReset();
    resetRpcSimulationMocks();
  });

  const validWasm = Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ]);

  it("returns TX_BUILD_FAILED if WASM size exceeds maximum", async () => {
    const hugeWasm = Buffer.alloc(256 * 1024 + 1, 0x00);
    const result = await buildContractDeploy(
      hugeWasm,
      Keypair.random().publicKey(),
      {
        rpcUrl: networkConfig.rpcUrl,
        horizonUrl: networkConfig.horizonUrl,
        networkConfig,
      },
    );
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.TX_BUILD_FAILED);
      expect(result.error.message).toContain("exceeds max size");
    }
  });

  it("returns TX_BUILD_FAILED if WASM magic bytes are missing", async () => {
    const invalidWasm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
    const result = await buildContractDeploy(
      invalidWasm,
      Keypair.random().publicKey(),
      {
        rpcUrl: networkConfig.rpcUrl,
        horizonUrl: networkConfig.horizonUrl,
        networkConfig,
      },
    );
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.TX_BUILD_FAILED);
      expect(result.error.message).toContain("missing magic bytes");
    }
  });

  it("successfully builds contract deployment XDR", async () => {
    const result = await buildContractDeploy(
      validWasm,
      Keypair.random().publicKey(),
      {
        rpcUrl: networkConfig.rpcUrl,
        horizonUrl: networkConfig.horizonUrl,
        networkConfig,
      },
    );
    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
    if (result.status === "ok") {
      expect(result.data.transactionXdr).toBeDefined();
    }
  });
});

import {
  SorokitErrorCode as SC,
  err as sorokitErr,
  ok as sorokitOk,
} from "../shared/response";
import { invokeBatchContracts } from "../soroban/invokeBatchContracts";
import type { BatchContractInvocation } from "../soroban/types";

vi.mock("../soroban/invokeContract", () => ({
  invokeContract: vi.fn(),
}));

import { invokeContract } from "../soroban/invokeContract";

const mockInvokeContract = invokeContract as ReturnType<typeof vi.fn>;

const RPC = "https://soroban-testnet.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";
const NETWORK = networkConfig;
const SIGN_FN = vi.fn(async (xdr: string) => xdr);

const CONTRACT_A = StrKey.encodeContract(Keypair.random().rawPublicKey());
const CONTRACT_B = StrKey.encodeContract(Keypair.random().rawPublicKey());

function makeInvocation(
  contractId: string,
  method = "call",
): BatchContractInvocation {
  return { contractId, method, publicKey: Keypair.random().publicKey() };
}

describe("invokeBatchContracts (#104)", () => {
  beforeEach(() => {
    mockInvokeContract.mockReset();
  });

  it("returns ok for all invocations when all succeed", async () => {
    mockInvokeContract
      .mockResolvedValueOnce(sorokitOk("hash-a"))
      .mockResolvedValueOnce(sorokitOk("hash-b"));

    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [makeInvocation(CONTRACT_A), makeInvocation(CONTRACT_B)],
      SIGN_FN,
    );

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("ok");
    if (results[0].status === "ok") expect(results[0].data).toBe("hash-a");
    expect(results[1].status).toBe("ok");
    if (results[1].status === "ok") expect(results[1].data).toBe("hash-b");
  });

  it("returns error for all invocations when all fail", async () => {
    mockInvokeContract
      .mockResolvedValueOnce(sorokitErr(SC.CONTRACT_INVOKE_FAILED, "contract A failed"))
      .mockResolvedValueOnce(sorokitErr(SC.CONTRACT_INVOKE_FAILED, "contract B failed"));

    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [makeInvocation(CONTRACT_A), makeInvocation(CONTRACT_B)],
      SIGN_FN,
    );

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("error");
    expect(results[1].status).toBe("error");
  });

  it("handles mixed success and failure results", async () => {
    mockInvokeContract
      .mockResolvedValueOnce(sorokitOk("hash-a"))
      .mockResolvedValueOnce(sorokitErr(SC.CONTRACT_INVOKE_FAILED, "contract B failed"));

    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [makeInvocation(CONTRACT_A, "mint"), makeInvocation(CONTRACT_B, "burn")],
      SIGN_FN,
    );

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("ok");
    expect(results[0].contractId).toBe(CONTRACT_A);
    expect(results[0].method).toBe("mint");
    expect(results[1].status).toBe("error");
    expect(results[1].contractId).toBe(CONTRACT_B);
    expect(results[1].method).toBe("burn");
  });

  it("captures unexpected thrown errors as error results", async () => {
    mockInvokeContract
      .mockResolvedValueOnce(sorokitOk("hash-a"))
      .mockRejectedValueOnce(new Error("network crash"));

    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [makeInvocation(CONTRACT_A), makeInvocation(CONTRACT_B)],
      SIGN_FN,
    );

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("ok");
    expect(results[1].status).toBe("error");
    if (results[1].status === "error") {
      expect(results[1].error.message).toContain("network crash");
    }
  });

  it("returns empty array for empty invocations list", async () => {
    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [],
      SIGN_FN,
    );
    expect(results).toEqual([]);
    expect(mockInvokeContract).not.toHaveBeenCalled();
  });

  it("passes pollConfig and logger options to each invokeContract call", async () => {
    mockInvokeContract.mockResolvedValue(sorokitOk("hash"));

    const pollConfig = { maxAttempts: 5, intervalMs: 500 };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [makeInvocation(CONTRACT_A)],
      SIGN_FN,
      { pollConfig, logger },
    );

    expect(mockInvokeContract).toHaveBeenCalledWith(
      RPC,
      NETWORK,
      HORIZON,
      expect.objectContaining({ contractId: CONTRACT_A }),
      SIGN_FN,
      pollConfig,
      logger,
    );
  });

  it("executes invocations sequentially when parallel is false", async () => {
    const order: number[] = [];
    mockInvokeContract.mockImplementation(async () => {
      const callIndex = mockInvokeContract.mock.calls.length;
      order.push(callIndex);
      return sorokitOk(`hash-${callIndex}`);
    });

    const results = await invokeBatchContracts(
      RPC,
      NETWORK,
      HORIZON,
      [
        makeInvocation(CONTRACT_A, "first"),
        makeInvocation(CONTRACT_B, "second"),
      ],
      SIGN_FN,
      { parallel: false },
    );

    expect(order).toEqual([1, 2]);
    expect(results).toHaveLength(2);
    expect(results[0].status).toBe("ok");
    expect(results[1].status).toBe("ok");
  });
});

import {
  decodeContractValue,
  encodeContractArgs,
} from "../soroban/contractEncoding";
import type { ContractMethod } from "../soroban/types";

// ─── #93 decodeContractValue ──────────────────────────────────────────────────

describe("decodeContractValue (#93)", () => {
  it("decodes bool true", () => {
    expect(decodeContractValue(xdr.ScVal.scvBool(true))).toBe(true);
  });

  it("decodes bool false", () => {
    expect(decodeContractValue(xdr.ScVal.scvBool(false))).toBe(false);
  });

  it("decodes u32", () => {
    expect(decodeContractValue(xdr.ScVal.scvU32(42))).toBe(42);
  });

  it("decodes i32 (negative)", () => {
    expect(decodeContractValue(xdr.ScVal.scvI32(-7))).toBe(-7);
  });

  it("decodes string", () => {
    expect(
      decodeContractValue(xdr.ScVal.scvString(Buffer.from("hello", "utf8"))),
    ).toBe("hello");
  });

  it("decodes symbol", () => {
    expect(decodeContractValue(xdr.ScVal.scvSymbol("tick"))).toBe("tick");
  });

  it("decodes void as undefined", () => {
    expect(decodeContractValue(xdr.ScVal.scvVoid())).toBeUndefined();
  });

  it("decodes vec recursively", () => {
    const vec = xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(2)]);
    expect(decodeContractValue(vec)).toEqual([1, 2]);
  });

  it("decodes map to plain object", () => {
    const map = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvString(Buffer.from("a", "utf8")),
        val: xdr.ScVal.scvU32(10),
      }),
    ]);
    expect(decodeContractValue(map)).toEqual({ a: 10 });
  });
});

// ─── #94 encodeContractArgs ───────────────────────────────────────────────────

describe("encodeContractArgs (#94)", () => {
  const method = (inputs: ContractMethod["inputs"]): ContractMethod => ({
    name: "test",
    inputs,
    returnType: null,
  });

  it("encodes u32", () => {
    const [val] = encodeContractArgs(
      method([{ name: "n", type: "u32" }]),
      [99],
    );
    expect(val.switch()).toEqual(xdr.ScValType.scvU32());
    expect(val.u32()).toBe(99);
  });

  it("encodes i32 negative", () => {
    const [val] = encodeContractArgs(
      method([{ name: "n", type: "i32" }]),
      [-5],
    );
    expect(val.switch()).toEqual(xdr.ScValType.scvI32());
    expect(val.i32()).toBe(-5);
  });

  it("encodes bool", () => {
    const [val] = encodeContractArgs(method([{ name: "b", type: "bool" }]), [
      true,
    ]);
    expect(val.switch()).toEqual(xdr.ScValType.scvBool());
    expect(val.b()).toBe(true);
  });

  it("encodes string", () => {
    const [val] = encodeContractArgs(method([{ name: "s", type: "string" }]), [
      "world",
    ]);
    expect(val.switch()).toEqual(xdr.ScValType.scvString());
    expect(Buffer.from(val.str()).toString("utf8")).toBe("world");
  });

  it("encodes symbol", () => {
    const [val] = encodeContractArgs(method([{ name: "s", type: "symbol" }]), [
      "tick",
    ]);
    expect(val.switch()).toEqual(xdr.ScValType.scvSymbol());
  });

  it("encodes vec from array", () => {
    const [val] = encodeContractArgs(method([{ name: "v", type: "vec" }]), [
      [1, 2, 3],
    ]);
    expect(val.switch()).toEqual(xdr.ScValType.scvVec());
  });

  it("encodes map from object", () => {
    const [val] = encodeContractArgs(method([{ name: "m", type: "map" }]), [
      { x: 1 },
    ]);
    expect(val.switch()).toEqual(xdr.ScValType.scvMap());
  });

  it("throws when argument count mismatches", () => {
    expect(() =>
      encodeContractArgs(
        method([
          { name: "a", type: "u32" },
          { name: "b", type: "u32" },
        ]),
        [1],
      ),
    ).toThrow(/expects 2/);
  });

  it("throws when value type is wrong for bool", () => {
    expect(() =>
      encodeContractArgs(method([{ name: "b", type: "bool" }]), ["not-a-bool"]),
    ).toThrow(/expected boolean/);
  });

  it("throws when u32 value is negative", () => {
    expect(() =>
      encodeContractArgs(method([{ name: "n", type: "u32" }]), [-1]),
    ).toThrow(/out of range/);
  });

  it("encodes zero args when method has no inputs", () => {
    const result = encodeContractArgs(method([]), []);
    expect(result).toEqual([]);
  });

  it("encodes ABI-described custom structs with typed fields", () => {
    const val = serializeCustomType(
      [
        { name: "recipient", type: "address" },
        { name: "amount", type: "u128" },
        { name: "tags", type: { type: "vec", elementType: "symbol" } },
      ],
      {
        recipient: Keypair.random().publicKey(),
        amount: 100n,
        tags: ["royalty", "primary"],
      },
      "payment",
    );

    expect(val.switch()).toEqual(xdr.ScValType.scvMap());
    expect(val.map()).toHaveLength(3);
  });

  it("encodes and decodes typed ABI values", () => {
    const encoded = encodeAbiValue({ type: "vec", elementType: "u32" }, [1, 2], "ids");

    expect(encoded.switch()).toEqual(xdr.ScValType.scvVec());
    expect(decodeAbiValue(encoded)).toEqual([1, 2]);
  });
});

describe("simulateTransaction resource details", () => {
  beforeEach(() => {
    resetRpcSimulationMocks();
  });

  it("returns resource usage and fee breakdown when RPC exposes them", async () => {
    const actualSdk = await vi.importActual<
      typeof import("@stellar/stellar-sdk")
    >("@stellar/stellar-sdk");
    const contract = new actualSdk.Contract(
      actualSdk.StrKey.encodeContract(Buffer.alloc(32)),
    );
    const sourceAccount = new actualSdk.Account(
      actualSdk.Keypair.random().publicKey(),
      "1",
    );
    const transactionXdr = new actualSdk.TransactionBuilder(sourceAccount, {
      fee: actualSdk.BASE_FEE,
      networkPassphrase: actualSdk.Networks.TESTNET,
    })
      .addOperation(contract.call("hello", actualSdk.xdr.ScVal.scvSymbol("world")))
      .setTimeout(100)
      .build()
      .toXDR();

    mockSimulateTransaction.mockResolvedValueOnce({
      minResourceFee: "1200",
      refundableFee: "200",
      nonRefundableFee: "1000",
      transactionData: {
        resources: () => ({
          instructions: () => 50000,
          readBytes: () => 128,
          writeBytes: () => 64,
          footprint: () => ({
            readOnly: () => ["ro"],
            readWrite: () => ["rw"],
          }),
        }),
      },
    });

    const result = await simulateTransaction(
      networkConfig.rpcUrl,
      actualSdk.Networks.TESTNET,
      transactionXdr,
    );

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.fee).toBe("1200");
      expect(result.data.resourceUsage?.instructions).toBe("50000");
      expect(result.data.resourceUsage?.readLedgerEntries).toBe(1);
      expect(result.data.feeBreakdown).toEqual({
        minResourceFee: "1200",
        refundableFee: "200",
        nonRefundableFee: "1000",
        total: "1200",
      });
    }
  });
});

// ─── #746 RPC response shape validation in extractResourceUsage ──────────────

describe("#746 RPC response shape validation in extractResourceUsage", () => {
  beforeEach(() => {
    resetRpcSimulationMocks();
  });

  it("extracts resource usage without warning when response has complete transactionData", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      transactionData: {
        resources: () => ({
          instructions: () => 50000,
          readBytes: () => 128,
          writeBytes: () => 64,
          footprint: () => ({
            readOnly: () => ["ro"],
            readWrite: () => ["rw"],
          }),
        }),
      },
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(usage.instructions).toBe("50000");
    expect(usage.readBytes).toBe(128);
    expect(usage.writeBytes).toBe(64);
    expect(usage.readLedgerEntries).toBe(1);
    expect(usage.writeLedgerEntries).toBe(1);
    expect(usage.missingFields).toBeUndefined();
    expect(usage.warning).toBeUndefined();
    warnSpy.mockRestore();
  });

  it("extracts resource usage without warning when response has complete cost object", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      cost: {
        cpuInsns: "75000",
        memBytes: 256,
      },
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(usage.instructions).toBe("75000");
    expect(usage.writeBytes).toBe(256);
    expect(usage.missingFields).toBeUndefined();
    expect(usage.warning).toBeUndefined();
    warnSpy.mockRestore();
  });

  it("logs a warning when cost.cpuInsns is missing and does not coerce to zero", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      cost: {
        memBytes: 128,
      },
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("cost.cpuInsns"),
    );
    expect(usage.instructions).toBeUndefined();
    expect(usage.instructions).not.toBe("0");
    expect(usage.writeBytes).toBe(128);
    expect(usage.missingFields).toContain("cost.cpuInsns");
    expect(usage.warning).toBeDefined();
    warnSpy.mockRestore();
  });

  it("logs a warning when cost.memBytes is missing and does not coerce to zero", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      cost: {
        cpuInsns: 10000,
      },
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("cost.memBytes"),
    );
    expect(usage.writeBytes).toBeUndefined();
    expect(usage.writeBytes).not.toBe(0);
    expect(usage.instructions).toBe("10000");
    expect(usage.missingFields).toContain("cost.memBytes");
    warnSpy.mockRestore();
  });

  it("logs a warning when cost object is completely empty", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      cost: {},
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("cost.cpuInsns"),
    );
    expect(usage.instructions).toBeUndefined();
    expect(usage.writeBytes).toBeUndefined();
    expect(usage.missingFields).toEqual(["cost.cpuInsns", "cost.memBytes"]);
    warnSpy.mockRestore();
  });

  it("logs a warning when both cost and transactionData are missing", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      minResourceFee: "100",
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("cost, transactionData"),
    );
    expect(usage.instructions).toBeUndefined();
    expect(usage.writeBytes).toBeUndefined();
    expect(usage.missingFields).toEqual(["cost", "transactionData"]);
    warnSpy.mockRestore();
  });

  it("logs a warning when transactionData is present but missing resources", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      transactionData: {},
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("transactionData.resources"),
    );
    expect(usage.missingFields).toContain("transactionData.resources");
    warnSpy.mockRestore();
  });

  it("logs a warning when transactionData resources is missing instructions and writeBytes", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const simResult = {
      transactionData: {
        resources: () => ({
          readBytes: () => 512,
        }),
      },
    };

    const usage = extractResourceUsage(simResult);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("instructions"),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("writeBytes"),
    );
    expect(usage.readBytes).toBe(512);
    expect(usage.instructions).toBeUndefined();
    expect(usage.writeBytes).toBeUndefined();
    expect(usage.missingFields).toEqual(["instructions", "writeBytes"]);
    warnSpy.mockRestore();
  });

  it("throws a validation error when strict option is enabled for incomplete response", () => {
    const simResult = {
      cost: {
        memBytes: 100,
      },
    };

    expect(() =>
      extractResourceUsage(simResult, { strict: true }),
    ).toThrowError(/missing required resource fields.*cost\.cpuInsns/);
  });

  it("delegates warning to custom logger when provided", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const customWarn = vi.fn();
    const simResult = { cost: {} };

    extractResourceUsage(simResult, {
      logger: { warn: customWarn },
    });

    expect(customWarn).toHaveBeenCalledOnce();
    expect(customWarn).toHaveBeenCalledWith(
      expect.stringContaining("cost.cpuInsns"),
    );
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("validateResourceUsageResponse reports validity and missing fields correctly", () => {
    expect(validateResourceUsageResponse(null).valid).toBe(false);
    expect(validateResourceUsageResponse({}).valid).toBe(false);
    expect(validateResourceUsageResponse({ cost: {} }).valid).toBe(false);
    expect(
      validateResourceUsageResponse({
        cost: { cpuInsns: 100, memBytes: 50 },
      }).valid,
    ).toBe(true);
    expect(
      validateResourceUsageResponse({
        cost: { cpuInsns: 0, memBytes: 0 },
      }).valid,
    ).toBe(true);
  });

  it("simulateTransaction emits warning and does not synthesize zero values on incomplete RPC response", async () => {
    const actualSdk = await vi.importActual<
      typeof import("@stellar/stellar-sdk")
    >("@stellar/stellar-sdk");
    const contract = new actualSdk.Contract(
      actualSdk.StrKey.encodeContract(Buffer.alloc(32)),
    );
    const sourceAccount = new actualSdk.Account(
      actualSdk.Keypair.random().publicKey(),
      "1",
    );
    const transactionXdr = new actualSdk.TransactionBuilder(sourceAccount, {
      fee: actualSdk.BASE_FEE,
      networkPassphrase: actualSdk.Networks.TESTNET,
    })
      .addOperation(contract.call("hello", actualSdk.xdr.ScVal.scvSymbol("world")))
      .setTimeout(100)
      .build()
      .toXDR();

    mockSimulateTransaction.mockResolvedValueOnce({
      minResourceFee: "1000",
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await simulateTransaction(
      networkConfig.rpcUrl,
      actualSdk.Networks.TESTNET,
      transactionXdr,
    );

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.success).toBe(true);
      expect(result.data.resourceUsage?.instructions).toBeUndefined();
      expect(result.data.resourceUsage?.instructions).not.toBe("0");
      expect(result.data.resourceUsage?.writeBytes).toBeUndefined();
      expect(result.data.resourceUsage?.writeBytes).not.toBe(0);
      expect(result.data.resourceUsage?.missingFields).toEqual([
        "cost",
        "transactionData",
      ]);
      expect(result.data.warning).toBeDefined();
    }
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it("simulateTransaction fails when strictResourceValidation is set and response is incomplete", async () => {
    const actualSdk = await vi.importActual<
      typeof import("@stellar/stellar-sdk")
    >("@stellar/stellar-sdk");
    const contract = new actualSdk.Contract(
      actualSdk.StrKey.encodeContract(Buffer.alloc(32)),
    );
    const sourceAccount = new actualSdk.Account(
      actualSdk.Keypair.random().publicKey(),
      "1",
    );
    const transactionXdr = new actualSdk.TransactionBuilder(sourceAccount, {
      fee: actualSdk.BASE_FEE,
      networkPassphrase: actualSdk.Networks.TESTNET,
    })
      .addOperation(contract.call("hello", actualSdk.xdr.ScVal.scvSymbol("world")))
      .setTimeout(100)
      .build()
      .toXDR();

    mockSimulateTransaction.mockResolvedValueOnce({
      minResourceFee: "1000",
      cost: {},
    });

    const result = await simulateTransaction(
      networkConfig.rpcUrl,
      actualSdk.Networks.TESTNET,
      transactionXdr,
      { strictResourceValidation: true },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.TX_SIMULATE_FAILED);
      expect(result.error.message).toContain("cost.cpuInsns");
    }
  });
});

// ─── #90 XDR validation in prepareContractCall ───────────────────────────────

describe("prepareContractCall XDR validation (#90)", () => {
  beforeEach(() => {
    resetRpcSimulationMocks();
    // Return malformed XDR from assembleTransaction
    mockAssembleTransaction.mockReturnValue({
      build: () => ({
        fee: "100",
        toXDR: () => "!!!invalid-xdr!!!",
      }),
    });
  });

  it("returns CONTRACT_PREPARE_FAILED when assembled XDR is malformed", async () => {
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

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("malformed XDR");
    }
  });
});

describe.skip("simulateContractSafe (#97)", () => {
  let transactionXdr: string;
  let networkPassphrase: string;

  beforeAll(async () => {
    const actualSdk = await vi.importActual<
      typeof import("@stellar/stellar-sdk")
    >("@stellar/stellar-sdk");
    const contractId = actualSdk.StrKey.encodeContract(Buffer.alloc(32));
    const contract = new actualSdk.Contract(contractId);
    const op = contract.call("hello", actualSdk.xdr.ScVal.scvSymbol("world"));
    const sourceAccount = new actualSdk.Account(
      actualSdk.Keypair.random().publicKey(),
      "1",
    );
    const tx = new actualSdk.TransactionBuilder(sourceAccount, {
      fee: actualSdk.BASE_FEE,
      networkPassphrase: actualSdk.Networks.TESTNET,
    })
      .addOperation(op)
      .setTimeout(100)
      .build();
    transactionXdr = tx.toXDR();
    networkPassphrase = actualSdk.Networks.TESTNET;
  });

  beforeEach(() => {
    resetRpcSimulationMocks();
  });

  it("returns simulation result on success without fallback", async () => {
    mockSimulateTransaction.mockResolvedValueOnce({
      minResourceFee: "12345",
    });
    const result = await simulateContractSafe(
      networkConfig.rpcUrl,
      networkPassphrase,
      transactionXdr,
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.success).toBe(true);
    expect(result.data.fee).toBe("12345");
    expect(result.data.fromFallback).toBe(false);
  });

  it("returns fallback when simulation throws and allowFail is true", async () => {
    mockSimulateTransaction.mockRejectedValueOnce(new Error("rpc down"));
    const result = await simulateContractSafe(
      networkConfig.rpcUrl,
      networkPassphrase,
      transactionXdr,
      { allowFail: true, fallbackFee: "500000" },
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.fromFallback).toBe(true);
    expect(result.data.fee).toBe("500000");
  });

  it("propagates error when allowFail is false", async () => {
    mockSimulateTransaction.mockRejectedValueOnce(new Error("rpc down"));
    const result = await simulateContractSafe(
      networkConfig.rpcUrl,
      networkPassphrase,
      transactionXdr,
    );
    expect(result.status).toBe("error");
  });

  it("uses a default fallback fee when none is provided", async () => {
    mockSimulateTransaction.mockRejectedValueOnce(new Error("rpc down"));
    const result = await simulateContractSafe(
      networkConfig.rpcUrl,
      networkPassphrase,
      transactionXdr,
      { allowFail: true },
    );
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.data.fromFallback).toBe(true);
    expect(Number(result.data.fee)).toBeGreaterThan(0);
  });
});

import { parseContractResult } from "../soroban/parseContractResult";

describe("parseContractResult (#119)", () => {
  it("parses bool true with type", () => {
    const result = parseContractResult(xdr.ScVal.scvBool(true));
    expect(result.type).toBe("bool");
    expect(result.value).toBe(true);
  });

  it("parses bool false with type", () => {
    const result = parseContractResult(xdr.ScVal.scvBool(false));
    expect(result.type).toBe("bool");
    expect(result.value).toBe(false);
  });

  it("parses u32", () => {
    const result = parseContractResult(xdr.ScVal.scvU32(42));
    expect(result.type).toBe("u32");
    expect(result.value).toBe(42);
  });

  it("parses i32 negative", () => {
    const result = parseContractResult(xdr.ScVal.scvI32(-7));
    expect(result.type).toBe("i32");
    expect(result.value).toBe(-7);
  });

  it("parses u64 as bigint", () => {
    const result = parseContractResult(
      xdr.ScVal.scvU64(new xdr.Uint64("100")),
    );
    expect(result.type).toBe("u64");
    expect(result.value).toBe(100n);
  });

  it("parses i64 as bigint", () => {
    const result = parseContractResult(
      xdr.ScVal.scvI64(new xdr.Int64("-50")),
    );
    expect(result.type).toBe("i64");
    expect(result.value).toBe(-50n);
  });

  it("parses u128 as bigint", () => {
    const result = parseContractResult(
      xdr.ScVal.scvU128(
        new xdr.UInt128Parts({ hi: new xdr.Uint64("0"), lo: new xdr.Uint64("999") }),
      ),
    );
    expect(result.type).toBe("u128");
    expect(result.value).toBe(999n);
  });

  it("parses i128 as bigint (positive)", () => {
    const result = parseContractResult(
      xdr.ScVal.scvI128(
        new xdr.Int128Parts({ hi: new xdr.Int64("0"), lo: new xdr.Uint64("1234") }),
      ),
    );
    expect(result.type).toBe("i128");
    expect(result.value).toBe(1234n);
  });

  it("parses string", () => {
    const result = parseContractResult(
      xdr.ScVal.scvString(Buffer.from("hello", "utf8")),
    );
    expect(result.type).toBe("string");
    expect(result.value).toBe("hello");
  });

  it("parses symbol", () => {
    const result = parseContractResult(xdr.ScVal.scvSymbol("tick"));
    expect(result.type).toBe("symbol");
    expect(result.value).toBe("tick");
  });

  it("parses bytes", () => {
    const result = parseContractResult(xdr.ScVal.scvBytes(Buffer.from([1, 2, 3])));
    expect(result.type).toBe("bytes");
    expect(result.value).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("parses void as undefined", () => {
    const result = parseContractResult(xdr.ScVal.scvVoid());
    expect(result.type).toBe("void");
    expect(result.value).toBeUndefined();
  });

  it("parses vec recursively", () => {
    const result = parseContractResult(
      xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(2)]),
    );
    expect(result.type).toBe("vec");
    expect(result.value).toEqual([1, 2]);
  });

  it("parses map to plain object", () => {
    const result = parseContractResult(
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvString(Buffer.from("a", "utf8")),
          val: xdr.ScVal.scvU32(10),
        }),
      ]),
    );
    expect(result.type).toBe("map");
    expect(result.value).toEqual({ a: 10 });
  });

  it("returns the expected type in result when validation passes", () => {
    const result = parseContractResult(xdr.ScVal.scvU32(5), "u32");
    expect(result.type).toBe("u32");
    expect(result.value).toBe(5);
  });

  it("returns the expected type for bool validation", () => {
    const result = parseContractResult(xdr.ScVal.scvBool(true), "bool");
    expect(result.type).toBe("bool");
    expect(result.value).toBe(true);
  });

  it("returns the expected type for string validation", () => {
    const result = parseContractResult(
      xdr.ScVal.scvString(Buffer.from("hi", "utf8")),
      "string",
    );
    expect(result.type).toBe("string");
    expect(result.value).toBe("hi");
  });

  it("returns the expected type for void validation", () => {
    const result = parseContractResult(xdr.ScVal.scvVoid(), "void");
    expect(result.type).toBe("void");
    expect(result.value).toBeUndefined();
  });

  it("returns the expected type for vec validation", () => {
    const result = parseContractResult(
      xdr.ScVal.scvVec([xdr.ScVal.scvBool(true)]),
      "vec",
    );
    expect(result.type).toBe("vec");
  });

  it("returns the expected type for map validation", () => {
    const result = parseContractResult(
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvString(Buffer.from("k", "utf8")),
          val: xdr.ScVal.scvU32(1),
        }),
      ]),
      "map",
    );
    expect(result.type).toBe("map");
  });

  it("throws TypeError when expected type does not match (u32 vs bool)", () => {
    expect(() =>
      parseContractResult(xdr.ScVal.scvBool(true), "u32"),
    ).toThrow(TypeError);
  });

  it("throws TypeError when expected type does not match (string vs u32)", () => {
    expect(() =>
      parseContractResult(xdr.ScVal.scvU32(1), "string"),
    ).toThrow(TypeError);
  });

  it("throws TypeError when expected type does not match (i32 vs void)", () => {
    expect(() =>
      parseContractResult(xdr.ScVal.scvVoid(), "i32"),
    ).toThrow(TypeError);
  });

  it("throws with descriptive message on type mismatch", () => {
    expect(() =>
      parseContractResult(xdr.ScVal.scvBool(false), "u128"),
    ).toThrow(/expected type "u128" but got "bool"/);
  });

  it("does not throw when expected type is omitted", () => {
    expect(() => parseContractResult(xdr.ScVal.scvBool(true))).not.toThrow();
  });

  it("infers type from the ScVal when expected type is omitted", () => {
    const result = parseContractResult(xdr.ScVal.scvI32(-1));
    expect(result.type).toBe("i32");
    expect(result.value).toBe(-1);
  });

  it("validates u64 expected type", () => {
    const result = parseContractResult(
      xdr.ScVal.scvU64(new xdr.Uint64("1")),
      "u64",
    );
    expect(result.type).toBe("u64");
    expect(result.value).toBe(1n);
  });

  it("validates i64 expected type", () => {
    const result = parseContractResult(
      xdr.ScVal.scvI64(new xdr.Int64("0")),
      "i64",
    );
    expect(result.type).toBe("i64");
    expect(result.value).toBe(0n);
  });

  it("validates u128 expected type", () => {
    const result = parseContractResult(
      xdr.ScVal.scvU128(
        new xdr.UInt128Parts({ hi: new xdr.Uint64("0"), lo: new xdr.Uint64("7") }),
      ),
      "u128",
    );
    expect(result.type).toBe("u128");
    expect(result.value).toBe(7n);
  });

  it("validates i128 expected type", () => {
    const result = parseContractResult(
      xdr.ScVal.scvI128(
        new xdr.Int128Parts({ hi: new xdr.Int64("0"), lo: new xdr.Uint64("11") }),
      ),
      "i128",
    );
    expect(result.type).toBe("i128");
    expect(result.value).toBe(11n);
  });

  it("validates symbol expected type", () => {
    const result = parseContractResult(xdr.ScVal.scvSymbol("name"), "symbol");
    expect(result.type).toBe("symbol");
    expect(result.value).toBe("name");
  });

  it("validates bytes expected type", () => {
    const result = parseContractResult(
      xdr.ScVal.scvBytes(Buffer.from([0xff])),
      "bytes",
    );
    expect(result.type).toBe("bytes");
  });

  it("validates address expected type", () => {
    const addr = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeAccount(
        xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32)),
      ),
    );
    const result = parseContractResult(addr, "address");
    expect(result.type).toBe("address");
  });

  it("throws for mismatched address expected type", () => {
    expect(() =>
      parseContractResult(xdr.ScVal.scvU32(1), "address"),
    ).toThrow(TypeError);
  });
});

import { validateContractArgs } from "../soroban/contractMetadata";

describe("validateContractArgs", () => {
  const method = (inputs: ContractMethod["inputs"]): ContractMethod => ({
    name: "transfer",
    inputs,
    returnType: null,
  });

  it("passes when all arg types match the ABI", () => {
    const result = validateContractArgs(
      method([
        { name: "from", type: "address" },
        { name: "amount", type: "u128" },
      ]),
      [
        xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(
            xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32)),
          ),
        ),
        xdr.ScVal.scvU128(
          new xdr.UInt128Parts({ hi: new xdr.Uint64("0"), lo: new xdr.Uint64("100") }),
        ),
      ],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );

    expect(result.status).toBe("ok");
  });

  it("returns error when a string is passed where u128 is expected", () => {
    const result = validateContractArgs(
      method([{ name: "amount", type: "u128" }]),
      [xdr.ScVal.scvString(Buffer.from("not-a-number", "utf8"))],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("amount");
      expect(result.error.message).toContain("u128");
      expect(result.error.message).toContain("string");
    }
  });

  it("returns error with position and field name for mismatched second arg", () => {
    const result = validateContractArgs(
      method([
        { name: "from", type: "address" },
        { name: "amount", type: "u128" },
      ]),
      [
        xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(
            xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32)),
          ),
        ),
        xdr.ScVal.scvBool(true),
      ],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("amount");
      expect(result.error.message).toContain("position 1");
    }
  });

  it("passes with zero args when method has no inputs", () => {
    const result = validateContractArgs(
      method([]),
      [],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );
    expect(result.status).toBe("ok");
  });

  it("passes when args match a parameterized vec type", () => {
    const result = validateContractArgs(
      method([{ name: "ids", type: "vec<address>" }]),
      [xdr.ScVal.scvVec([])],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );
    expect(result.status).toBe("ok");
  });

  it("returns error including expected and actual type in message", () => {
    const result = validateContractArgs(
      method([{ name: "flag", type: "bool" }]),
      [xdr.ScVal.scvU32(1)],
      SorokitErrorCode.CONTRACT_PREPARE_FAILED,
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("bool");
      expect(result.error.message).toContain("u32");
    }
  });

  it("is called in prepareContractCall and returns error before simulation", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "transfer",
        args: [xdr.ScVal.scvString(Buffer.from("wrong", "utf8"))],
        publicKey: Keypair.random().publicKey(),
        cachedMetadata: [
          { name: "transfer", inputs: [{ name: "amount", type: "u128" }], returnType: null },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("amount");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });
});

// ─── #383 contract method visibility and authorization ─────────────────────

describe("contract method visibility and authorization (#383)", () => {
  const OWNER_KEY = Keypair.random().publicKey();

  it("allows prepareContractCall for a method with public visibility", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "transfer",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "transfer", inputs: [], returnType: null, visibility: "public" },
        ],
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("rejects prepareContractCall for a method with private visibility", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "internal_helper",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "internal_helper", inputs: [], returnType: null, visibility: "private" },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("private");
      expect(result.error.message).toContain("internal_helper");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("rejects prepareContractCall for a method with admin visibility", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "upgrade",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "upgrade", inputs: [], returnType: null, visibility: "admin" },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("admin");
      expect(result.error.message).toContain("upgrade");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("rejects prepareContractCall for a method with restricted visibility", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "restricted_fn",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "restricted_fn", inputs: [], returnType: null, visibility: "restricted" },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("restricted");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("allows methods without visibility metadata (backward compatible)", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "legacy_method",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "legacy_method", inputs: [], returnType: null },
        ],
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("allows calls when the invoking account is in requiredSigners", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "authorized_fn",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          {
            name: "authorized_fn",
            inputs: [],
            returnType: null,
            authorizationRequirements: { requiredSigners: [OWNER_KEY] },
          },
        ],
      },
    );

    expect(result.status).toBe("ok");
    expect(mockSimulateTransaction).toHaveBeenCalledOnce();
  });

  it("rejects calls when the invoking account is not in requiredSigners", async () => {
    resetRpcSimulationMocks();

    const unauthorizedKey = Keypair.random().publicKey();
    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "authorized_fn",
        args: [],
        publicKey: unauthorizedKey,
        cachedMetadata: [
          {
            name: "authorized_fn",
            inputs: [],
            returnType: null,
            authorizationRequirements: { requiredSigners: [OWNER_KEY] },
          },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      expect(result.error.message).toContain("authorization");
      expect(result.error.message).not.toContain(OWNER_KEY);
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });

  it("allows calls when requiredSigners is empty", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "open_fn",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          {
            name: "open_fn",
            inputs: [],
            returnType: null,
            authorizationRequirements: { requiredSigners: [] },
          },
        ],
      },
    );

    expect(result.status).toBe("ok");
  });

  it("still validates argument counts alongside visibility checks", async () => {
    resetRpcSimulationMocks();

    const result = await prepareContractCall(
      networkConfig.rpcUrl,
      networkConfig,
      networkConfig.horizonUrl,
      {
        contractId: contractId(),
        method: "transfer",
        args: [],
        publicKey: OWNER_KEY,
        cachedMetadata: [
          { name: "transfer", inputs: [{ name: "amount", type: "u128" }], returnType: null, visibility: "public" },
        ],
      },
    );

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.CONTRACT_PREPARE_FAILED);
      // #843: message now names the specific missing parameter.
      expect(result.error.message).toContain("missing required parameter");
      expect(result.error.message).toContain("amount");
      expect(result.error.message).toContain("Expected 1 argument");
    }
    expect(mockSimulateTransaction).not.toHaveBeenCalled();
  });
});

// ─── #1115 Soroban Storage Key Building ───────────────────────────────────────

describe("SorobanStorageKeyBuilder (#1115)", () => {
  const validContractId = StrKey.encodeContract(Buffer.alloc(32, 0x22));
  const validAccountId = Keypair.random().publicKey();

  it("builds contract-scoped persistent and temporary storage keys fluently", () => {
    const persistent = SorobanStorageKeyBuilder.contract(validContractId)
      .symbol("Balance")
      .address(validAccountId)
      .build();

    expect(persistent.scope).toBe("contract");
    expect(persistent.durability).toBe("persistent");
    expect(persistent.contractId).toBe(validContractId);
    expect(persistent.keyScVal.switch().name).toBe("scvVec");
    expect(persistent.ledgerKey.switch().name).toBe("contractData");
    expect(typeof persistent.xdrBase64).toBe("string");
    expect(persistent.xdrBase64.length).toBeGreaterThan(0);

    const decoded = xdr.LedgerKey.fromXDR(persistent.xdrBase64, "base64");
    expect(decoded.contractData().durability().name).toBe("persistent");

    const temporary = createStorageKeyBuilder("contract", validContractId, "temporary")
      .symbol("Allowance")
      .u32(42)
      .build();
    expect(temporary.durability).toBe("temporary");
    expect(temporary.ledgerKey.contractData().durability().name).toBe("temporary");
  });

  it("builds instance-scoped storage keys", () => {
    const instanceKey = SorobanStorageKeyBuilder.instance(validContractId).build();
    expect(instanceKey.scope).toBe("instance");
    expect(instanceKey.durability).toBe("persistent");
    expect(instanceKey.keyScVal.switch().name).toBe("scvLedgerKeyContractInstance");
    expect(instanceKey.ledgerKey.contractData().key().switch().name).toBe(
      "scvLedgerKeyContractInstance",
    );
  });

  it("builds account-scoped ledger keys and account-scoped contract keys", () => {
    const accountLedgerKey = SorobanStorageKeyBuilder.account(validAccountId).build();
    expect(accountLedgerKey.scope).toBe("account");
    expect(accountLedgerKey.accountId).toBe(validAccountId);
    expect(accountLedgerKey.ledgerKey.switch().name).toBe("account");

    const accountContractKey = SorobanStorageKeyBuilder.account(validAccountId)
      .forContract(validContractId, "persistent")
      .symbol("Stake")
      .build();
    expect(accountContractKey.ledgerKey.switch().name).toBe("contractData");
    expect(accountContractKey.keyScVal.switch().name).toBe("scvVec");
  });

  it("supports all Soroban key types and nested Vec/Map keys", () => {
    const built = SorobanStorageKeyBuilder.contract(validContractId)
      .symbol("Root")
      .string("label")
      .u32(7)
      .i32(-3)
      .u64(1000n)
      .i64(-500n)
      .u128(123456789012345678901234n)
      .i128(-987654321098765432109n)
      .bool(true)
      .bytes(new Uint8Array([1, 2, 3, 4]))
      .vec((sub) => sub.symbol("Inner").u32(99).vec((deep) => deep.string("leaf")))
      .map([
        [{ type: "symbol", value: "k1" }, { type: "u32", value: 1 }],
        [{ type: "symbol", value: "k2" }, { type: "bool", value: false }],
      ])
      .build();

    expect(built.segments).toHaveLength(12);
    expect(built.keyScVal.switch().name).toBe("scvVec");
    const rawBuf = SorobanStorageKeyBuilder.contract(validContractId)
      .symbol("Only")
      .toXdr("raw");
    expect(Buffer.isBuffer(rawBuf)).toBe(true);
  });

  it("supports declarative buildStorageKey specification", () => {
    const built = buildStorageKey({
      scope: "contract",
      contractId: validContractId,
      durability: "persistent",
      keys: [
        { type: "symbol", value: "Pool" },
        {
          type: "vec",
          value: [
            { type: "address", value: validAccountId },
            { type: "u64", value: "55" },
          ],
        },
      ],
    });
    expect(built.keyScVal.switch().name).toBe("scvVec");
    expect(built.segments).toHaveLength(2);
  });

  it("validates contract IDs, account IDs, symbols, integer bounds, and missing keys", () => {
    expect(() => SorobanStorageKeyBuilder.contract("INVALID")).toThrow(
      StorageKeyValidationError,
    );
    expect(() => SorobanStorageKeyBuilder.account("INVALID")).toThrow(
      StorageKeyValidationError,
    );
    expect(() =>
      SorobanStorageKeyBuilder.contract(validContractId).symbol(""),
    ).toThrow(StorageKeyValidationError);
    expect(() =>
      SorobanStorageKeyBuilder.contract(validContractId).symbol("a".repeat(33)),
    ).toThrow(StorageKeyValidationError);
    expect(() =>
      SorobanStorageKeyBuilder.contract(validContractId).u32(-1),
    ).toThrow(StorageKeyValidationError);
    expect(() =>
      SorobanStorageKeyBuilder.contract(validContractId).i128("not-a-number"),
    ).toThrow(StorageKeyValidationError);
    expect(() =>
      SorobanStorageKeyBuilder.contract(validContractId).build(),
    ).toThrow(StorageKeyValidationError);
  });
});

// ─── #1114 Soroban Result Parsing with Type Conversion ────────────────────────

describe("Soroban resultParsing (#1114)", () => {
  const sampleContractId = StrKey.encodeContract(Buffer.alloc(32, 0x33));
  const sampleAccountId = Keypair.random().publicKey();

  it("parses primitive ScVal types from xdr.ScVal and base64 XDR", () => {
    expect(parseSorobanResult(xdr.ScVal.scvBool(true), "bool").value).toBe(true);
    expect(parseSorobanResult(xdr.ScVal.scvU32(42), "u32").value).toBe(42);
    expect(parseSorobanResult(xdr.ScVal.scvI32(-17), "i32").value).toBe(-17);
    expect(
      parseSorobanResult(xdr.ScVal.scvU64(xdr.Uint64.fromString("9007199254740993")), "u64").value,
    ).toBe(9007199254740993n);
    expect(
      parseSorobanResult(xdr.ScVal.scvI64(xdr.Int64.fromString("-123456789")), "i64").value,
    ).toBe(-123456789n);
    expect(parseSorobanResult(xdr.ScVal.scvString("hello"), "string").value).toBe("hello");
    expect(parseSorobanResult(xdr.ScVal.scvSymbol("transfer"), "symbol").value).toBe("transfer");
    expect(parseSorobanResult(xdr.ScVal.scvVoid(), "void").value).toBeUndefined();

    const bytesScVal = xdr.ScVal.scvBytes(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
    const parsedBytes = parseSorobanResult<Uint8Array>(bytesScVal.toXDR("base64"), "bytes");
    expect(Array.from(parsedBytes.value)).toEqual([0xde, 0xad, 0xbe, 0xef]);

    const contractAddrScVal = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeContract(StrKey.decodeContract(sampleContractId)),
    );
    expect(parseSorobanResult(contractAddrScVal, "address").value).toBe(sampleContractId);

    const accountAddrScVal = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeAccount(
        xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(sampleAccountId)),
      ),
    );
    expect(parseSorobanResult(accountAddrScVal, "address").value).toBe(sampleAccountId);
  });

  it("parses nested Vec, Map, and Struct schemas accurately", () => {
    const structScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("owner"),
        val: xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(
            xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(sampleAccountId)),
          ),
        ),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amounts"),
        val: xdr.ScVal.scvVec([
          xdr.ScVal.scvU64(xdr.Uint64.fromString("100")),
          xdr.ScVal.scvU64(xdr.Uint64.fromString("250")),
        ]),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("active"),
        val: xdr.ScVal.scvBool(true),
      }),
    ]);

    const parsed = parseSorobanResult<{
      owner: string;
      amounts: bigint[];
      active: boolean;
    }>(structScVal.toXDR("base64"), {
      kind: "struct",
      fields: {
        owner: "address",
        amounts: { kind: "vec", element: "u64" },
        active: "bool",
      },
    });

    expect(parsed.value.owner).toBe(sampleAccountId);
    expect(parsed.value.amounts).toEqual([100n, 250n]);
    expect(parsed.value.active).toBe(true);
    expect(parsed.scValType).toBe("map");
  });

  it("supports bigintAsString and mapsAsJsMap conversion options", () => {
    const mapScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("total"),
        val: xdr.ScVal.scvU64(xdr.Uint64.fromString("999")),
      }),
    ]);

    const asMap = scValToJs(mapScVal, {
      bigintAsString: true,
      mapsAsJsMap: true,
    }) as Map<unknown, unknown>;
    expect(asMap instanceof Map).toBe(true);
    expect(asMap.get("total")).toBe("999");
  });

  it("catches schema type mismatches and missing struct fields", () => {
    const wrongType = validateSorobanResult(xdr.ScVal.scvString("not-a-number"), "u32");
    expect(wrongType.valid).toBe(false);
    expect(wrongType.issues[0]?.expected).toBe("u32");
    expect(wrongType.issues[0]?.actual).toBe("string");

    expect(() =>
      parseSorobanResult(xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvString("bad")]), {
        kind: "vec",
        element: "u32",
      }),
    ).toThrow(SorobanResultParseError);

    const safeErr = safeParseSorobanResult("not-valid-xdr!!!", "u32");
    expect(safeErr.status).toBe("error");
  });
});
