import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  addSignatureToEnvelope,
  connectWallet,
  createLocalStorageAdapter,
  detectInstalledWallets,
  disconnectWallet,
  signTransaction,
  signTransactionOffline,
  emptyWalletState,
  collectMultiSignatures,
  diagnoseWalletConnection,
  prioritizeWallet,
  recommendWallets,
  removeSignatureFromEnvelope,
  createSigningChallenge,
  mergeSignatures,
} from "../wallet/index";
import {
  discoverWallet,
  listLinkedAccounts,
  linkWallet,
  clearLinkedAccounts,
  clearFederationAddressCache,
} from "../wallet/discovery";
import {
  InMemorySigningHistoryStore,
  getSigningHistory,
  exportSigningHistory,
  DEFAULT_SIGNING_HISTORY_MAX_ENTRIES,
  type SigningRecord,
} from "../wallet/signingHistory";
import {
  FreighterAdapter,
  XBullAdapter,
  LobstrAdapter,
  HanaAdapter,
  AlbedoAdapter,
  RabetAdapter,
  WalletConnectAdapter,
} from "../wallet/adapters";
import {
  buildStellarBip32Path,
  validateBip32Path,
  parseStellarBip32AccountIndex,
  openHardwareTransport,
  withHardwareTransport,
  connectHardwareWallet,
  disconnectHardwareWallet,
  deriveHardwareWalletKey,
  deriveHardwareWalletKeys,
  signTransactionWithHardwareWallet,
  createLedgerHardwareWalletAdapter,
  createTrezorHardwareWalletAdapter,
  HardwareWalletManager,
  type HardwareWalletTransportFactory,
} from "../wallet/hardwareWallet";
import {
  WALLET_CAPABILITY_IDS,
  getWalletCapabilities,
  discoverAdapterCapabilities,
  probeWalletCapability,
  probeWalletCapabilities,
  negotiateWalletAdapter,
  routeByCapability,
  getAdapterCapabilityMatrix,
} from "../wallet/capabilities";
import { WalletType } from "../wallet/types";
import { ok, err, SorokitErrorCode } from "../shared/response";
import { createSorokitClient } from "../client/createSorokitClient";
import type { SorokitCache } from "../shared/cache";
import type { WalletAdapter, SWKInstance } from "../wallet/types";
import type { DiscoveryData, LinkedAccount } from "../wallet/discovery";

function createUnsignedEnvelopeXdr(): string {
  const source = Keypair.random();
  const transaction = new TransactionBuilder(
    new Account(source.publicKey(), "1"),
    {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    },
  )
    .addOperation(Operation.manageData({ name: "issue-118", value: "ok" }))
    .setTimeout(30)
    .build();

  return transaction.toXDR();
}

function createDecoratedSignature(
  hint = Buffer.from([1, 2, 3, 4]),
  signature = Buffer.alloc(64, 7),
): xdr.DecoratedSignature {
  return new xdr.DecoratedSignature({ hint, signature });
}

function envelopeSignatures(envelopeXdr: string): xdr.DecoratedSignature[] {
  const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, "base64");

  switch (envelope.switch()) {
    case xdr.EnvelopeType.envelopeTypeTxV0():
      return envelope.v0().signatures();
    case xdr.EnvelopeType.envelopeTypeTx():
      return envelope.v1().signatures();
    case xdr.EnvelopeType.envelopeTypeTxFeeBump():
      return envelope.feeBump().signatures();
    default:
      throw new Error("Unsupported transaction envelope type.");
  }
}

function mockKit(overrides?: Partial<SWKInstance>): SWKInstance {
  return {
    getAddress: vi.fn().mockResolvedValue({
      address: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
    }),
    signTransaction: vi
      .fn()
      .mockResolvedValue({ signedTxXdr: "signed-xdr-string" }),
    ...overrides,
  };
}

describe("wallet adapters", () => {
  describe("FreighterAdapter", () => {
    it("walletType is FREIGHTER", () => {
      expect(new FreighterAdapter(mockKit()).walletType).toBe(
        WalletType.FREIGHTER,
      );
    });

    it("isAvailable() returns false in Node", () => {
      expect(new FreighterAdapter(mockKit()).isAvailable()).toBe(false);
    });

    it("connect() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new FreighterAdapter(mockKit()).connect();
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });

    it("disconnect() always returns status ok with undefined data (#291)", async () => {
      const result = await new FreighterAdapter(mockKit()).disconnect();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toBeUndefined();
      }
    });

    it("signTransaction() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new FreighterAdapter(mockKit()).signTransaction({
        transactionXdr: "xdr",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });
  });

  describe("XBullAdapter", () => {
    it("walletType is XBULL", () => {
      expect(new XBullAdapter(mockKit()).walletType).toBe(WalletType.XBULL);
    });

    it("connect() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new XBullAdapter(mockKit()).connect();
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });

    it("disconnect() always returns status ok with undefined data (#291)", async () => {
      const result = await new XBullAdapter(mockKit()).disconnect();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toBeUndefined();
      }
    });

    it("signTransaction() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new XBullAdapter(mockKit()).signTransaction({
        transactionXdr: "xdr",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });
  });

  describe("LobstrAdapter", () => {
    it("walletType is LOBSTR", () => {
      expect(new LobstrAdapter(mockKit()).walletType).toBe(WalletType.LOBSTR);
    });

    it("connect() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new LobstrAdapter(mockKit()).connect();
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });

    it("disconnect() always returns status ok with undefined data (#291)", async () => {
      const result = await new LobstrAdapter(mockKit()).disconnect();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toBeUndefined();
      }
    });

    it("signTransaction() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
      const result = await new LobstrAdapter(mockKit()).signTransaction({
        transactionXdr: "xdr",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });
  });

  describe("RabetAdapter", () => {
    it("walletType is RABET", () => {
      expect(new RabetAdapter(mockKit()).walletType).toBe(WalletType.RABET);
    });

    it("isAvailable() returns false in Node when un-mocked", () => {
      expect(new RabetAdapter().isAvailable()).toBe(false);
    });

    it("connect() returns status error with WALLET_BROWSER_ONLY in Node when un-mocked", async () => {
      const result = await new RabetAdapter().connect();
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
      }
    });

    it("connect() succeeds and returns public key when provider resolves", async () => {
      const mockProvider = {
        connect: vi.fn().mockResolvedValue({
          publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
        }),
        sign: vi.fn(),
      };
      const adapter = new RabetAdapter(mockProvider);

      const result = await adapter.connect();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toBe(
          "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
        );
      }
    });

    it("connect() maps user rejection to WALLET_SIGN_REJECTED", async () => {
      const mockProvider = {
        connect: vi
          .fn()
          .mockRejectedValue(new Error("User rejected the request")),
        sign: vi.fn(),
      };
      const adapter = new RabetAdapter(mockProvider);

      const result = await adapter.connect();
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
      }
    });

    it("disconnect() returns status ok with undefined data", async () => {
      const mockProvider = {
        connect: vi.fn(),
        disconnect: vi.fn().mockResolvedValue(undefined),
        sign: vi.fn(),
      };
      const adapter = new RabetAdapter(mockProvider);
      const result = await adapter.disconnect();
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toBeUndefined();
      }
    });

    it("signTransaction() returns signed XDR on success for testnet and mainnet", async () => {
      const mockProvider = {
        connect: vi.fn(),
        sign: vi.fn().mockResolvedValue({ xdr: "signed-xdr-rabet" }),
      };
      const adapter = new RabetAdapter(mockProvider);

      const resultTestnet = await adapter.signTransaction({
        transactionXdr: "xdr-input",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(resultTestnet.status).toBe("ok");
      if (resultTestnet.status === "ok") {
        expect(resultTestnet.data).toBe("signed-xdr-rabet");
      }

      const resultMainnet = await adapter.signTransaction({
        transactionXdr: "xdr-input",
        networkPassphrase: "Public Global Stellar Network ; September 2015",
      });
      expect(resultMainnet.status).toBe("ok");
      if (resultMainnet.status === "ok") {
        expect(resultMainnet.data).toBe("signed-xdr-rabet");
      }
    });

    it("signTransaction() maps user rejection to WALLET_SIGN_REJECTED", async () => {
      const mockProvider = {
        connect: vi.fn(),
        sign: vi
          .fn()
          .mockRejectedValue(new Error("User cancelled transaction")),
      };
      const adapter = new RabetAdapter(mockProvider);

      const result = await adapter.signTransaction({
        transactionXdr: "xdr-input",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
      }
    });
  });
});

describe("wallet module functions", () => {
  it("emptyWalletState() returns status ok with disconnected state", () => {
    const result = emptyWalletState();
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.connected).toBe(false);
      expect(result.data.publicKey).toBeNull();
      expect(result.data.walletType).toBeNull();
    }
  });

  it("emptyWalletState() returns a fresh object reference on every call", () => {
    const result1 = emptyWalletState();
    const result2 = emptyWalletState();
    expect(result1.status).toBe("ok");
    expect(result2.status).toBe("ok");
    if (result1.status === "ok" && result2.status === "ok") {
      expect(result1).not.toBe(result2);
      expect(result1.data).not.toBe(result2.data);
    }
  });

  it("connectWallet() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
    const result = await connectWallet(new FreighterAdapter(mockKit()));
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
    }
  });

  it("disconnectWallet() returns status ok with clean state", async () => {
    const adapter = new FreighterAdapter(mockKit());
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);
    const result = await disconnectWallet(adapter);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.connected).toBe(false);
      expect(result.data.publicKey).toBeNull();
      expect(result.data.walletType).toBeNull();
    }
  });

  describe("browser environment success paths (#296)", () => {
    // FreighterAdapter.isAvailable() delegates to isBrowser(). Spying on the
    // method is equivalent to mocking isBrowser for the scope of these tests
    // without perturbing the global module state for other tests.

    it("connectWallet() returns ok WalletState with full shape when adapter is available", async () => {
      const adapter = new FreighterAdapter(mockKit());
      vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

      const result = await connectWallet(adapter);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toEqual({
          connected: true,
          publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
          walletType: WalletType.FREIGHTER,
        });
      }
    });

    it("disconnectWallet() returns ok({ connected: false, publicKey: null, walletType: null }) in browser env", async () => {
      const adapter = new FreighterAdapter(mockKit());
      vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

      const result = await disconnectWallet(adapter);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toEqual({
          connected: false,
          publicKey: null,
          walletType: null,
        });
      }
    });
  });

  describe("connectWallet empty public key validation (#267)", () => {
    it("returns WALLET_CONNECT_FAILED when adapter resolves with ok('')", async () => {
      const adapter = new FreighterAdapter(mockKit());
      vi.spyOn(adapter, "isAvailable").mockReturnValue(true);
      vi.spyOn(adapter, "connect").mockResolvedValue(ok(""));

      const result = await connectWallet(adapter);

      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_CONNECT_FAILED);
        expect(result.error.message).toBe(
          "Wallet returned an empty public key.",
        );
      }
    });

    it("returns ok WalletState when adapter resolves with a valid key", async () => {
      const adapter = new FreighterAdapter(mockKit());
      vi.spyOn(adapter, "isAvailable").mockReturnValue(true);
      vi.spyOn(adapter, "connect").mockResolvedValue(
        ok("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA"),
      );

      const result = await connectWallet(adapter);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data).toEqual({
          connected: true,
          publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
          walletType: WalletType.FREIGHTER,
        });
      }
    });
  });

  it("signTransaction() returns status error with WALLET_BROWSER_ONLY in Node", async () => {
    const result = await signTransaction(new FreighterAdapter(mockKit()), {
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
    }
  });

  it("signTransaction() returns WALLET_SIGN_REJECTED when adapter throws a rejection error", async () => {
    const rejectingAdapter: WalletAdapter = {
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: vi.fn(),
      disconnect: vi.fn(),
      signTransaction: vi
        .fn()
        .mockRejectedValue(new Error("User rejected the request")),
    };
    const result = await signTransaction(rejectingAdapter, {
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
    }
  });

  it("signTransaction() returns WALLET_SIGN_FAILED when adapter throws a non-rejection error", async () => {
    const failingAdapter: WalletAdapter = {
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: vi.fn(),
      disconnect: vi.fn(),
      signTransaction: vi.fn().mockRejectedValue(new Error("Network timeout")),
    };
    const result = await signTransaction(failingAdapter, {
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    }
  });
});

describe("collectMultiSignatures (#22)", () => {
  it("returns WALLET_SIGN_FAILED when signers list is empty", async () => {
    const result = await collectMultiSignatures("xdr-0", [], vi.fn());
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    }
  });

  it("calls signFn once for a single signer and returns the signed XDR", async () => {
    const signFn = vi.fn().mockResolvedValue(ok("xdr-signed-alice"));
    const result = await collectMultiSignatures("xdr-0", ["alice"], signFn);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toBe("xdr-signed-alice");
    }
    expect(signFn).toHaveBeenCalledOnce();
    expect(signFn).toHaveBeenCalledWith("xdr-0", "alice");
  });

  it("chains signatures for multiple signers sequentially", async () => {
    const signFn = vi
      .fn()
      .mockResolvedValueOnce(ok("xdr-after-alice"))
      .mockResolvedValueOnce(ok("xdr-after-bob"));

    const result = await collectMultiSignatures(
      "xdr-0",
      ["alice", "bob"],
      signFn,
    );
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toBe("xdr-after-bob");
    }
    expect(signFn).toHaveBeenNthCalledWith(1, "xdr-0", "alice");
    expect(signFn).toHaveBeenNthCalledWith(2, "xdr-after-alice", "bob");
  });

  it("stops and returns the error if an intermediate signer fails", async () => {
    const signFn = vi
      .fn()
      .mockResolvedValueOnce(ok("xdr-after-alice"))
      .mockResolvedValueOnce(
        err(SorokitErrorCode.WALLET_SIGN_REJECTED, "Bob rejected"),
      );

    const result = await collectMultiSignatures(
      "xdr-0",
      ["alice", "bob", "carol"],
      signFn,
    );
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
    }
    expect(signFn).toHaveBeenCalledTimes(2);
  });

  it("stops immediately if the first signer fails", async () => {
    const signFn = vi
      .fn()
      .mockResolvedValue(
        err(SorokitErrorCode.WALLET_NOT_CONNECTED, "not connected"),
      );

    const result = await collectMultiSignatures(
      "xdr-0",
      ["alice", "bob"],
      signFn,
    );
    expect(result.status).toBe("error");
    expect(signFn).toHaveBeenCalledOnce();
  });
});

describe("envelope signature management (#118)", () => {
  it("adds a decorated signature to an envelope without mutating the original XDR", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const signature = createDecoratedSignature();

    const updatedXdr = addSignatureToEnvelope(envelopeXdr, signature);

    expect(updatedXdr).not.toBe(envelopeXdr);
    expect(envelopeSignatures(envelopeXdr)).toHaveLength(0);
    expect(envelopeSignatures(updatedXdr)).toHaveLength(1);
    expect(envelopeSignatures(updatedXdr)[0].hint()).toEqual(signature.hint());
  });

  it("adds a base64 decorated signature XDR to an envelope", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const signature = createDecoratedSignature(Buffer.from([4, 3, 2, 1]));
    const signatureXdr = signature.toXDR("base64");

    const updatedXdr = addSignatureToEnvelope(envelopeXdr, signatureXdr);

    expect(envelopeSignatures(updatedXdr)).toHaveLength(1);
    expect(envelopeSignatures(updatedXdr)[0].hint()).toEqual(signature.hint());
  });

  it("removes signatures that match a raw hint without mutating the original XDR", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const firstSignature = createDecoratedSignature(Buffer.from([1, 1, 1, 1]));
    const secondSignature = createDecoratedSignature(Buffer.from([2, 2, 2, 2]));
    const signedXdr = addSignatureToEnvelope(
      addSignatureToEnvelope(envelopeXdr, firstSignature),
      secondSignature,
    );

    const updatedXdr = removeSignatureFromEnvelope(
      signedXdr,
      firstSignature.hint(),
    );

    expect(envelopeSignatures(signedXdr)).toHaveLength(2);
    expect(envelopeSignatures(updatedXdr)).toHaveLength(1);
    expect(envelopeSignatures(updatedXdr)[0].hint()).toEqual(
      secondSignature.hint(),
    );
  });

  it("removes signatures by 8-character hex hint", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const signature = createDecoratedSignature(Buffer.from([10, 11, 12, 13]));
    const signedXdr = addSignatureToEnvelope(envelopeXdr, signature);

    const updatedXdr = removeSignatureFromEnvelope(signedXdr, "0a0b0c0d");

    expect(envelopeSignatures(updatedXdr)).toHaveLength(0);
  });

  it("rejects invalid envelope XDR before adding or removing signatures", () => {
    const signature = createDecoratedSignature();

    expect(() => addSignatureToEnvelope("not-xdr", signature)).toThrow(
      "Invalid transaction envelope XDR",
    );
    expect(() =>
      removeSignatureFromEnvelope("not-xdr", signature.hint()),
    ).toThrow("Invalid transaction envelope XDR");
  });

  it("rejects invalid signatures and invalid hints", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();

    expect(() =>
      addSignatureToEnvelope(envelopeXdr, "not-signature-xdr"),
    ).toThrow("Invalid decorated signature XDR");
    expect(() =>
      removeSignatureFromEnvelope(envelopeXdr, Buffer.alloc(3)),
    ).toThrow("Signature hint must be exactly 4 bytes");
  });
});

function fakeAdapter(overrides?: Partial<WalletAdapter>): WalletAdapter {
  return {
    walletType: WalletType.FREIGHTER,
    isAvailable: () => true,
    connect: async () =>
      ok("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA"),
    disconnect: async () => ok(undefined),
    signTransaction: async () => ok("signed"),
    ...overrides,
  };
}

describe("diagnoseWalletConnection (#34)", () => {
  function find(
    report: { checks: { name: string; status: string }[] },
    name: string,
  ) {
    return report.checks.find((c) => c.name === name);
  }

  it("reports healthy when the wallet is available and connects", async () => {
    const result = await diagnoseWalletConnection(fakeAdapter());
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.healthy).toBe(true);
    expect(find(result.data, "wallet_installed")?.status).toBe("pass");
    expect(find(result.data, "extension_responsive")?.status).toBe("pass");
  });

  it("flags an unavailable wallet and skips the connection probe", async () => {
    const result = await diagnoseWalletConnection(
      fakeAdapter({ isAvailable: () => false }),
    );
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.data.healthy).toBe(false);
    expect(find(result.data, "wallet_installed")?.status).toBe("fail");
    expect(find(result.data, "extension_responsive")?.status).toBe("skipped");
    expect(result.data.recommendations.length).toBeGreaterThan(0);
  });

  it("reports a failing connection probe with a rejection recommendation", async () => {
    const result = await diagnoseWalletConnection(
      fakeAdapter({
        connect: async () =>
          err(SorokitErrorCode.WALLET_CONNECT_FAILED, "user rejected"),
      }),
    );
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.data.healthy).toBe(false);
    expect(find(result.data, "extension_responsive")?.status).toBe("fail");
    expect(result.data.recommendations.some((r) => r.includes("approve"))).toBe(
      true,
    );
  });

  it("passes the network check when the endpoint is reachable", async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
    })) as unknown as typeof fetch;
    const result = await diagnoseWalletConnection(fakeAdapter(), {
      networkUrl: "https://horizon.test",
      fetchFn,
    });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(find(result.data, "network_connectivity")?.status).toBe("pass");
    expect(fetchFn).toHaveBeenCalledWith("https://horizon.test", {
      method: "GET",
    });
  });

  it("fails the network check when fetch throws", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await diagnoseWalletConnection(fakeAdapter(), {
      networkUrl: "https://horizon.test",
      fetchFn,
    });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.data.healthy).toBe(false);
    expect(find(result.data, "network_connectivity")?.status).toBe("fail");
  });

  it("warns when the network endpoint returns a non-ok status", async () => {
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 503,
    })) as unknown as typeof fetch;
    const result = await diagnoseWalletConnection(fakeAdapter(), {
      networkUrl: "https://horizon.test",
      fetchFn,
    });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(find(result.data, "network_connectivity")?.status).toBe("warn");
  });

  it("skips the network check when no URL is provided", async () => {
    const result = await diagnoseWalletConnection(fakeAdapter());
    if (result.status !== "ok") throw new Error("expected ok");
    expect(find(result.data, "network_connectivity")?.status).toBe("skipped");
  });

  it("skips the connection probe when probeConnection is false", async () => {
    const connect = vi.fn().mockResolvedValue(ok("G..."));
    const result = await diagnoseWalletConnection(fakeAdapter({ connect }), {
      probeConnection: false,
    });
    if (result.status !== "ok") throw new Error("expected ok");
    expect(find(result.data, "extension_responsive")?.status).toBe("skipped");
    expect(connect).not.toHaveBeenCalled();
  });
});

class SimpleCache implements SorokitCache {
  private store = new Map<string, unknown>();

  get(key: string): unknown {
    return this.store.get(key);
  }

  set(key: string, value: unknown, ttlMs?: number): void {
    this.store.set(key, value);
  }

  invalidate(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

describe("signing history export with filters (#387)", () => {
  const sampleRecords: SigningRecord[] = [
    {
      txHash: "tx1",
      signer: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      timestamp: "2026-01-15T10:00:00Z",
      status: "success",
    },
    {
      txHash: "tx2",
      signer: "GBB7ZYSKSOTSOBBYRXVMQKPZDAXKL6DGRIVLCHYJRHYAQFA32WZIRB6",
      timestamp: "2026-02-01T12:00:00Z",
      status: "failure",
      error: "insufficient balance",
    },
    {
      txHash: "tx3",
      signer: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      timestamp: "2026-03-01T14:30:00Z",
      status: "success",
    },
  ];

  it("exports all records to JSON format without filters", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(3);
      expect(parsed[0].txHash).toBe("tx1");
    }
  });

  it("exports all records to CSV format without filters", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "csv");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const lines = result.data.split("\n");
      expect(lines[0]).toBe("txHash,signer,timestamp,status,error");
      expect(lines.length).toBe(4); // header + 3 records
    }
  });

  it("filters by signer", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json", {
      signer: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(2);
      expect(
        parsed.every(
          (r: SigningRecord) =>
            r.signer ===
            "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
        ),
      ).toBe(true);
    }
  });

  it("filters by status", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json", { status: "failure" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].status).toBe("failure");
    }
  });

  it("filters by date range (from and to)", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json", {
      from: "2026-01-20T00:00:00Z",
      to: "2026-02-20T00:00:00Z",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].txHash).toBe("tx2");
    }
  });

  it("combines multiple filters (signer and status)", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json", {
      signer: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      status: "success",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(2);
      expect(
        parsed.every(
          (r: SigningRecord) =>
            r.signer ===
              "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA" &&
            r.status === "success",
        ),
      ).toBe(true);
    }
  });

  it("handles empty export results correctly", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json", {
      signer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      expect(parsed).toHaveLength(0);
    }
  });

  it("handles empty export results in CSV format", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "csv", {
      signer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const lines = result.data.split("\n");
      expect(lines[0]).toBe("txHash,signer,timestamp,status,error");
      expect(lines.length).toBe(1); // header only
    }
  });

  it("excludes private signing material from exports", () => {
    const store = new InMemorySigningHistoryStore();
    sampleRecords.forEach((r) => store.record(r));

    const result = exportSigningHistory(store, "json");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      const parsed = JSON.parse(result.data);
      // Ensure only audit-friendly fields are present
      expect(parsed[0]).toHaveProperty("txHash");
      expect(parsed[0]).toHaveProperty("signer");
      expect(parsed[0]).toHaveProperty("timestamp");
      expect(parsed[0]).toHaveProperty("status");
      // No private keys or signature bytes
      expect(parsed[0]).not.toHaveProperty("signature");
      expect(parsed[0]).not.toHaveProperty("privateKey");
    }
  });

  describe("InMemorySigningHistoryStore size limit and overflow (#743)", () => {
    it("defaults to a maximum of 1000 entries and reports maxEntries", () => {
      const store = new InMemorySigningHistoryStore();
      expect(store.getMaxEntries()).toBe(1000);
      expect(DEFAULT_SIGNING_HISTORY_MAX_ENTRIES).toBe(1000);
      expect(store.size).toBe(0);
    });

    it("supports custom maxEntries via number or options object", () => {
      const storeByNum = new InMemorySigningHistoryStore(50);
      expect(storeByNum.getMaxEntries()).toBe(50);

      const storeByObj = new InMemorySigningHistoryStore({ maxEntries: 250 });
      expect(storeByObj.getMaxEntries()).toBe(250);

      // Falls back to default if invalid/negative value is passed
      const storeInvalid = new InMemorySigningHistoryStore({ maxEntries: -10 });
      expect(storeInvalid.getMaxEntries()).toBe(DEFAULT_SIGNING_HISTORY_MAX_ENTRIES);

      const storeZero = new InMemorySigningHistoryStore(0);
      expect(storeZero.getMaxEntries()).toBe(DEFAULT_SIGNING_HISTORY_MAX_ENTRIES);
    });

    it("evicts the oldest entries in FIFO order when capacity is exceeded", () => {
      const store = new InMemorySigningHistoryStore(3);

      store.record({ txHash: "tx1", signer: "G1", timestamp: "2026-01-01T00:00:00Z", status: "success" });
      store.record({ txHash: "tx2", signer: "G1", timestamp: "2026-01-02T00:00:00Z", status: "success" });
      store.record({ txHash: "tx3", signer: "G1", timestamp: "2026-01-03T00:00:00Z", status: "failure" });

      expect(store.size).toBe(3);
      expect(store.query().map((r) => r.txHash)).toEqual(["tx1", "tx2", "tx3"]);

      // Adding 4th record evicts oldest ("tx1")
      store.record({ txHash: "tx4", signer: "G1", timestamp: "2026-01-04T00:00:00Z", status: "success" });
      expect(store.size).toBe(3);
      expect(store.query().map((r) => r.txHash)).toEqual(["tx2", "tx3", "tx4"]);

      // Adding 5th record evicts oldest ("tx2")
      store.record({ txHash: "tx5", signer: "G1", timestamp: "2026-01-05T00:00:00Z", status: "success" });
      expect(store.size).toBe(3);
      expect(store.query().map((r) => r.txHash)).toEqual(["tx3", "tx4", "tx5"]);
    });

    it("query() returns at most the capped count of records", () => {
      const store = new InMemorySigningHistoryStore(5);

      for (let i = 1; i <= 20; i++) {
        store.record({
          txHash: `tx${i}`,
          signer: i % 2 === 0 ? "G_EVEN" : "G_ODD",
          timestamp: `2026-01-${String(i).padStart(2, "0")}T00:00:00Z`,
          status: "success",
        });
      }

      // Query without filters returns at most maxEntries
      const all = store.query();
      expect(all).toHaveLength(5);
      expect(all.map((r) => r.txHash)).toEqual(["tx16", "tx17", "tx18", "tx19", "tx20"]);

      // Filtered queries also respect capped records
      const evens = store.query({ signer: "G_EVEN" });
      expect(evens.map((r) => r.txHash)).toEqual(["tx16", "tx18", "tx20"]);
      expect(evens.length).toBeLessThanOrEqual(5);
    });

    it("clear() resets entries and size back to 0", () => {
      const store = new InMemorySigningHistoryStore(3);
      store.record({ txHash: "tx1", signer: "G1", timestamp: "2026-01-01T00:00:00Z", status: "success" });
      store.record({ txHash: "tx2", signer: "G1", timestamp: "2026-01-02T00:00:00Z", status: "success" });

      expect(store.size).toBe(2);
      store.clear();
      expect(store.size).toBe(0);
      expect(store.query()).toHaveLength(0);
    });
  });
});

describe("wallet connection persistence and recovery", () => {
  it("connectWallet() persists state to cache after success", async () => {
    const cache = new SimpleCache();
    const adapter = fakeAdapter({
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: async () =>
        ok("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA"),
    });

    const result = await connectWallet(adapter, cache);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.connected).toBe(true);
      expect(result.data.publicKey).toBe(
        "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      );
      expect(result.data.walletType).toBe(WalletType.FREIGHTER);
    }

    const cachedState = cache.get("wallet:state") as any;
    expect(cachedState).toBeDefined();
    expect(cachedState.connected).toBe(true);
    expect(cachedState.publicKey).toBe(
      "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
    );
    expect(cachedState.walletType).toBe(WalletType.FREIGHTER);
  });

  it("client creation checks cache and recovers connection state when valid", async () => {
    const cache = new SimpleCache();
    const initialWalletState = {
      connected: true,
      publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      walletType: WalletType.FREIGHTER,
    };
    cache.set("wallet:state", initialWalletState);

    const clientResult = createSorokitClient({ network: "testnet", cache });
    expect(clientResult.status).toBe("ok");
    if (clientResult.status !== "ok") return;
    const client = clientResult.data;

    const connectSpy = vi.fn().mockResolvedValue(ok("G..."));
    const adapter = fakeAdapter({
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: connectSpy,
    });

    const connResult = await client.wallet.connect(adapter);
    expect(connResult.status).toBe("ok");
    if (connResult.status === "ok") {
      expect(connResult.data.connected).toBe(true);
      expect(connResult.data.publicKey).toBe(
        "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      );
      expect(connResult.data.walletType).toBe(WalletType.FREIGHTER);
    }

    expect(connectSpy).not.toHaveBeenCalled();
  });

  it("client validation fails when adapter is not available, returns disconnected state gracefully and clears cache", async () => {
    const cache = new SimpleCache();
    const initialWalletState = {
      connected: true,
      publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      walletType: WalletType.FREIGHTER,
    };
    cache.set("wallet:state", initialWalletState);

    const clientResult = createSorokitClient({ network: "testnet", cache });
    expect(clientResult.status).toBe("ok");
    if (clientResult.status !== "ok") return;
    const client = clientResult.data;

    const adapter = fakeAdapter({
      walletType: WalletType.FREIGHTER,
      isAvailable: () => false,
    });

    const connResult = await client.wallet.connect(adapter);
    expect(connResult.status).toBe("ok");
    if (connResult.status === "ok") {
      expect(connResult.data.connected).toBe(false);
      expect(connResult.data.publicKey).toBeNull();
      expect(connResult.data.walletType).toBeNull();
    }

    expect(cache.get("wallet:state")).toBeUndefined();
  });

  it("behaves as before when no cache is provided (backward compatibility)", async () => {
    const clientResult = createSorokitClient({ network: "testnet" });
    expect(clientResult.status).toBe("ok");
    if (clientResult.status !== "ok") return;
    const client = clientResult.data;

    const adapter = fakeAdapter({
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: async () =>
        ok("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA"),
    });

    const connResult = await client.wallet.connect(adapter);
    expect(connResult.status).toBe("ok");
    if (connResult.status === "ok") {
      expect(connResult.data.connected).toBe(true);
      expect(connResult.data.publicKey).toBe(
        "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      );
      expect(connResult.data.walletType).toBe(WalletType.FREIGHTER);
    }
  });

  it("disconnectWallet() invalidates state in cache", async () => {
    const cache = new SimpleCache();
    const initialWalletState = {
      connected: true,
      publicKey: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA",
      walletType: WalletType.FREIGHTER,
    };
    cache.set("wallet:state", initialWalletState);

    const adapter = fakeAdapter({
      walletType: WalletType.FREIGHTER,
      disconnect: async () => ok(undefined),
    });

    const result = await disconnectWallet(adapter, cache);
    expect(result.status).toBe("ok");
    expect(cache.get("wallet:state")).toBeUndefined();
  });
});

describe("detectInstalledWallets (#44)", () => {
  it("returns available:true for adapters where isAvailable() is true", () => {
    const adapter = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.FREIGHTER,
    });
    const results = detectInstalledWallets([adapter]);
    expect(results).toHaveLength(1);
    expect(results[0].available).toBe(true);
    expect(results[0].walletType).toBe(WalletType.FREIGHTER);
  });

  it("returns available:false for adapters where isAvailable() is false", () => {
    const adapter = fakeAdapter({
      isAvailable: () => false,
      walletType: WalletType.XBULL,
    });
    const results = detectInstalledWallets([adapter]);
    expect(results[0].available).toBe(false);
  });

  it("returns features for known wallet types", () => {
    const adapter = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.XBULL,
    });
    const results = detectInstalledWallets([adapter]);
    expect(results[0].features).toContain("multisig");
    expect(results[0].features).toContain("hardware");
  });

  it("handles empty adapter list", () => {
    expect(detectInstalledWallets([])).toEqual([]);
  });

  it("handles multiple adapters mixed availability", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
      fakeAdapter({ isAvailable: () => false, walletType: WalletType.LOBSTR }),
    ];
    const results = detectInstalledWallets(adapters);
    expect(results).toHaveLength(2);
    expect(
      results.find((r) => r.walletType === WalletType.FREIGHTER)?.available,
    ).toBe(true);
    expect(
      results.find((r) => r.walletType === WalletType.LOBSTR)?.available,
    ).toBe(false);
  });
});

describe("recommendWallets (#44)", () => {
  it("returns only available wallets when no criteria provided", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
      fakeAdapter({ isAvailable: () => false, walletType: WalletType.LOBSTR }),
    ];
    const results = recommendWallets(adapters);
    expect(results).toHaveLength(1);
    expect(results[0].walletType).toBe(WalletType.FREIGHTER);
  });

  it("filters by required features", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
      fakeAdapter({ isAvailable: () => true, walletType: WalletType.XBULL }),
    ];
    const results = recommendWallets(adapters, { features: ["hardware"] });
    expect(results).toHaveLength(1);
    expect(results[0].walletType).toBe(WalletType.XBULL);
  });

  it("returns empty when no available wallets match criteria", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
    ];
    const results = recommendWallets(adapters, { features: ["hardware"] });
    expect(results).toHaveLength(0);
  });

  it("returns all available wallets when criteria.features is empty", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
      fakeAdapter({ isAvailable: () => true, walletType: WalletType.XBULL }),
    ];
    const results = recommendWallets(adapters, { features: [] });
    expect(results).toHaveLength(2);
  });
});

describe("prioritizeWallet (#95)", () => {
  it("returns single wallet unchanged", () => {
    const adapter = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.FREIGHTER,
    });
    const result = prioritizeWallet([adapter]);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(adapter);
  });

  it("returns empty list when no adapters supplied", () => {
    expect(prioritizeWallet([])).toEqual([]);
  });

  it("places preferred wallet first when available", () => {
    const freighter = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.FREIGHTER,
    });
    const xbull = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.XBULL,
    });
    const result = prioritizeWallet([freighter, xbull], WalletType.XBULL);
    expect(result[0].walletType).toBe(WalletType.XBULL);
    expect(result[1].walletType).toBe(WalletType.FREIGHTER);
  });

  it("places available wallets before unavailable ones", () => {
    const unavailable = fakeAdapter({
      isAvailable: () => false,
      walletType: WalletType.FREIGHTER,
    });
    const available = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.XBULL,
    });
    const result = prioritizeWallet([unavailable, available]);
    expect(result[0].walletType).toBe(WalletType.XBULL);
    expect(result[1].walletType).toBe(WalletType.FREIGHTER);
  });

  it("demotes preferred wallet when it is not installed", () => {
    const freighterUnavailable = fakeAdapter({
      isAvailable: () => false,
      walletType: WalletType.FREIGHTER,
    });
    const xbullAvailable = fakeAdapter({
      isAvailable: () => true,
      walletType: WalletType.XBULL,
    });
    const result = prioritizeWallet(
      [freighterUnavailable, xbullAvailable],
      WalletType.FREIGHTER,
    );
    expect(result[0].walletType).toBe(WalletType.XBULL);
    expect(result[1].walletType).toBe(WalletType.FREIGHTER);
  });

  it("handles list where no wallets are available", () => {
    const adapters = [
      fakeAdapter({
        isAvailable: () => false,
        walletType: WalletType.FREIGHTER,
      }),
      fakeAdapter({ isAvailable: () => false, walletType: WalletType.XBULL }),
    ];
    const result = prioritizeWallet(adapters, WalletType.FREIGHTER);
    expect(result).toHaveLength(2);
    expect(result.every((a) => !a.isAvailable())).toBe(true);
  });
});

import { listConnectedAccounts, switchAccount } from "../wallet/index";
import type {
  ConnectedAccountsResult,
  AccountSwitchResult,
} from "../wallet/types";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const ACCOUNT_A = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWNA";
const ACCOUNT_B = "GBVV2ASSEN5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWWWWA";
const ACCOUNT_C = "GCCCCCSSEN5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWWWC";

// ─── listConnectedAccounts ────────────────────────────────────────────────────

describe("listConnectedAccounts", () => {
  it("returns WALLET_BROWSER_ONLY when adapter is unavailable", async () => {
    const adapter = fakeAdapter({ isAvailable: () => false });
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
    }
  });

  it("falls back to single active account when getAccounts is not present", async () => {
    const adapter = fakeAdapter({
      isAvailable: () => true,
      connect: async () => ok(ACCOUNT_A),
    });
    // No getAccounts method on this adapter.
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.activeAccount).toBe(ACCOUNT_A);
      expect(result.data.accounts).toEqual([ACCOUNT_A]);
    }
  });

  it("returns all accounts from getAccounts plus the active account", async () => {
    const adapter: WalletAdapter = {
      ...fakeAdapter({
        isAvailable: () => true,
        connect: async () => ok(ACCOUNT_A),
      }),
      getAccounts: vi
        .fn()
        .mockResolvedValue(ok([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C])),
    };
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.activeAccount).toBe(ACCOUNT_A);
      expect(result.data.accounts).toEqual([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);
    }
  });

  it("deduplicates accounts when the active account is also returned by getAccounts", async () => {
    const adapter: WalletAdapter = {
      ...fakeAdapter({
        isAvailable: () => true,
        connect: async () => ok(ACCOUNT_A),
      }),
      // getAccounts returns ACCOUNT_A again alongside ACCOUNT_B
      getAccounts: vi.fn().mockResolvedValue(ok([ACCOUNT_A, ACCOUNT_B])),
    };
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      // ACCOUNT_A must not appear twice
      expect(result.data.accounts.filter((k) => k === ACCOUNT_A)).toHaveLength(
        1,
      );
      expect(result.data.accounts).toContain(ACCOUNT_B);
    }
  });

  it("propagates error when connect() fails", async () => {
    const adapter = fakeAdapter({
      isAvailable: () => true,
      connect: async () =>
        err(SorokitErrorCode.WALLET_CONNECT_FAILED, "wallet locked"),
    });
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_CONNECT_FAILED);
    }
  });

  it("propagates error when getAccounts() fails", async () => {
    const adapter: WalletAdapter = {
      ...fakeAdapter({
        isAvailable: () => true,
        connect: async () => ok(ACCOUNT_A),
      }),
      getAccounts: vi
        .fn()
        .mockResolvedValue(
          err(SorokitErrorCode.WALLET_CONNECT_FAILED, "accounts unavailable"),
        ),
    };
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_CONNECT_FAILED);
    }
  });

  it("returns a single-item accounts list when wallet only exposes the active account", async () => {
    // getAccounts returns only the active account
    const adapter: WalletAdapter = {
      ...fakeAdapter({
        isAvailable: () => true,
        connect: async () => ok(ACCOUNT_B),
      }),
      getAccounts: vi.fn().mockResolvedValue(ok([ACCOUNT_B])),
    };
    const result = await listConnectedAccounts(adapter);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.accounts).toHaveLength(1);
      expect(result.data.accounts[0]).toBe(ACCOUNT_B);
      expect(result.data.activeAccount).toBe(ACCOUNT_B);
    }
  });
});

// ─── switchAccount ────────────────────────────────────────────────────────────

describe("switchAccount", () => {
  it("returns WALLET_BROWSER_ONLY when adapter is unavailable", async () => {
    const adapter = fakeAdapter({ isAvailable: () => false });
    const result = await switchAccount(adapter, ACCOUNT_B);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_BROWSER_ONLY);
    }
  });

  it("returns WALLET_NOT_FOUND when adapter does not implement setActiveAccount", async () => {
    // fakeAdapter has no setActiveAccount
    const adapter = fakeAdapter({ isAvailable: () => true });
    const result = await switchAccount(adapter, ACCOUNT_B);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      expect(result.error.message).toContain("programmatic account switching");
    }
  });

  it("returns WALLET_CONNECT_FAILED when accountKey is empty", async () => {
    const adapter: WalletAdapter = {
      ...fakeAdapter({ isAvailable: () => true }),
      setActiveAccount: vi.fn().mockResolvedValue(ok(ACCOUNT_B)),
    };
    const result = await switchAccount(adapter, "   ");
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_CONNECT_FAILED);
    }
  });

  it("calls setActiveAccount with the provided key and returns a connected WalletState", async () => {
    const setActiveAccount = vi.fn().mockResolvedValue(ok(ACCOUNT_B));
    const adapter: WalletAdapter = {
      ...fakeAdapter({
        isAvailable: () => true,
        walletType: WalletType.FREIGHTER,
      }),
      setActiveAccount,
    };

    const result = await switchAccount(adapter, ACCOUNT_B);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.publicKey).toBe(ACCOUNT_B);
      expect(result.data.walletState.connected).toBe(true);
      expect(result.data.walletState.publicKey).toBe(ACCOUNT_B);
      expect(result.data.walletState.walletType).toBe(WalletType.FREIGHTER);
    }
    expect(setActiveAccount).toHaveBeenCalledOnce();
    expect(setActiveAccount).toHaveBeenCalledWith(ACCOUNT_B);
  });

  it("propagates error when setActiveAccount fails", async () => {
    const adapter: WalletAdapter = {
      ...fakeAdapter({ isAvailable: () => true }),
      setActiveAccount: vi
        .fn()
        .mockResolvedValue(
          err(SorokitErrorCode.WALLET_SIGN_REJECTED, "user cancelled"),
        ),
    };
    const result = await switchAccount(adapter, ACCOUNT_B);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
    }
  });

  it("can switch between multiple accounts in sequence", async () => {
    let activeKey = ACCOUNT_A;
    const setActiveAccount = vi.fn().mockImplementation(async (key: string) => {
      activeKey = key;
      return ok(key);
    });
    const adapter: WalletAdapter = {
      ...fakeAdapter({ isAvailable: () => true, walletType: WalletType.XBULL }),
      setActiveAccount,
    };

    const switchToB = await switchAccount(adapter, ACCOUNT_B);
    expect(switchToB.status).toBe("ok");
    if (switchToB.status === "ok")
      expect(switchToB.data.publicKey).toBe(ACCOUNT_B);

    const switchToC = await switchAccount(adapter, ACCOUNT_C);
    expect(switchToC.status).toBe("ok");
    if (switchToC.status === "ok")
      expect(switchToC.data.publicKey).toBe(ACCOUNT_C);

    expect(setActiveAccount).toHaveBeenCalledTimes(2);
    expect(activeKey).toBe(ACCOUNT_C);
  });
});

describe("signTransactionOffline (#145)", () => {
  it("signs an unsigned transaction XDR with a secret key", () => {
    const source = Keypair.random();
    const unsigned = new TransactionBuilder(
      new Account(source.publicKey(), "1"),
      {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      },
    )
      .addOperation(Operation.manageData({ name: "offline-sign", value: "ok" }))
      .setTimeout(30)
      .build()
      .toXDR();

    const result = signTransactionOffline(
      unsigned,
      source.secret(),
      Networks.TESTNET,
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data).not.toBe(unsigned);
    expect(envelopeSignatures(result.data)).toHaveLength(1);

    const signedTx = TransactionBuilder.fromXDR(result.data, Networks.TESTNET);
    expect(signedTx.signatures).toHaveLength(1);
  });

  it("returns WALLET_SIGN_FAILED for an invalid private key", () => {
    const result = signTransactionOffline(
      createUnsignedEnvelopeXdr(),
      "not-a-secret-seed",
      Networks.TESTNET,
    );

    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    expect(result.error.message).toContain("secret seed");
  });

  it("returns WALLET_SIGN_FAILED for empty XDR", () => {
    const source = Keypair.random();
    const result = signTransactionOffline(
      "  ",
      source.secret(),
      Networks.TESTNET,
    );

    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    expect(result.error.message).toContain("XDR");
  });

  it("returns WALLET_SIGN_FAILED for invalid XDR", () => {
    const source = Keypair.random();
    const result = signTransactionOffline(
      "not-valid-xdr",
      source.secret(),
      Networks.TESTNET,
    );

    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
  });

  it("returns WALLET_SIGN_FAILED when network passphrase is missing", () => {
    const source = Keypair.random();
    const result = signTransactionOffline(
      createUnsignedEnvelopeXdr(),
      source.secret(),
      "   ",
    );

    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    expect(result.error.message).toContain("passphrase");
  });

  it("produces a signature that matches the source keypair hint", () => {
    const source = Keypair.random();
    const unsigned = new TransactionBuilder(
      new Account(source.publicKey(), "42"),
      {
        fee: BASE_FEE,
        networkPassphrase: Networks.TESTNET,
      },
    )
      .addOperation(Operation.manageData({ name: "hint-check", value: null }))
      .setTimeout(30)
      .build()
      .toXDR();

    const result = signTransactionOffline(
      unsigned,
      source.secret(),
      Networks.TESTNET,
    );
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    const signatures = envelopeSignatures(result.data);
    expect(signatures).toHaveLength(1);
    expect(Buffer.from(signatures[0]!.hint())).toEqual(
      Buffer.from(source.signatureHint()),
    );
  });
});

describe("adapter signTransaction() with browser simulation (#274)", () => {
  it("FreighterAdapter returns ok with signed XDR when isAvailable() is mocked true", async () => {
    const kit = mockKit();
    const adapter = new FreighterAdapter(kit);
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

    const result = await adapter.signTransaction({
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toBe("signed-xdr-string");
    }
  });

  it("FreighterAdapter returns WALLET_SIGN_REJECTED when user rejects in simulated browser", async () => {
    const kit = mockKit({
      signTransaction: vi
        .fn()
        .mockRejectedValue(new Error("User rejected the request")),
    });
    const adapter = new FreighterAdapter(kit);
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

    const result = await adapter.signTransaction({
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
    }
  });

  it("FreighterAdapter returns WALLET_SIGN_FAILED when signing throws a non-rejection error", async () => {
    const kit = mockKit({
      signTransaction: vi.fn().mockRejectedValue(new Error("Network timeout")),
    });
    const adapter = new FreighterAdapter(kit);
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

    const result = await adapter.signTransaction({
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_FAILED);
    }
  });

  it("XBullAdapter returns ok with signed XDR when isAvailable() is mocked true", async () => {
    const kit = mockKit();
    const adapter = new XBullAdapter(kit);
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

    const result = await adapter.signTransaction({
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toBe("signed-xdr-string");
    }
  });

  it("LobstrAdapter returns ok with signed XDR when isAvailable() is mocked true", async () => {
    const kit = mockKit();
    const adapter = new LobstrAdapter(kit);
    vi.spyOn(adapter, "isAvailable").mockReturnValue(true);

    const result = await adapter.signTransaction({
      transactionXdr: "some-xdr",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data).toBe("signed-xdr-string");
    }
  });

  it("all three adapters route user-rejection to WALLET_SIGN_REJECTED", async () => {
    const rejectedError = new Error("User rejected the request");
    const kitFn = () =>
      mockKit({ signTransaction: vi.fn().mockRejectedValue(rejectedError) });

    const adapters = [
      new FreighterAdapter(kitFn()),
      new XBullAdapter(kitFn()),
      new LobstrAdapter(kitFn()),
    ];

    for (const adapter of adapters) {
      vi.spyOn(adapter, "isAvailable").mockReturnValue(true);
      const result = await adapter.signTransaction({
        transactionXdr: "xdr",
        networkPassphrase: "Test SDF Network ; September 2015",
      });
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_SIGN_REJECTED);
      }
    }
  });
});

describe("signing delegation", () => {
  it("collects partial signatures and completes when all required signers are present", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const challenge = createSigningChallenge(envelopeXdr, ["GA", "GB"], {
      expiresAt: new Date(Date.now() + 60_000),
    });

    const partial = mergeSignatures(challenge, [
      { signer: "GA", signature: createDecoratedSignature() },
    ]);
    const complete = mergeSignatures(partial.challenge, [
      {
        signer: "GB",
        signature: createDecoratedSignature(Buffer.from([4, 3, 2, 1])),
      },
    ]);

    expect(partial.complete).toBe(false);
    expect(partial.missingSigners).toEqual(["GB"]);
    expect(complete.complete).toBe(true);
    expect(envelopeSignatures(complete.transactionXdr)).toHaveLength(2);
  });

  it("rejects duplicate and expired delegated signatures", () => {
    const envelopeXdr = createUnsignedEnvelopeXdr();
    const challenge = createSigningChallenge(envelopeXdr, ["GA"], {
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect(() =>
      mergeSignatures(challenge, [
        { signer: "GA", signature: createDecoratedSignature() },
        {
          signer: "GA",
          signature: createDecoratedSignature(Buffer.from([9, 9, 9, 9])),
        },
      ]),
    ).toThrow(/Duplicate signature/);

    const expired = createSigningChallenge(envelopeXdr, ["GA"], {
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(() =>
      mergeSignatures(expired, [
        { signer: "GA", signature: createDecoratedSignature() },
      ]),
    ).toThrow(/expired/);
  });
});

describe("wallet discovery (#wallet-discovery)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearLinkedAccounts();
    clearFederationAddressCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockFetchResponse(body: unknown, ok = true, status = 200) {
    return vi.fn(async () => ({
      ok,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    })) as unknown as typeof fetch;
  }

  describe("discoverWallet", () => {
    it("returns WALLET_NOT_FOUND when domain is empty", async () => {
      const result = await discoverWallet("", "alice");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("returns WALLET_NOT_FOUND when username is empty", async () => {
      const result = await discoverWallet("example.com", "");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("resolves a wallet address via federation", async () => {
      const fetchFn = mockFetchResponse({
        stellar_address: "alice*example.com",
        account_id: ACCOUNT_A,
      });

      const result = await discoverWallet("example.com", "alice", { fetchFn });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.address).toBe(ACCOUNT_A);
        expect(result.data.domain).toBe("example.com");
        expect(result.data.username).toBe("alice");
        expect(result.data.source).toBe("federation");
      }
      expect(fetchFn).toHaveBeenCalledWith(
        expect.stringContaining("stellar_address=alice%2Aexample.com"),
        expect.any(Object),
      );
    });

    it("falls back to stellar.toml when federation returns no account", async () => {
      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => ({}),
          text: async () => "",
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () =>
            ["ACCOUNTS = [", `  "${ACCOUNT_B}"`, "]"].join("\n"),
        }) as unknown as typeof fetch;

      const result = await discoverWallet("example.com", "alice", { fetchFn });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.address).toBe(ACCOUNT_B);
        expect(result.data.source).toBe("stellar.toml");
      }
    });

    it("returns WALLET_NOT_FOUND when both federation and stellar.toml fail", async () => {
      const fetchFn = vi.fn(async () => ({
        ok: false,
        status: 404,
        json: async () => ({}),
        text: async () => "",
      })) as unknown as typeof fetch;

      const result = await discoverWallet("example.com", "alice", { fetchFn });

      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("returns WALLET_NOT_FOUND when fetch throws a network error", async () => {
      const fetchFn = vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch;

      const result = await discoverWallet("example.com", "alice", { fetchFn });

      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("normalizes domain casing and whitespace", async () => {
      const fetchFn = mockFetchResponse({
        stellar_address: "alice*example.com",
        account_id: ACCOUNT_A,
      });

      const result = await discoverWallet("  Example.COM  ", "  alice  ", {
        fetchFn,
      });

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.domain).toBe("example.com");
        expect(result.data.username).toBe("alice");
      }
    });
  });

  describe("listLinkedAccounts", () => {
    it("returns WALLET_NOT_FOUND when publicKey is empty", async () => {
      const result = await listLinkedAccounts("");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("returns an empty list when no accounts are linked", async () => {
      const result = await listLinkedAccounts(ACCOUNT_A);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.accounts).toEqual([]);
      }
    });

    it("returns linked accounts after linkWallet is called", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      await linkWallet(ACCOUNT_A, "stellar.org");

      const result = await listLinkedAccounts(ACCOUNT_A);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.accounts).toHaveLength(2);
        expect(result.data.accounts.map((a) => a.domain).sort()).toEqual([
          "example.com",
          "stellar.org",
        ]);
      }
    });

    it("does not return accounts linked to a different public key", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      const result = await listLinkedAccounts(ACCOUNT_B);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.accounts).toEqual([]);
      }
    });
  });

  describe("linkWallet", () => {
    it("returns WALLET_NOT_FOUND when publicKey is empty", async () => {
      const result = await linkWallet("", "example.com");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("returns WALLET_NOT_FOUND when domain is empty", async () => {
      const result = await linkWallet(ACCOUNT_A, "");
      expect(result.status).toBe("error");
      if (result.status === "error") {
        expect(result.error.code).toBe(SorokitErrorCode.WALLET_NOT_FOUND);
      }
    });

    it("links a wallet and returns the linked account", async () => {
      const result = await linkWallet(ACCOUNT_A, "example.com");
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.domain).toBe("example.com");
        expect(result.data.account).toBe(ACCOUNT_A);
      }
    });

    it("is idempotent for the same publicKey and domain", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      await linkWallet(ACCOUNT_A, "example.com");
      const result = await listLinkedAccounts(ACCOUNT_A);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.accounts).toHaveLength(1);
      }
    });

    it("supports linking multiple wallets to the same domain", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      await linkWallet(ACCOUNT_B, "example.com");
      const resultA = await listLinkedAccounts(ACCOUNT_A);
      const resultB = await listLinkedAccounts(ACCOUNT_B);
      expect(resultA.status).toBe("ok");
      expect(resultB.status).toBe("ok");
      if (resultA.status === "ok" && resultB.status === "ok") {
        expect(resultA.data.accounts).toHaveLength(1);
        expect(resultB.data.accounts).toHaveLength(1);
      }
    });
  });

  describe("clearLinkedAccounts (#760)", () => {
    it("removes all linked accounts for every public key", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      await linkWallet(ACCOUNT_B, "stellar.org");

      clearLinkedAccounts();

      const resultA = await listLinkedAccounts(ACCOUNT_A);
      const resultB = await listLinkedAccounts(ACCOUNT_B);
      expect(resultA.status).toBe("ok");
      expect(resultB.status).toBe("ok");
      if (resultA.status === "ok") expect(resultA.data.accounts).toEqual([]);
      if (resultB.status === "ok") expect(resultB.data.accounts).toEqual([]);
    });

    it("is safe to call on an already-empty registry", async () => {
      expect(() => clearLinkedAccounts()).not.toThrow();
      const result = await listLinkedAccounts(ACCOUNT_A);
      expect(result.status).toBe("ok");
      if (result.status === "ok") expect(result.data.accounts).toEqual([]);
    });

    it("accounts linked after a clear are visible normally", async () => {
      await linkWallet(ACCOUNT_A, "example.com");
      clearLinkedAccounts();
      await linkWallet(ACCOUNT_A, "stellar.org");

      const result = await listLinkedAccounts(ACCOUNT_A);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.data.accounts).toHaveLength(1);
        expect(result.data.accounts[0].domain).toBe("stellar.org");
      }
    });
  });
});

describe("hardware wallet integration helpers (#1120)", () => {
  it("builds, validates, and parses SEP-0005 Stellar BIP-32 paths", () => {
    expect(buildStellarBip32Path(0)).toBe("44'/148'/0'");
    expect(buildStellarBip32Path(3, { includeMasterPrefix: true })).toBe("m/44'/148'/3'");
    expect(validateBip32Path("44'/148'/0'")).toBe(true);
    expect(validateBip32Path("m/44'/148'/2'")).toBe(true);
    expect(validateBip32Path("invalid-path")).toBe(false);
    expect(parseStellarBip32AccountIndex("44'/148'/5'")).toBe(5);
    expect(parseStellarBip32AccountIndex("m/44'/148'/7'")).toBe(7);
    expect(parseStellarBip32AccountIndex("44'/60'/0'")).toBeNull();
  });

  it("manages hardware transport setup and guaranteed cleanup", async () => {
    let open = false;
    const closeSpy = vi.fn(async () => {
      open = false;
    });
    const factory: HardwareWalletTransportFactory = {
      kind: "webusb",
      isSupported: () => true,
      open: async () => {
        open = true;
        return {
          kind: "webusb",
          isOpen: () => open,
          close: closeSpy,
        };
      },
    };

    const opened = await openHardwareTransport(factory);
    expect(opened.status).toBe("ok");
    if (opened.status === "ok") {
      expect(opened.data.kind).toBe("webusb");
      await opened.data.close();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    }

    const withRes = await withHardwareTransport(factory, async () => ok("signed"));
    expect(withRes.status).toBe("ok");
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("connects, derives BIP-32 keys, signs transactions, and disconnects with Ledger adapter", async () => {
    const keypair = Keypair.random();
    const keypair1 = Keypair.random();
    const closeMock = vi.fn().mockResolvedValue(undefined);
    const ledgerAdapter = createLedgerHardwareWalletAdapter(
      async () => ({
        getPublicKey: vi.fn(async (path: string) => ({
          publicKey: path === "44'/148'/1'" ? keypair1.publicKey() : keypair.publicKey(),
        })),
        signTransaction: vi.fn(async (_path: string, sigBase: Buffer | Uint8Array) => ({
          signature: keypair.sign(Buffer.from(sigBase)),
        })),
        transport: { close: closeMock },
      }),
      { transportKind: "webusb", deviceModel: "Nano X" },
    );

    const conn = await connectHardwareWallet(ledgerAdapter, { transport: "webusb" });
    expect(conn.status).toBe("ok");
    if (conn.status !== "ok") return;

    const derivedKeys = await deriveHardwareWalletKeys(ledgerAdapter, conn.data, 2, 0);
    expect(derivedKeys.status).toBe("ok");
    if (derivedKeys.status === "ok") {
      expect(derivedKeys.data).toHaveLength(2);
      expect(derivedKeys.data[0]?.publicKey).toBe(keypair.publicKey());
      expect(derivedKeys.data[1]?.publicKey).toBe(keypair1.publicKey());
    }

    const tx = new TransactionBuilder(new Account(keypair.publicKey(), "1"), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.manageData({ name: "hw", value: "ledger" }))
      .setTimeout(30)
      .build();

    const signed = await signTransactionWithHardwareWallet(ledgerAdapter, conn.data, {
      transactionXdr: tx.toXDR(),
      networkPassphrase: Networks.TESTNET,
    });
    expect(signed.status).toBe("ok");
    if (signed.status === "ok") {
      expect(envelopeSignatures(signed.data)).toHaveLength(1);
    }

    const disc = await disconnectHardwareWallet(ledgerAdapter, conn.data);
    expect(disc.status).toBe("ok");
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("supports Trezor adapter and HardwareWalletManager lifecycle", async () => {
    const keypair = Keypair.random();
    const disposeMock = vi.fn().mockResolvedValue(undefined);
    const trezorAdapter = createTrezorHardwareWalletAdapter(
      async () => ({
        getAddress: vi.fn(async () => ({ address: keypair.publicKey() })),
        signTransaction: vi.fn(async () => ({ signature: Buffer.alloc(64, 9) })),
        dispose: disposeMock,
      }),
      { transportKind: "usb" },
    );

    const manager = new HardwareWalletManager([trezorAdapter]);
    const connected = await manager.connect("TREZOR", { transport: "usb" });
    expect(connected.status).toBe("ok");

    const derived = await manager.deriveKey("TREZOR", { accountIndex: 0, includeMasterPrefix: true });
    expect(derived.status).toBe("ok");
    if (derived.status === "ok") {
      expect(derived.data.publicKey).toBe(keypair.publicKey());
      expect(derived.data.path).toBe("m/44'/148'/0'");
    }

    const disconnected = await manager.disconnectAll();
    expect(disconnected.status).toBe("ok");
    expect(disposeMock).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported transport on connectHardwareWallet", async () => {
    const ledgerAdapter = createLedgerHardwareWalletAdapter(async () => {
      throw new Error("should not be called");
    });
    const res = await connectHardwareWallet(ledgerAdapter, { transport: "bridge" });
    expect(res.status).toBe("error");
    if (res.status === "error") {
      expect(res.error.code).toBe(SorokitErrorCode.WALLET_CONNECT_FAILED);
    }
  });
});

describe("wallet capability negotiation (#1119)", () => {
  it("all built-in adapters report capabilities before connection", () => {
    const kit = mockKit();
    const adapters: WalletAdapter[] = [
      new FreighterAdapter(kit),
      new XBullAdapter(kit),
      new LobstrAdapter(kit),
      new HanaAdapter(kit),
      new RabetAdapter(),
      new AlbedoAdapter(),
      new WalletConnectAdapter({ projectId: "test-project-id" }),
    ];

    for (const adapter of adapters) {
      expect(typeof adapter.getCapabilities).toBe("function");
      const caps = discoverAdapterCapabilities(adapter);
      expect(caps.walletType).toBe(adapter.walletType);
      expect(caps.supports(WALLET_CAPABILITY_IDS.transactionSign)).toBe(true);
      expect(caps.capabilities.some((c) => c.source === "adapter")).toBe(true);
    }
  });

  it("probes offline, multisig, batch, and hardware capabilities via shorthand or canonical ID", () => {
    const xbull = new XBullAdapter(mockKit());
    const freighter = new FreighterAdapter(mockKit());

    const xbullHardware = probeWalletCapability(xbull, "hardware");
    expect(xbullHardware.supported).toBe(true);
    expect(xbullHardware.capabilityId).toBe(WALLET_CAPABILITY_IDS.hardwareSigning);

    const freighterOffline = probeWalletCapability(freighter, "offline");
    expect(freighterOffline.supported).toBe(true);

    const freighterBatch = probeWalletCapability(freighter, "batch");
    expect(freighterBatch.supported).toBe(false);

    const probe = probeWalletCapabilities(freighter, ["offline", "multisig", "hardware"]);
    expect(probe.satisfied).toBe(false);
    expect(probe.matched).toContain(WALLET_CAPABILITY_IDS.transactionSignOffline);
    expect(probe.matched).toContain(WALLET_CAPABILITY_IDS.transactionSignMultisig);
    expect(probe.missing).toEqual([WALLET_CAPABILITY_IDS.hardwareSigning]);
  });

  it("negotiates the best adapter and routes operations based on capabilities", async () => {
    const availableFreighter: WalletAdapter = {
      walletType: WalletType.FREIGHTER,
      isAvailable: () => true,
      connect: vi.fn(),
      disconnect: vi.fn(),
      signTransaction: vi.fn(),
      getCapabilities: () => getWalletCapabilities(new FreighterAdapter(mockKit())),
    };
    const availableXBull: WalletAdapter = {
      walletType: WalletType.XBULL,
      isAvailable: () => true,
      connect: vi.fn(),
      disconnect: vi.fn(),
      signTransaction: vi.fn().mockResolvedValue(ok("signed-by-xbull")),
      getCapabilities: () => getWalletCapabilities(new XBullAdapter(mockKit())),
    };

    const match = negotiateWalletAdapter([availableFreighter, availableXBull], {
      required: ["multisig", "batch"],
      preferred: ["hardware"],
    });
    expect(match.status).toBe("ok");
    if (match.status === "ok") {
      expect(match.data.adapter.walletType).toBe(WalletType.XBULL);
      expect(match.data.matchedPreferred).toContain(WALLET_CAPABILITY_IDS.hardwareSigning);
    }

    const routed = await routeByCapability(
      [availableFreighter, availableXBull],
      { required: ["hardware", "offline"] },
      async (adapter) => ok(adapter.walletType),
    );
    expect(routed.status).toBe("ok");
    if (routed.status === "ok") {
      expect(routed.data).toBe(WalletType.XBULL);
    }

    const matrix = getAdapterCapabilityMatrix();
    expect(matrix[WalletType.XBULL].hardware).toBe(true);
    expect(matrix[WalletType.FREIGHTER].offline).toBe(true);
    expect(matrix[WalletType.WALLETCONNECT].qr).toBe(true);
  });
});
