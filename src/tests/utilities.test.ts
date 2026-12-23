/**
 * Tests for src/utility/offerManager.ts (#1090) and
 * src/utility/trustlineManager.ts (#1091).
 *
 * Covers:
 * - Offer lifecycle: track, refresh, rebalance, untrack
 * - Fill rate and slippage computation
 * - Portfolio view
 * - Automatic rebalancing on price deviation
 * - Trustline creation pre-flight (validation, issuer allow-list, limit warnings)
 * - Trustline removal safety checks
 * - Trustline audit reports
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  adjustCostBasis,
  createTaxLotTracker,
  exportTaxReport,
  getTaxReportSummary,
  recordPurchase,
  sellLots,
} from "../utilities/taxLots";

// ─── Hoisted mock refs ────────────────────────────────────────────────────────

const { mockOffersCall, mockLoadAccount, mockOrderbookCall } = vi.hoisted(() => ({
  mockOffersCall: vi.fn(),
  mockLoadAccount: vi.fn(),
  mockOrderbookCall: vi.fn(),
}));

// ─── Mock Horizon server ──────────────────────────────────────────────────────

vi.mock("../shared/serverFactory", () => ({
  createHorizonServer: vi.fn(() => ({
    offers: () => ({
      offer: (_id: string) => ({ call: mockOffersCall }),
    }),
    orderbook: () => ({
      limit: () => ({ call: mockOrderbookCall }),
      call: mockOrderbookCall,
    }),
    loadAccount: mockLoadAccount,
  })),
  createSorobanServer: vi.fn(),
}));

// ─── Subject under test ───────────────────────────────────────────────────────

import {
  OfferManager,
  createOfferManager,
} from "../utility/offerManager";
import type { OfferManagerConfig, AddOfferOptions } from "../utility/offerManager";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const SELLER = "GBTABBLFJWSIJKGRVJMOV477L42GXCHFHGDUOCDMC7MXWASTPZKQNB25";

const BASE_CONFIG: OfferManagerConfig = {
  horizonUrl: HORIZON_URL,
  priceDeviationThreshold: 0.05,
};

const XLM_USDC_OFFER: AddOfferOptions = {
  seller: SELLER,
  selling: { code: "XLM" },
  buying: { code: "USDC", issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" },
  amount: "100",
  price: "0.1",
};

function makeManager(overrides?: Partial<OfferManagerConfig>): OfferManager {
  return new OfferManager({ ...BASE_CONFIG, ...overrides });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("createOfferManager / OfferManager constructor", () => {
  it("creates an instance via factory function", () => {
    const manager = createOfferManager(BASE_CONFIG);
    expect(manager).toBeInstanceOf(OfferManager);
  });

  it("throws when horizonUrl is missing", () => {
    expect(() => new OfferManager({ horizonUrl: "" })).toThrow(
      /horizonUrl is required/,
    );
  });

  it("throws for a negative priceDeviationThreshold", () => {
    expect(
      () =>
        new OfferManager({
          horizonUrl: HORIZON_URL,
          priceDeviationThreshold: -0.1,
        }),
    ).toThrow(/non-negative/);
  });

  it("accepts a threshold of zero (always rebalance)", () => {
    expect(
      () =>
        new OfferManager({
          horizonUrl: HORIZON_URL,
          priceDeviationThreshold: 0,
        }),
    ).not.toThrow();
  });
});

// ─── track ────────────────────────────────────────────────────────────────────

describe("OfferManager.track", () => {
  let manager: OfferManager;

  beforeEach(() => {
    manager = makeManager();
  });

  it("tracks a new offer and returns ok with the TrackedOffer", () => {
    const result = manager.track("12345", XLM_USDC_OFFER);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    const offer = result.data;
    expect(offer.offerId).toBe("12345");
    expect(offer.seller).toBe(SELLER);
    expect(offer.selling.code).toBe("XLM");
    expect(offer.buying.code).toBe("USDC");
    expect(offer.originalAmount).toBe("100");
    expect(offer.remainingAmount).toBe("100");
    expect(offer.price).toBe("0.1");
    expect(offer.fillRate).toBe(0);
    expect(offer.fillCount).toBe(0);
    expect(offer.avgSlippage).toBe(0);
    expect(offer.trackedAt).toBeTruthy();
    expect(offer.lastRefreshedAt).toBeNull();
  });

  it("stores the offer so list() returns it", () => {
    manager.track("100", XLM_USDC_OFFER);
    expect(manager.list()).toHaveLength(1);
    expect(manager.list()[0]!.offerId).toBe("100");
  });

  it("returns error for empty offerId", () => {
    const result = manager.track("", XLM_USDC_OFFER);
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("offerId");
    }
  });

  it("returns error when seller is missing", () => {
    const result = manager.track("1", { ...XLM_USDC_OFFER, seller: "" });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("seller");
    }
  });

  it("returns error when selling asset code is missing", () => {
    const result = manager.track("1", {
      ...XLM_USDC_OFFER,
      selling: { code: "" },
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("selling asset code");
    }
  });

  it("returns error when buying asset code is missing", () => {
    const result = manager.track("1", {
      ...XLM_USDC_OFFER,
      buying: { code: "" },
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("buying asset code");
    }
  });

  it("returns error for a negative amount", () => {
    const result = manager.track("1", { ...XLM_USDC_OFFER, amount: "-5" });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.error.message).toContain("amount");
    }
  });

  it("returns error for a zero or negative price", () => {
    const zero = manager.track("1", { ...XLM_USDC_OFFER, price: "0" });
    const neg = manager.track("2", { ...XLM_USDC_OFFER, price: "-0.1" });
    expect(zero.status).toBe("error");
    expect(neg.status).toBe("error");
  });

  it("allows tracking the same offerId twice (overwrite)", () => {
    manager.track("99", XLM_USDC_OFFER);
    manager.track("99", { ...XLM_USDC_OFFER, amount: "50" });
    expect(manager.list()).toHaveLength(1);
    expect(manager.get("99")!.originalAmount).toBe("50");
  });
});

// ─── untrack ──────────────────────────────────────────────────────────────────

describe("OfferManager.untrack", () => {
  it("removes a tracked offer and returns true", () => {
    const manager = makeManager();
    manager.track("77", XLM_USDC_OFFER);
    expect(manager.untrack("77")).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });

  it("returns false when the offer is not tracked", () => {
    const manager = makeManager();
    expect(manager.untrack("nonexistent")).toBe(false);
  });
});

// ─── get ──────────────────────────────────────────────────────────────────────

describe("OfferManager.get", () => {
  it("returns the tracked offer", () => {
    const manager = makeManager();
    manager.track("55", XLM_USDC_OFFER);
    expect(manager.get("55")).toBeDefined();
    expect(manager.get("55")!.offerId).toBe("55");
  });

  it("returns undefined for untracked ID", () => {
    const manager = makeManager();
    expect(manager.get("99")).toBeUndefined();
  });
});

// ─── refresh ──────────────────────────────────────────────────────────────────

describe("OfferManager.refresh", () => {
  let manager: OfferManager;

  beforeEach(() => {
    manager = makeManager();
    mockOffersCall.mockReset();
  });

  it("updates remainingAmount and fillRate from Horizon", async () => {
    manager.track("200", XLM_USDC_OFFER);
    mockOffersCall.mockResolvedValue({
      records: [{ amount: "60", price: "0.1" }],
    });

    const result = await manager.refresh();
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.refreshed).toBe(1);
    expect(result.data.errors).toHaveLength(0);

    const offer = manager.get("200")!;
    expect(offer.remainingAmount).toBe("60");
    // 100 original, 60 remaining → 40 filled → fillRate = 0.4
    expect(offer.fillRate).toBeCloseTo(0.4);
    expect(offer.lastRefreshedAt).toBeTruthy();
  });

  it("marks a fully filled offer (fillRate 1) when Horizon returns no records", async () => {
    manager.track("201", XLM_USDC_OFFER);
    mockOffersCall.mockResolvedValue({ records: [] });

    await manager.refresh();

    const offer = manager.get("201")!;
    expect(offer.fillRate).toBe(1);
    expect(offer.remainingAmount).toBe("0");
  });

  it("marks a fully filled offer when Horizon returns an empty records array", async () => {
    manager.track("202", XLM_USDC_OFFER);
    mockOffersCall.mockResolvedValue({ records: [] });

    await manager.refresh();
    expect(manager.get("202")!.fillRate).toBe(1);
  });

  it("records slippage when executed price differs from offer price", async () => {
    manager.track("203", { ...XLM_USDC_OFFER, price: "0.1" });
    // Executed at 0.11 → slippage = |0.11 - 0.1| / 0.1 = 10 %
    mockOffersCall.mockResolvedValue({
      records: [{ amount: "50", price: "0.11" }],
    });

    await manager.refresh();

    const offer = manager.get("203")!;
    expect(offer.avgSlippage).toBeGreaterThan(0);
  });

  it("returns ok with errors list when one offer throws during refresh", async () => {
    manager.track("301", XLM_USDC_OFFER);
    manager.track("302", { ...XLM_USDC_OFFER, amount: "50" });

    mockOffersCall
      .mockRejectedValueOnce(new Error("Network timeout"))
      .mockResolvedValue({ records: [{ amount: "25", price: "0.1" }] });

    const result = await manager.refresh();
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    // One succeeded, one errored
    expect(result.data.refreshed).toBe(1);
    expect(result.data.errors).toHaveLength(1);
    expect(result.data.errors[0]).toContain("Network timeout");
  });

  it("returns ok with empty result when no offers are tracked", async () => {
    const result = await manager.refresh();
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.refreshed).toBe(0);
    expect(result.data.errors).toHaveLength(0);
  });
});

// ─── rebalance ────────────────────────────────────────────────────────────────

describe("OfferManager.rebalance", () => {
  let manager: OfferManager;

  beforeEach(() => {
    manager = makeManager({ priceDeviationThreshold: 0.05 });
  });

  it("returns empty arrays when no price deviates beyond the threshold", async () => {
    manager.track("400", XLM_USDC_OFFER); // price 0.1
    // Market price 0.104 → deviation 4 % < 5 %
    const prices = new Map([["XLM/USDC", "0.104"]]);
    const result = await manager.rebalance(prices);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.cancelled).toHaveLength(0);
    expect(result.data.recreated).toHaveLength(0);
  });

  it("cancels and queues for recreation when price deviates beyond threshold", async () => {
    manager.track("401", XLM_USDC_OFFER); // price 0.1
    // Market price 0.12 → deviation 20 % > 5 %
    const prices = new Map([["XLM/USDC", "0.12"]]);
    const result = await manager.rebalance(prices);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.cancelled).toContain("401");
    expect(result.data.recreated).toContain("401");
  });

  it("updates tracked price to market price after rebalancing", async () => {
    manager.track("402", XLM_USDC_OFFER); // price 0.1
    const prices = new Map([["XLM/USDC", "0.15"]]);
    await manager.rebalance(prices);
    expect(manager.get("402")!.price).toBe("0.15");
  });

  it("fires the onRebalance callback when deviation is exceeded", async () => {
    const onRebalance = vi.fn();
    const mgr = makeManager({
      priceDeviationThreshold: 0.05,
      onRebalance,
    });

    mgr.track("500", XLM_USDC_OFFER); // price 0.1
    const prices = new Map([["XLM/USDC", "0.2"]]);
    await mgr.rebalance(prices);

    expect(onRebalance).toHaveBeenCalledOnce();
    const [offer, newPrice] = onRebalance.mock.calls[0] as [unknown, unknown];
    expect((offer as any).offerId).toBe("500");
    expect(newPrice).toBe("0.2");
  });

  it("does not fire onRebalance when price stays within threshold", async () => {
    const onRebalance = vi.fn();
    const mgr = makeManager({ priceDeviationThreshold: 0.1, onRebalance });

    mgr.track("501", XLM_USDC_OFFER); // price 0.1
    const prices = new Map([["XLM/USDC", "0.105"]]); // 5 % deviation < 10 %
    await mgr.rebalance(prices);

    expect(onRebalance).not.toHaveBeenCalled();
  });

  it("skips offers whose pair key is not in the prices map", async () => {
    manager.track("600", XLM_USDC_OFFER);
    // Provide a different pair key
    const prices = new Map([["EURC/USDC", "1.1"]]);
    const result = await manager.rebalance(prices);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.cancelled).toHaveLength(0);
  });

  it("handles multiple offers, rebalancing only the ones that deviate", async () => {
    manager.track("701", XLM_USDC_OFFER); // price 0.1
    manager.track("702", { ...XLM_USDC_OFFER, price: "0.1" });
    manager.track("703", { ...XLM_USDC_OFFER, price: "0.1" });

    const prices = new Map([
      ["XLM/USDC", "0.1"], // no deviation for 702/703 at exact price
    ]);

    // Reset 701 to a price far from market
    (manager.get("701") as any).price = "0.05"; // 100 % deviation
    // Manually set for the internal map — re-track with new price instead
    manager.untrack("701");
    manager.track("701", { ...XLM_USDC_OFFER, price: "0.05" });

    const result = await manager.rebalance(prices);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.cancelled).toContain("701");
    expect(result.data.cancelled).not.toContain("702");
    expect(result.data.cancelled).not.toContain("703");
  });

  it("returns ok with errors list when onRebalance callback throws", async () => {
    const mgr = makeManager({
      onRebalance: () => {
        throw new Error("callback failure");
      },
    });

    mgr.track("800", XLM_USDC_OFFER);
    const prices = new Map([["XLM/USDC", "0.5"]]); // large deviation
    const result = await mgr.rebalance(prices);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.errors).toHaveLength(1);
    expect(result.data.errors[0]).toContain("callback failure");
  });
});

// ─── portfolio ────────────────────────────────────────────────────────────────

describe("OfferManager.portfolio", () => {
  it("returns empty summary when no offers are tracked", () => {
    const manager = makeManager();
    const summary = manager.portfolio();
    expect(summary.total).toBe(0);
    expect(summary.filled).toHaveLength(0);
    expect(summary.partial).toHaveLength(0);
    expect(summary.open).toHaveLength(0);
    expect(summary.avgFillRate).toBe(0);
    expect(summary.avgSlippage).toBe(0);
  });

  it("categorises offers by fill state", async () => {
    const manager = makeManager();
    manager.track("900", XLM_USDC_OFFER);
    manager.track("901", { ...XLM_USDC_OFFER, amount: "50" });
    manager.track("902", { ...XLM_USDC_OFFER, amount: "80" });

    // Simulate fill states by refreshing
    mockOffersCall
      .mockResolvedValueOnce({ records: [] }) // 900 fully filled (no records)
      .mockResolvedValueOnce({ records: [{ amount: "25", price: "0.1" }] }) // 901 half filled
      .mockResolvedValueOnce({ records: [{ amount: "80", price: "0.1" }] }); // 902 open

    await manager.refresh();

    const summary = manager.portfolio();
    expect(summary.total).toBe(3);
    expect(summary.filled).toHaveLength(1);
    expect(summary.filled[0]!.offerId).toBe("900");
    expect(summary.partial).toHaveLength(1);
    expect(summary.partial[0]!.offerId).toBe("901");
    expect(summary.open).toHaveLength(1);
    expect(summary.open[0]!.offerId).toBe("902");
  });

  it("computes avgFillRate across all tracked offers", async () => {
    const manager = makeManager();
    manager.track("1001", XLM_USDC_OFFER); // will be 100 % filled
    manager.track("1002", XLM_USDC_OFFER); // will be 0 % filled

    mockOffersCall
      .mockResolvedValueOnce({ records: [] }) // 1001 fully filled
      .mockResolvedValueOnce({ records: [{ amount: "100", price: "0.1" }] }); // 1002 open

    await manager.refresh();

    const { avgFillRate } = manager.portfolio();
    // (1 + 0) / 2 = 0.5
    expect(avgFillRate).toBeCloseTo(0.5);
  });
});

// ─── Offer lifecycle (integration-style) ─────────────────────────────────────

describe("offer lifecycle", () => {
  it("full cycle: track → refresh → rebalance → untrack", async () => {
    const onRebalance = vi.fn();
    const manager = makeManager({ priceDeviationThreshold: 0.1, onRebalance });
    mockOffersCall.mockReset();

    // 1. Track
    const trackResult = manager.track("2000", XLM_USDC_OFFER);
    expect(trackResult.status).toBe("ok");

    // 2. Refresh — 50 % filled
    mockOffersCall.mockResolvedValue({
      records: [{ amount: "50", price: "0.1" }],
    });
    const refreshResult = await manager.refresh();
    expect(refreshResult.status).toBe("ok");
    expect(manager.get("2000")!.fillRate).toBeCloseTo(0.5);

    // 3. Rebalance — price moved 20 %, exceeds 10 % threshold
    const rebalanceResult = await manager.rebalance(
      new Map([["XLM/USDC", "0.12"]]),
    );
    expect(rebalanceResult.status).toBe("ok");
    if (rebalanceResult.status !== "ok") return;
    expect(rebalanceResult.data.cancelled).toContain("2000");
    expect(onRebalance).toHaveBeenCalledOnce();

    // 4. Untrack
    expect(manager.untrack("2000")).toBe(true);
    expect(manager.list()).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// TrustlineManager tests (#1091)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  TrustlineManager,
  createTrustlineManager,
  TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT,
} from "../utility/trustlineManager";
import type {
  TrustlineManagerConfig,
  TrustlineAsset,
} from "../utility/trustlineManager";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const TL_HORIZON_URL = "https://horizon-testnet.stellar.org";
const TL_ACCOUNT = "GBTABBLFJWSIJKGRVJMOV477L42GXCHFHGDUOCDMC7MXWASTPZKQNB25";
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const EURC_ISSUER = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
const UNKNOWN_ISSUER = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGEUV1BHURYKXIYHPLQDO2";

const BASE_TL_CONFIG: TrustlineManagerConfig = { horizonUrl: TL_HORIZON_URL };
const USDC_ASSET: TrustlineAsset = { code: "USDC", issuer: USDC_ISSUER };
const EURC_ASSET: TrustlineAsset = { code: "EURC", issuer: EURC_ISSUER };

function fakeAccount(balances: object[]) { return { balances }; }
function makeTlManager(o?: Partial<TrustlineManagerConfig>) {
  return new TrustlineManager({ ...BASE_TL_CONFIG, ...o });
}

// ─── Constructor ──────────────────────────────────────────────────────────────

describe("createTrustlineManager / TrustlineManager constructor", () => {
  it("creates an instance via factory function", () => {
    expect(createTrustlineManager(BASE_TL_CONFIG)).toBeInstanceOf(TrustlineManager);
  });

  it("throws when horizonUrl is missing", () => {
    expect(() => new TrustlineManager({ horizonUrl: "" })).toThrow(/horizonUrl is required/);
  });

  it("accepts an empty trusted-issuers list", () => {
    expect(() => new TrustlineManager({ horizonUrl: TL_HORIZON_URL, trustedIssuers: [] })).not.toThrow();
  });
});

// ─── getRecommendedLimit ──────────────────────────────────────────────────────

describe("TrustlineManager.getRecommendedLimit", () => {
  it("returns the module-level default when no overrides are configured", () => {
    expect(makeTlManager().getRecommendedLimit(USDC_ASSET)).toBe(TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT);
  });

  it("returns a code-level override", () => {
    expect(makeTlManager({ recommendedLimits: { USDC: "50000" } }).getRecommendedLimit(USDC_ASSET)).toBe("50000");
  });

  it("returns a code:issuer override with higher specificity than code-only", () => {
    const mgr = makeTlManager({ recommendedLimits: { USDC: "50000", [`USDC:${USDC_ISSUER}`]: "200000" } });
    expect(mgr.getRecommendedLimit(USDC_ASSET)).toBe("200000");
  });

  it("falls back to default when no matching override exists", () => {
    expect(makeTlManager({ recommendedLimits: { EURC: "75000" } }).getRecommendedLimit(USDC_ASSET))
      .toBe(TRUSTLINE_DEFAULT_RECOMMENDED_LIMIT);
  });
});

// ─── isIssuerTrusted ──────────────────────────────────────────────────────────

describe("TrustlineManager.isIssuerTrusted", () => {
  it("returns null when no allow-list is configured", () => {
    expect(makeTlManager().isIssuerTrusted(USDC_ISSUER)).toBeNull();
  });

  it("returns true for an issuer on the allow-list", () => {
    expect(makeTlManager({ trustedIssuers: [USDC_ISSUER] }).isIssuerTrusted(USDC_ISSUER)).toBe(true);
  });

  it("returns false for an issuer not on the allow-list", () => {
    expect(makeTlManager({ trustedIssuers: [USDC_ISSUER] }).isIssuerTrusted(UNKNOWN_ISSUER)).toBe(false);
  });
});

// ─── checkCreation ────────────────────────────────────────────────────────────

describe("TrustlineManager.checkCreation", () => {
  beforeEach(() => { mockLoadAccount.mockReset(); });

  it("returns error for an invalid public key", async () => {
    const r = await makeTlManager().checkCreation("bad-key", USDC_ASSET);
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("INVALID_ADDRESS");
  });

  it("returns error for a non-native asset with a missing issuer", async () => {
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, { code: "USDC", issuer: null });
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("VALIDATION");
  });

  it("returns error for a non-native asset with a malformed issuer", async () => {
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, { code: "USDC", issuer: "not-a-key" });
    expect(r.status).toBe("error");
  });

  it("returns ACCOUNT_NOT_FOUND when Horizon 404s", async () => {
    mockLoadAccount.mockRejectedValue(Object.assign(new Error("Not Found"), { response: { status: 404 } }));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("ACCOUNT_NOT_FOUND");
  });

  it("reports alreadyExists: false when the trustline is absent", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "100.0000000" }]));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.alreadyExists).toBe(false);
    expect(r.data.existingBalance).toBeNull();
  });

  it("reports alreadyExists: true with balance and limit when trustline exists", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "250.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.alreadyExists).toBe(true);
    expect(r.data.existingBalance).toBe("250.0000000");
    expect(r.data.existingLimit).toBe("1000.0000000");
    expect(r.data.warnings.map((w) => w.code)).toContain("TRUSTLINE_EXISTS");
  });
});

// ─── checkCreation continued: warnings ───────────────────────────────────────

describe("TrustlineManager.checkCreation — warnings", () => {
  beforeEach(() => { mockLoadAccount.mockReset(); });

  it("includes UNTRUSTED_ISSUER when issuer is not on the allow-list", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager({ trustedIssuers: [EURC_ISSUER] }).checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.warnings.map((w) => w.code)).toContain("UNTRUSTED_ISSUER");
  });

  it("omits UNTRUSTED_ISSUER when no allow-list is configured", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.warnings.map((w) => w.code)).not.toContain("UNTRUSTED_ISSUER");
  });

  it("includes LOW_LIMIT when proposed limit is below recommendation", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager({ recommendedLimits: { USDC: "100000" } })
      .checkCreation(TL_ACCOUNT, USDC_ASSET, "500");
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.warnings.map((w) => w.code)).toContain("LOW_LIMIT");
  });

  it("includes BELOW_MINIMUM_LIMIT when proposed limit is below 1", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, USDC_ASSET, "0.0001");
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.warnings.map((w) => w.code)).toContain("BELOW_MINIMUM_LIMIT");
  });

  it("produces no limit warnings when proposed limit meets recommendation", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager({ recommendedLimits: { USDC: "1000" } })
      .checkCreation(TL_ACCOUNT, USDC_ASSET, "5000");
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const limitCodes = r.data.warnings.filter((w) => w.code === "LOW_LIMIT" || w.code === "BELOW_MINIMUM_LIMIT");
    expect(limitCodes).toHaveLength(0);
  });

  it("includes recommendedLimit in the result", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager({ recommendedLimits: { USDC: "75000" } })
      .checkCreation(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.recommendedLimit).toBe("75000");
  });

  it("validates the native XLM 'trustline' without an issuer", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "50.0000000" }]));
    const r = await makeTlManager().checkCreation(TL_ACCOUNT, { code: "XLM", issuer: null });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.alreadyExists).toBe(true);
    expect(r.data.existingBalance).toBe("50.0000000");
  });
});

// ─── checkRemoval ─────────────────────────────────────────────────────────────

describe("TrustlineManager.checkRemoval", () => {
  beforeEach(() => { mockLoadAccount.mockReset(); });

  it("returns error for an invalid public key", async () => {
    const r = await makeTlManager().checkRemoval("bad-key", USDC_ASSET);
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("INVALID_ADDRESS");
  });

  it("returns error for a non-native asset with an invalid issuer", async () => {
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, { code: "USDC", issuer: "bad" });
    expect(r.status).toBe("error");
  });

  it("returns ACCOUNT_NOT_FOUND when Horizon 404s", async () => {
    mockLoadAccount.mockRejectedValue(Object.assign(new Error("Not Found"), { response: { status: 404 } }));
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("ACCOUNT_NOT_FOUND");
  });

  it("reports safeToRemove: false with BALANCE_WILL_BE_LOST when balance is non-zero", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "50.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.hasBalance).toBe(true);
    expect(r.data.safeToRemove).toBe(false);
    expect(r.data.warnings.map((w) => w.code)).toContain("BALANCE_WILL_BE_LOST");
  });

  it("reports safeToRemove: true when trustline has zero balance", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "0.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.hasBalance).toBe(false);
    expect(r.data.safeToRemove).toBe(true);
    expect(r.data.warnings).toHaveLength(0);
  });

  it("reports exists: false and safeToRemove: false when trustline is absent", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.exists).toBe(false);
    expect(r.data.safeToRemove).toBe(false);
  });

  it("includes the current balance in the result", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "123.4500000", limit: "5000.0000000" },
    ]));
    const r = await makeTlManager().checkRemoval(TL_ACCOUNT, USDC_ASSET);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.currentBalance).toBe("123.4500000");
  });
});

// ─── auditTrustlines ──────────────────────────────────────────────────────────

describe("TrustlineManager.auditTrustlines", () => {
  beforeEach(() => { mockLoadAccount.mockReset(); });

  it("returns error for an invalid public key", async () => {
    const r = await makeTlManager().auditTrustlines("bad-key");
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("INVALID_ADDRESS");
  });

  it("returns ACCOUNT_NOT_FOUND when Horizon 404s", async () => {
    mockLoadAccount.mockRejectedValue(Object.assign(new Error("Not Found"), { response: { status: 404 } }));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("ACCOUNT_NOT_FOUND");
  });

  it("returns totalTrustlines: 0 for an account with only native XLM", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "10.0000000" }]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.totalTrustlines).toBe(0);
    expect(r.data.unusedCount).toBe(0);
  });

  it("counts totalTrustlines (non-native only)", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "0.0000000", limit: "1000.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: EURC_ISSUER,
        balance: "50.0000000", limit: "2000.0000000" },
    ]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.totalTrustlines).toBe(2);
  });

  it("flags unused trustlines (zero balance)", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "0.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.unusedCount).toBe(1);
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.unused).toBe(true);
  });

  it("flags trustlines near their limit (≥ 90 %)", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "950.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.nearLimitCount).toBe(1);
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.nearLimit).toBe(true);
  });

  it("does not flag trustlines well below their limit", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "100.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.nearLimit).toBe(false);
  });

  it("sets issuerTrusted: true for allow-listed issuers", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "10.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager({ trustedIssuers: [USDC_ISSUER] }).auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.issuerTrusted).toBe(true);
    expect(r.data.untrustedCount).toBe(0);
  });

  it("sets issuerTrusted: false and increments untrustedCount for unlisted issuers", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "10.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager({ trustedIssuers: [EURC_ISSUER] }).auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.issuerTrusted).toBe(false);
    expect(r.data.untrustedCount).toBe(1);
  });

  it("sets issuerTrusted: null when no allow-list is configured", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([
      { asset_type: "native", balance: "10.0000000" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER,
        balance: "10.0000000", limit: "1000.0000000" },
    ]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.entries.find((e) => e.assetCode === "USDC")?.issuerTrusted).toBeNull();
  });

  it("includes the accountId in the report", async () => {
    mockLoadAccount.mockResolvedValue(fakeAccount([{ asset_type: "native", balance: "5.0000000" }]));
    const r = await makeTlManager().auditTrustlines(TL_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.accountId).toBe(TL_ACCOUNT);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// AccountFundingManager tests (#1093)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  AccountFundingManager,
  createAccountFundingManager,
  createFriendbotProvider,
  createCustomFunderProvider,
  friendbotUrlForNetwork,
  FRIENDBOT_FUTURENET_URL,
  FRIENDBOT_TESTNET_URL,
  DEFAULT_FUNDING_CONFIRMATION_TIMEOUT_MS,
  DEFAULT_FUNDING_POLL_INTERVAL_MS,
} from "../utility/accountFunding";
import type {
  AccountFundingConfig,
  FundingProvider,
} from "../utility/accountFunding";

const FUND_HORIZON = "https://horizon-funding-testnet.stellar.org";
const FUND_ACCOUNT = "GBTABBLFJWSIJKGRVJMOV477L42GXCHFHGDUOCDMC7MXWASTPZKQNB25";

function okProvider(name: string): FundingProvider {
  return { name, fund: async () => ({ ok: true, txHash: `${name}_hash` }) };
}
function failingProvider(name: string): FundingProvider {
  return { name, fund: async () => ({ ok: false, detail: `${name} unavailable` }) };
}
function makeFunder(overrides?: Partial<AccountFundingConfig>): AccountFundingManager {
  return new AccountFundingManager({
    horizonUrl: FUND_HORIZON,
    network: "testnet",
    providers: [okProvider("primary")],
    ...overrides,
  });
}
function fetchLike(status: number, body?: unknown, ok?: boolean) {
  return {
    ok: ok ?? (status >= 200 && status < 300),
    status,
    statusText: `status ${status}`,
    json: async () => body ?? {},
  } as unknown as Response;
}

// ─── Helpers & constructor ────────────────────────────────────────────────────

describe("accountFunding — helpers and constructor (#1093)", () => {
  it("maps Friendbot URLs per network", () => {
    expect(friendbotUrlForNetwork("testnet")).toBe(FRIENDBOT_TESTNET_URL);
    expect(friendbotUrlForNetwork("futurenet")).toBe(FRIENDBOT_FUTURENET_URL);
    expect(friendbotUrlForNetwork("mainnet")).toBeNull();
  });

  it("exposes sane pacing defaults", () => {
    expect(DEFAULT_FUNDING_CONFIRMATION_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_FUNDING_POLL_INTERVAL_MS).toBe(1_000);
  });

  it("creates a manager via factory and exposes the provider chain", () => {
    const funder = createAccountFundingManager({
      horizonUrl: FUND_HORIZON,
      providers: [okProvider("a"), okProvider("b")],
    });
    expect(funder).toBeInstanceOf(AccountFundingManager);
    expect(funder.providers.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("throws when horizonUrl is missing", () => {
    expect(() => new AccountFundingManager({ horizonUrl: "" })).toThrow(/horizonUrl is required/);
  });

  it("throws when the provider chain is empty", () => {
    expect(() => new AccountFundingManager({ horizonUrl: FUND_HORIZON, providers: [] }))
      .toThrow(/at least one funding provider/);
  });
});

// ─── Validation gates ─────────────────────────────────────────────────────────

describe("accountFunding — validation (#1093)", () => {
  it("rejects an invalid account address", async () => {
    const r = await makeFunder().fund("not-a-key");
    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("INVALID_ADDRESS");
  });

  it("refuses funding on mainnet with a transparent safety error", async () => {
    const r = await makeFunder({ network: "mainnet" }).fund(FUND_ACCOUNT);
    expect(r.status).toBe("error");
    if (r.status === "error") {
      expect(r.error.code).toBe("MAINNET_SAFETY_LIMIT");
      expect(r.error.message).toContain("mainnet");
    }
  });
});

// ─── Friendbot provider flow ──────────────────────────────────────────────────

describe("accountFunding — Friendbot funding flow (#1093)", () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockLoadAccount.mockReset();
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("funds via Friendbot, confirms on Horizon, and records history", async () => {
    mockFetch.mockResolvedValue(fetchLike(200, { hash: "fb_hash" }));
    mockLoadAccount.mockResolvedValue({ id: FUND_ACCOUNT });

    const funder = createAccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [createFriendbotProvider()],
    });

    const r = await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(r.data.fundedBy).toBe("friendbot");
    expect(r.data.txHash).toBe("fb_hash");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0]![0])).toContain(`?addr=${FUND_ACCOUNT}`);

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry).toBeDefined();
    expect(entry!.funded).toBe(true);
    expect(entry!.fundedBy).toBe("friendbot");
    expect(entry!.attempts).toHaveLength(1);
    expect(entry!.attempts[0]!.ok).toBe(true);
    expect(entry!.attempts[0]!.provider).toBe("friendbot");
    expect(entry!.attempts[0]!.txHash).toBe("fb_hash");
  });

  it("surfaces Friendbot HTTP failures and falls back to a custom provider", async () => {
    mockFetch
      .mockResolvedValueOnce(fetchLike(500))
      .mockResolvedValueOnce(fetchLike(201, { hash: "custom_hash" }));
    mockLoadAccount.mockResolvedValue({ id: FUND_ACCOUNT });

    const funder = createAccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [
        createFriendbotProvider(),
        createCustomFunderProvider({ name: "custom-faucet", url: "https://faucet.internal/fund" }),
      ],
    });

    const r = await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(r.data.fundedBy).toBe("custom-faucet");
    expect(r.data.txHash).toBe("custom_hash");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[1]![0])).toContain("https://faucet.internal/fund");

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.attempts.map((a) => a.provider)).toEqual(["friendbot", "custom-faucet"]);
    expect(entry!.attempts[0]!.ok).toBe(false);
    expect(entry!.attempts[0]!.detail).toContain("500");
    expect(entry!.attempts[1]!.ok).toBe(true);
  });

  it("reports funded: false with per-provider attempts when every provider fails", async () => {
    const funder = makeFunder({ providers: [failingProvider("p1"), failingProvider("p2")] });
    const r = await funder.fund(FUND_ACCOUNT);

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(false);
    expect(r.data.fundedBy).toBeUndefined();
    expect(r.data.attempts.map((a) => a.provider)).toEqual(["p1", "p2"]);
    expect(r.data.attempts.every((a) => !a.ok)).toBe(true);

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.funded).toBe(false);
    expect(entry!.attempts).toHaveLength(2);
  });
});

// ─── Confirmation semantics ───────────────────────────────────────────────────

describe("accountFunding — confirmation semantics (#1093)", () => {
  beforeEach(() => {
    mockLoadAccount.mockReset();
  });

  it("returns OPERATION_TIMEOUT when Horizon never confirms the funding", async () => {
    mockLoadAccount.mockRejectedValue(Object.assign(new Error("missing"), { response: { status: 404 } }));

    const funder = makeFunder();
    const r = await funder.fund(FUND_ACCOUNT, {
      pollIntervalMs: 1,
      confirmationTimeoutMs: 5,
    });

    expect(r.status).toBe("error");
    if (r.status === "error") {
      expect(r.error.code).toBe("OPERATION_TIMEOUT");
      expect(r.error.message).toContain("not visible on Horizon");
    }

    // The accepted provider attempt is still recorded, unfunded.
    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.funded).toBe(false);
    expect(entry!.attempts).toHaveLength(1);
    expect(entry!.attempts[0]!.ok).toBe(true);
  });

  it("surfaces fatal Horizon confirmation errors as ACCOUNT_FETCH_FAILED", async () => {
    mockLoadAccount.mockRejectedValue(Object.assign(new Error("boom"), { response: { status: 500 } }));

    const r = await makeFunder().fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("error");
    if (r.status === "error") expect(r.error.code).toBe("ACCOUNT_FETCH_FAILED");
  });

  it("polls Horizon until the account appears", async () => {
    mockLoadAccount
      .mockRejectedValueOnce(Object.assign(new Error("missing"), { response: { status: 404 } }))
      .mockResolvedValueOnce({ id: FUND_ACCOUNT });

    const r = await makeFunder().fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(mockLoadAccount).toHaveBeenCalledTimes(2);
  });

  it("skips confirmation polling when waitForConfirmation is false", async () => {
    const funder = makeFunder();
    const r = await funder.fund(FUND_ACCOUNT, { waitForConfirmation: false });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(mockLoadAccount).not.toHaveBeenCalled();

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.funded).toBe(true);
    expect(entry!.fundedBy).toBe("primary");
  });
});

// ─── Provider failure transparency ─────────────────────────────────────────────

describe("accountFunding — provider failure transparency (#1093)", () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockLoadAccount.mockReset();
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("records network-level fetch failures as attempt details and falls back", async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(fetchLike(200));
    mockLoadAccount.mockResolvedValue({ id: FUND_ACCOUNT });

    const funder = createAccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [
        createFriendbotProvider(),
        createCustomFunderProvider({ name: "backup", url: "https://backup.internal/{accountId}" }),
      ],
    });

    const r = await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(r.data.fundedBy).toBe("backup");

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.attempts[0]!.ok).toBe(false);
    expect(entry!.attempts[0]!.detail).toContain("request failed");
    expect(entry!.attempts[0]!.detail).toContain("fetch failed");
  });
});

// ─── Custom funder provider specifics ──────────────────────────────────────────

describe("accountFunding — custom funder provider (#1093)", () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockLoadAccount.mockReset();
    mockLoadAccount.mockResolvedValue({ id: FUND_ACCOUNT });
    mockFetch.mockReset();
    vi.stubGlobal("fetch", mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function funderWith(custom: Parameters<typeof createCustomFunderProvider>[0]) {
    return createAccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [createCustomFunderProvider(custom)],
    });
  }

  it("substitutes {accountId} templates with the encoded account", async () => {
    mockFetch.mockResolvedValue(fetchLike(200, { hash: "tpl_hash" }));

    const r = await funderWith({
      name: "templated",
      url: "https://faucet.internal/accounts/{accountId}/fund",
    }).fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.fundedBy).toBe("templated");
    expect(r.data.txHash).toBe("tpl_hash");
    expect(String(mockFetch.mock.calls[0]![0])).toBe(
      `https://faucet.internal/accounts/${FUND_ACCOUNT}/fund`,
    );
  });

  it("sends POST bodies with accountId merged with caller body and headers", async () => {
    mockFetch.mockResolvedValue(fetchLike(202));

    await funderWith({
      name: "poster",
      url: "https://faucet.internal/fund",
      method: "POST",
      headers: { Authorization: "Bearer token-123" },
      body: { memo: "ci-funding" },
    }).fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const call = mockFetch.mock.calls[0]!;
    expect(call[1]!.method).toBe("POST");
    expect((call[1]!.headers as Record<string, string>)["Authorization"]).toBe("Bearer token-123");
    expect((call[1]!.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(call[1]!.body as string)).toMatchObject({
      accountId: FUND_ACCOUNT,
      memo: "ci-funding",
    });
  });

  it("treats configured success statuses as accepted funding", async () => {
    mockFetch.mockResolvedValue(fetchLike(409, undefined, false));

    const r = await funderWith({
      name: "accepted-409",
      url: "https://faucet.internal/fund",
      successStatuses: [409],
    }).fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(true);
    expect(r.data.fundedBy).toBe("accepted-409");
  });

  it("records non-success statuses as failed attempts with detail", async () => {
    mockFetch.mockResolvedValue(fetchLike(403, undefined, false));

    const funder = funderWith({ name: "denied", url: "https://faucet.internal/fund" });
    const r = await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.funded).toBe(false);
    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.attempts[0]!.detail).toContain("403");
  });
});

// ─── Funding history management ────────────────────────────────────────────────

describe("accountFunding — history tracking (#1093)", () => {
  beforeEach(() => {
    mockLoadAccount.mockReset();
    mockLoadAccount.mockResolvedValue({ id: FUND_ACCOUNT });
  });

  it("keeps funding history per account across separate fund calls", async () => {
    const failing = new AccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [failingProvider("down")],
    });

    await failing.fund(FUND_ACCOUNT);
    const r = await failing.fund(FUND_ACCOUNT);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.data.attempts).toHaveLength(1); // only this call's attempts

    const [entry] = failing.getHistory(FUND_ACCOUNT);
    expect(entry!.attempts).toHaveLength(2); // history accumulates
    expect(entry!.funded).toBe(false);
  });

  it("marks the confirmed provider in history after success", async () => {
    const funder = makeFunder();
    await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.funded).toBe(true);
    expect(entry!.fundedBy).toBe("primary");
    expect(entry!.fundedAt).toBeGreaterThan(0);
  });

  it("trims attempt history to the configured limit", async () => {
    const funder = new AccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [failingProvider("down")],
      historyLimit: 2,
    });

    await funder.fund(FUND_ACCOUNT);
    await funder.fund(FUND_ACCOUNT);
    await funder.fund(FUND_ACCOUNT);

    const [entry] = funder.getHistory(FUND_ACCOUNT);
    expect(entry!.attempts).toHaveLength(2);
    expect(entry!.attempts.every((a) => a.provider === "down")).toBe(true);
  });

  it("clears history for a single account without touching others", async () => {
    const other = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
    const funder = new AccountFundingManager({
      horizonUrl: FUND_HORIZON,
      network: "testnet",
      providers: [failingProvider("down")],
    });

    await funder.fund(FUND_ACCOUNT);
    await funder.fund(other);

    funder.clearHistory(FUND_ACCOUNT);
    expect(funder.getHistory(FUND_ACCOUNT)).toHaveLength(0);
    expect(funder.getHistory(other)).toHaveLength(1);

    funder.clearHistory();
    expect(funder.getHistory()).toHaveLength(0);
  });

  it("returns detached history copies", async () => {
    const funder = makeFunder();
    await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });

    const snapshot = funder.getHistory(FUND_ACCOUNT);
    snapshot[0]!.attempts.push({
      provider: "forged",
      ok: true,
      startedAt: 0,
      finishedAt: 0,
    });
    snapshot[0]!.funded = false;

    const fresh = funder.getHistory(FUND_ACCOUNT);
    expect(fresh[0]!.attempts).toHaveLength(1);
    expect(fresh[0]!.funded).toBe(true);
  });

  it("returns an empty list for unknown accounts and lists all entries globally", async () => {
    const funder = makeFunder();
    expect(funder.getHistory("GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")).toHaveLength(0);
    expect(funder.getHistory()).toHaveLength(0);

    await funder.fund(FUND_ACCOUNT, { pollIntervalMs: 1 });
    expect(funder.getHistory()).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Order Book Analysis Tools tests (#1157)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  parseOrderBook,
  fetchOrderBook,
  calculateLiquidityMetrics,
  detectSupportResistanceLevels,
  analyzeOrderBook,
  estimateOrderSlippage,
} from "../utilities/orderBookAnalysis";

describe("orderBookAnalysis (#1157)", () => {
  beforeEach(() => {
    mockOrderbookCall.mockReset();
  });

  const sampleRawBook = {
    bids: [
      { price: "0.098", amount: "500" },
      { price: "0.100", amount: "1000" },
      { price: "0.095", amount: "4000" }, // bid wall
    ],
    asks: [
      { price: "0.102", amount: "400" },
      { price: "0.105", amount: "600" },
      { price: "0.110", amount: "500" },
    ],
  };

  it("parses and sorts bids descending and asks ascending with spread metrics", () => {
    const res = parseOrderBook(sampleRawBook);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;

    expect(res.data.bestBid).toBe(0.1);
    expect(res.data.bestAsk).toBe(0.102);
    expect(res.data.midPrice).toBeCloseTo(0.101);
    expect(res.data.spread).toBeCloseTo(0.002);
    expect(res.data.spreadBps).toBeCloseTo((0.002 / 0.101) * 10_000);
    expect(res.data.bids[0]!.cumulativeAmount).toBe(1000);
    expect(res.data.bids[2]!.cumulativeAmount).toBe(5500);
  });

  it("fetches and parses an order book from Horizon", async () => {
    mockOrderbookCall.mockResolvedValue(sampleRawBook);

    const res = await fetchOrderBook({
      horizonUrl: HORIZON_URL,
      selling: { code: "XLM" },
      buying: { code: "USDC", issuer: USDC_ISSUER },
      limit: 20,
    });

    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.data.bestBid).toBe(0.1);
    expect(res.data.bestAsk).toBe(0.102);
    expect(mockOrderbookCall).toHaveBeenCalledTimes(1);
  });

  it("returns validation error when non-native asset lacks issuer", async () => {
    const res = await fetchOrderBook({
      horizonUrl: HORIZON_URL,
      selling: { code: "USDC" },
      buying: { code: "XLM" },
    });
    expect(res.status).toBe("error");
    if (res.status === "error") expect(res.error.code).toBe("VALIDATION");
  });

  it("computes liquidity metrics, support/resistance levels, and bullish signals", () => {
    const analysisRes = analyzeOrderBook(sampleRawBook);
    expect(analysisRes.status).toBe("ok");
    if (analysisRes.status !== "ok") return;

    const { liquidity, supportLevels, resistanceLevels, signal } = analysisRes.data;
    expect(liquidity.totalBidVolume).toBe(5500);
    expect(liquidity.totalAskVolume).toBe(1500);
    expect(liquidity.imbalanceRatio).toBeCloseTo((5500 - 1500) / 7000);
    expect(liquidity.depthBands).toHaveLength(3);
    expect(supportLevels[0]!.price).toBe(0.095);
    expect(supportLevels[0]!.strength).toBe(1);
    expect(resistanceLevels[0]!.price).toBe(0.105);
    expect(signal.patterns).toContain("bullish_imbalance");
    expect(signal.patterns).toContain("bid_wall");
    expect(["buy", "strong_buy"]).toContain(signal.direction);
  });

  it("estimates VWAP and slippage across multiple book levels", () => {
    const parsed = parseOrderBook(sampleRawBook);
    if (parsed.status !== "ok") return;

    const slip = estimateOrderSlippage(parsed.data, "buy", 700);
    expect(slip.status).toBe("ok");
    if (slip.status !== "ok") return;

    // 400 @ 0.102 + 300 @ 0.105 -> VWAP = (40.8 + 31.5) / 700
    expect(slip.data.fullyFilled).toBe(true);
    expect(slip.data.executionVwap).toBeCloseTo((40.8 + 31.5) / 700);
    expect(slip.data.slippageBps).toBeGreaterThan(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Risk Assessment Framework tests (#1159)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  calculateReturns,
  calculateRollingVolatility,
  calculateAssetCorrelation,
  calculateCorrelationMatrix,
  calculateMaxDrawdown,
  calculateValueAtRisk,
  assessPortfolioRisk,
} from "../utilities/riskAssessment";

describe("riskAssessment (#1159)", () => {
  it("calculates simple returns and 30-day rolling volatility", () => {
    const prices: number[] = [];
    for (let i = 0; i < 35; i++) {
      prices.push(100 * Math.pow(1.01, i % 3 === 0 ? i : i - 0.3));
    }

    const retRes = calculateReturns(prices);
    expect(retRes.status).toBe("ok");
    if (retRes.status !== "ok") return;
    expect(retRes.data).toHaveLength(34);

    const volRes = calculateRollingVolatility(prices, 30, 365);
    expect(volRes.status).toBe("ok");
    if (volRes.status !== "ok") return;
    expect(volRes.data.window).toBe(30);
    expect(volRes.data.series).toHaveLength(5);
    expect(volRes.data.latestVolatility).toBeGreaterThan(0);
    expect(volRes.data.annualizedVolatility).toBeCloseTo(
      volRes.data.latestVolatility * Math.sqrt(365),
    );
  });

  it("measures positive and negative asset correlations accurately", () => {
    const a = [100, 105, 110, 108, 115, 120];
    const b = [50, 52.5, 55, 54, 57.5, 60]; // exact 0.5x scaling -> corr = 1
    const c = [100, 95, 90, 92, 85, 80];

    const pos = calculateAssetCorrelation(a, b);
    expect(pos.status).toBe("ok");
    if (pos.status === "ok") expect(pos.data).toBeCloseTo(1, 6);

    const neg = calculateAssetCorrelation(a, c);
    expect(neg.status).toBe("ok");
    if (neg.status === "ok") expect(neg.data).toBeLessThan(-0.9);

    const mat = calculateCorrelationMatrix({ A: a, B: b, C: c });
    expect(mat.status).toBe("ok");
    if (mat.status === "ok") {
      expect(mat.data.matrix[0]![0]).toBe(1);
      expect(mat.data.matrix[0]![1]).toBeCloseTo(1, 6);
    }
  });

  it("computes maximum drawdown and recovery index", () => {
    const equity = [100, 120, 90, 80, 110, 125];
    const dd = calculateMaxDrawdown(equity);
    expect(dd.status).toBe("ok");
    if (dd.status !== "ok") return;

    // Peak 120 -> trough 80 => 33.33% drawdown, recovered at index 5 (125)
    expect(dd.data.maxDrawdown).toBeCloseTo((120 - 80) / 120);
    expect(dd.data.peakIndex).toBe(1);
    expect(dd.data.troughIndex).toBe(3);
    expect(dd.data.recoveryIndex).toBe(5);
  });

  it("computes historical and parametric 95% VaR and CVaR", () => {
    const returns = [
      -0.08, -0.05, -0.03, -0.02, -0.01, 0.0, 0.01, 0.01, 0.02, 0.02,
      0.03, 0.03, 0.04, 0.04, 0.05, 0.01, -0.01, 0.02, 0.01, 0.02,
    ];

    const hist = calculateValueAtRisk(returns, {
      confidenceLevel: 0.95,
      portfolioValue: 10_000,
      method: "historical",
    });
    expect(hist.status).toBe("ok");
    if (hist.status === "ok") {
      expect(hist.data.varFraction).toBeGreaterThan(0);
      expect(hist.data.varAmount).toBeCloseTo(hist.data.varFraction * 10_000);
      expect(hist.data.cvarFraction).toBeGreaterThanOrEqual(hist.data.varFraction);
    }

    const param = calculateValueAtRisk(returns, {
      confidenceLevel: 0.95,
      portfolioValue: 10_000,
      method: "parametric",
    });
    expect(param.status).toBe("ok");
    if (param.status === "ok") {
      expect(param.data.varFraction).toBeGreaterThan(0);
    }
  });

  it("produces an end-to-end portfolio risk report", () => {
    const xlm = Array.from({ length: 35 }, (_, i) => 0.1 + 0.005 * Math.sin(i) + i * 0.001);
    const usdc = Array.from({ length: 35 }, () => 1.0);

    const report = assessPortfolioRisk({
      assets: [
        { assetId: "XLM", currentValue: 6000, historicalPrices: xlm },
        { assetId: "USDC", currentValue: 4000, historicalPrices: usdc },
      ],
    });

    expect(report.status).toBe("ok");
    if (report.status !== "ok") return;
    expect(report.data.portfolioValue).toBe(10_000);
    expect(report.data.weights["XLM"]).toBeCloseTo(0.6);
    expect(report.data.rollingVolatility).not.toBeNull();
    expect(report.data.var95.confidenceLevel).toBe(0.95);
    expect(["low", "moderate", "high", "critical"]).toContain(report.data.riskLevel);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Portfolio Backtesting Engine tests (#1160)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  runBacktest,
  compareStrategies,
  createMovingAverageCrossoverStrategy,
  createMeanReversionStrategy,
  createDollarCostAveragingStrategy,
} from "../utilities/backtesting";

describe("backtesting (#1160)", () => {
  const trendingData = [
    { timestamp: "2026-01-01", prices: { XLM: 1.0 } },
    { timestamp: "2026-01-02", prices: { XLM: 1.02 } },
    { timestamp: "2026-01-03", prices: { XLM: 1.05 } },
    { timestamp: "2026-01-04", prices: { XLM: 1.08 } },
    { timestamp: "2026-01-05", prices: { XLM: 1.15 } },
    { timestamp: "2026-01-06", prices: { XLM: 1.25 } },
    { timestamp: "2026-01-07", prices: { XLM: 1.3 } },
    { timestamp: "2026-01-08", prices: { XLM: 1.2 } },
    { timestamp: "2026-01-09", prices: { XLM: 1.4 } },
  ];

  it("replays historical prices, executes buy/sell orders, and computes P&L metrics", () => {
    const buyAndSellStrategy = {
      name: "SimpleSwing",
      params: { asset: "XLM" },
      evaluate(ctx: { index: number; positions: Readonly<Record<string, number>> }) {
        if (ctx.index === 0) {
          return [{ asset: "XLM", side: "buy" as const, targetWeight: 1.0 }];
        }
        if (ctx.index === 8) {
          return [{ asset: "XLM", side: "sell" as const, quantity: ctx.positions["XLM"] ?? 0 }];
        }
        return [];
      },
    };

    const res = runBacktest({
      strategy: buyAndSellStrategy,
      priceData: trendingData,
      initialCapital: 1000,
      feeBps: 10,
      slippageBps: 5,
    });

    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;

    expect(res.data.trades).toHaveLength(2);
    expect(res.data.metrics.finalEquity).toBeGreaterThan(1350);
    expect(res.data.metrics.totalReturn).toBeGreaterThan(0.35);
    expect(res.data.metrics.winRate).toBe(1);
    expect(res.data.metrics.sharpeRatio).toBeGreaterThan(0);
    expect(res.data.equityCurve).toHaveLength(trendingData.length);
  });

  it("compares multiple parameterized strategies and ranks them", () => {
    const ma = createMovingAverageCrossoverStrategy({
      asset: "XLM",
      shortWindow: 2,
      longWindow: 4,
    });
    const mr = createMeanReversionStrategy({
      asset: "XLM",
      window: 3,
      zScoreThreshold: 1.0,
    });
    const dca = createDollarCostAveragingStrategy({
      asset: "XLM",
      intervalBars: 2,
      amountPerBuy: 200,
    });

    const cmp = compareStrategies([ma, mr, dca], {
      priceData: trendingData,
      initialCapital: 1000,
    });

    expect(cmp.status).toBe("ok");
    if (cmp.status !== "ok") return;

    expect(cmp.data.ranked).toHaveLength(3);
    expect(cmp.data.ranked[0]!.rank).toBe(1);
    expect(cmp.data.bestBySharpe).toBe(cmp.data.ranked[0]!.strategyName);
    expect(cmp.data.bestByReturn).toBeTruthy();
    expect(cmp.data.lowestDrawdown).toBeTruthy();
  });

  it("validates invalid backtest inputs", () => {
    const dca = createDollarCostAveragingStrategy({
      asset: "XLM",
      intervalBars: 1,
      amountPerBuy: 100,
    });
    const res = runBacktest({
      strategy: dca,
      priceData: [{ timestamp: "t0", prices: { XLM: 1 } }],
      initialCapital: 1000,
    });
    expect(res.status).toBe("error");
    if (res.status === "error") expect(res.error.code).toBe("VALIDATION");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Portfolio Rebalancing Automation tests (#1161)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  detectAllocationDrift,
  planRebalance,
  executeAtomicRebalance,
  createPortfolioRebalancer,
} from "../utilities/autoRebalance";

describe("autoRebalance (#1161)", () => {
  const holdings = [
    { assetId: "XLM", amount: 7000, price: 0.1 }, // $700 (70%)
    { assetId: "USDC", amount: 300, price: 1.0 }, // $300 (30%)
  ];
  const targets = [
    { assetId: "XLM", targetWeight: 0.5 },
    { assetId: "USDC", targetWeight: 0.5 },
  ];

  it("detects allocation drift accurately", () => {
    const drift = detectAllocationDrift(holdings, targets, 0.05);
    expect(drift.status).toBe("ok");
    if (drift.status !== "ok") return;

    expect(drift.data.totalValue).toBe(1000);
    expect(drift.data.maxAbsDrift).toBeCloseTo(0.2);
    expect(drift.data.rebalanceRequired).toBe(true);
  });

  it("does not schedule trades when drift is within threshold", () => {
    const balancedHoldings = [
      { assetId: "XLM", amount: 5100, price: 0.1 }, // 51%
      { assetId: "USDC", amount: 490, price: 1.0 }, // 49%
    ];
    const plan = planRebalance(balancedHoldings, targets, { driftThreshold: 0.05 });
    expect(plan.status).toBe("ok");
    if (plan.status !== "ok") return;

    expect(plan.data.driftReport.rebalanceRequired).toBe(false);
    expect(plan.data.trades).toHaveLength(0);
  });

  it("plans trades minimizing slippage and executes atomically", async () => {
    const executor = vi.fn().mockResolvedValue({ ok: true, txHash: "rebal_tx_123" });
    const rebalancer = createPortfolioRebalancer({
      targets,
      driftThreshold: 0.05,
      feeBps: 10,
      liquidityDepthByAsset: { XLM: 100_000, USDC: 500_000 },
      executor,
    });

    const res = await rebalancer.rebalance(holdings);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;

    expect(res.data.executed).toBe(true);
    expect(res.data.atomic).toBe(true);
    expect(res.data.txHash).toBe("rebal_tx_123");
    expect(res.data.executedTrades).toHaveLength(1);
    expect(res.data.executedTrades[0]!.fromAsset).toBe("XLM");
    expect(res.data.executedTrades[0]!.toAsset).toBe("USDC");
    expect(res.data.executedTrades[0]!.estimatedValue).toBeCloseTo(200);

    const postXlm = res.data.postHoldings.find((h) => h.assetId === "XLM")!;
    const postUsdc = res.data.postHoldings.find((h) => h.assetId === "USDC")!;
    expect(postXlm.amount).toBeCloseTo(5000);
    expect(postUsdc.amount).toBeCloseTo(500);
    expect(rebalancer.getHistory()).toHaveLength(1);
  });

  it("aborts atomically without partial state updates when executor fails", async () => {
    const res = await executeAtomicRebalance(holdings, targets, {
      executor: async () => ({ ok: false, error: "tx_failed" }),
    });

    expect(res.status).toBe("error");
    if (res.status === "error") {
      expect(res.error.code).toBe("TX_SUBMIT_FAILED");
      expect(res.error.message).toContain("tx_failed");
    }
  });
});

describe("tax lot and cost basis tracking (#1124)", () => {
  it("rejects a non-positive purchase quantity", () => {
    const tracker = createTaxLotTracker();
    const result = recordPurchase(tracker, { asset: "XLM", quantity: 0, costBasis: 10, date: "2026-01-01" });
    expect(result.status).toBe("error");
  });

  it("records a purchase as an open tax lot", () => {
    const tracker = createTaxLotTracker();
    const result = recordPurchase(tracker, { asset: "XLM", quantity: 100, costBasis: 10, date: "2026-01-01" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.quantity).toBe(100);
      expect(result.data.costBasis).toBe(10);
    }
  });

  it("rejects a sale exceeding available lots", () => {
    const tracker = createTaxLotTracker();
    recordPurchase(tracker, { asset: "XLM", quantity: 10, costBasis: 1, date: "2026-01-01" });
    const result = sellLots(tracker, { asset: "XLM", quantity: 20, proceeds: 5, date: "2026-02-01" });
    expect(result.status).toBe("error");
  });

  it("computes realized gain under FIFO using the oldest lot first", () => {
    const tracker = createTaxLotTracker("fifo");
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 5, date: "2026-01-01" });
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 10, date: "2026-02-01" });

    const result = sellLots(tracker, { asset: "XLM", quantity: 60, proceeds: 18, date: "2026-03-01" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      // 50 units @ cost 5 (unit cost 0.1) + 10 units @ cost 10 (unit cost 0.2) = 5 + 2 = 7
      expect(result.data.costBasis).toBeCloseTo(7, 5);
      expect(result.data.realizedGain).toBeCloseTo(11, 5);
      expect(result.data.consumedLots).toHaveLength(2);
      expect(result.data.consumedLots[0]?.purchaseDate).toBe("2026-01-01");
    }
  });

  it("computes realized gain under LIFO using the newest lot first", () => {
    const tracker = createTaxLotTracker("lifo");
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 5, date: "2026-01-01" });
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 10, date: "2026-02-01" });

    const result = sellLots(tracker, { asset: "XLM", quantity: 50, proceeds: 15, date: "2026-03-01" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.costBasis).toBeCloseTo(10, 5);
      expect(result.data.consumedLots[0]?.purchaseDate).toBe("2026-02-01");
    }
  });

  it("computes realized gain under weighted-average cost basis", () => {
    const tracker = createTaxLotTracker("average");
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 5, date: "2026-01-01" });
    recordPurchase(tracker, { asset: "XLM", quantity: 50, costBasis: 10, date: "2026-02-01" });
    // total 100 units, total cost 15 -> average unit cost 0.15

    const result = sellLots(tracker, { asset: "XLM", quantity: 40, proceeds: 10, date: "2026-03-01" });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.data.costBasis).toBeCloseTo(6, 5);
      expect(result.data.realizedGain).toBeCloseTo(4, 5);
    }
  });

  it("allows adjusting a lot's cost basis", () => {
    const tracker = createTaxLotTracker();
    const purchase = recordPurchase(tracker, { asset: "XLM", quantity: 10, costBasis: 1, date: "2026-01-01" });
    expect(purchase.status).toBe("ok");
    if (purchase.status !== "ok") return;

    const adjusted = adjustCostBasis(tracker, purchase.data.id, 2);
    expect(adjusted.status).toBe("ok");
    if (adjusted.status === "ok") expect(adjusted.data.costBasis).toBe(2);
  });

  it("rejects adjusting a non-existent lot", () => {
    const tracker = createTaxLotTracker();
    const result = adjustCostBasis(tracker, "missing", 2);
    expect(result.status).toBe("error");
  });

  it("summarizes realized gains across multiple sales, optionally filtered by asset", () => {
    const tracker = createTaxLotTracker("fifo");
    recordPurchase(tracker, { asset: "XLM", quantity: 100, costBasis: 10, date: "2026-01-01" });
    recordPurchase(tracker, { asset: "USDC", quantity: 100, costBasis: 100, date: "2026-01-01" });
    sellLots(tracker, { asset: "XLM", quantity: 50, proceeds: 8, date: "2026-02-01" });
    sellLots(tracker, { asset: "USDC", quantity: 50, proceeds: 50, date: "2026-02-01" });

    const all = getTaxReportSummary(tracker);
    expect(all.saleCount).toBe(2);

    const xlmOnly = getTaxReportSummary(tracker, "XLM");
    expect(xlmOnly.saleCount).toBe(1);
    expect(xlmOnly.totalProceeds).toBe(8);
  });

  it("exports a tax report as JSON", () => {
    const tracker = createTaxLotTracker("fifo");
    recordPurchase(tracker, { asset: "XLM", quantity: 10, costBasis: 1, date: "2026-01-01" });
    sellLots(tracker, { asset: "XLM", quantity: 10, proceeds: 2, date: "2026-02-01" });

    const json = JSON.parse(exportTaxReport(tracker, "json"));
    expect(json).toHaveLength(1);
    expect(json[0].asset).toBe("XLM");
  });

  it("exports a tax report as CSV with a header row", () => {
    const tracker = createTaxLotTracker("fifo");
    recordPurchase(tracker, { asset: "XLM", quantity: 10, costBasis: 1, date: "2026-01-01" });
    sellLots(tracker, { asset: "XLM", quantity: 10, proceeds: 2, date: "2026-02-01" });

    const csv = exportTaxReport(tracker, "csv");
    const lines = csv.split("\n");
    expect(lines[0]).toBe("asset,date,quantitySold,proceeds,costBasis,realizedGain");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("XLM");
  });
});

// ─── DeFi Utilities Integration Tests (#1149, #1150, #1152, #1153) ───────────

import {
  createStakingPoolManager,
  calculateStakingApy,
} from "../utilities/staking";
import {
  createYieldFarmTracker,
  buildCompoundFarmSequence,
  calculateYieldReturns,
} from "../utilities/yieldFarming";
import {
  createFlashLoanTracker,
  executeFlashLoan,
} from "../utilities/flashLoans";
import {
  findBestArbitrageRoute,
  executeAtomicArbitrage,
} from "../utilities/arbitrage";

describe("DeFi utilities integration (#1149, #1150, #1152, #1153)", () => {
  it("runs staking, yield farming, flash loan, and arbitrage workflows cleanly", async () => {
    // #1149 Staking
    let now = 1_000_000;
    const staking = createStakingPoolManager({ now: () => now });
    staking.registerPool({
      poolId: "xlm-pool",
      stakingToken: "XLM",
      rewardToken: "SRK",
      rewardRatePerSecond: 2,
      totalStaked: 1000,
    });
    expect(calculateStakingApy(staking.getPoolRates("xlm-pool")!).status).toBe("ok");
    await staking.stake({ poolId: "xlm-pool", account: SELLER, amount: 1000 });
    now += 5_000;
    const claimed = await staking.claimRewards({ poolId: "xlm-pool", account: SELLER });
    expect(claimed.status).toBe("ok");
    if (claimed.status === "ok") expect(claimed.data.claimedAmount).toBeCloseTo(5, 6);

    // #1150 Yield Farming
    const farmTracker = createYieldFarmTracker(() => now);
    const farm = {
      farmId: "xlm-usdc",
      poolContractId: "CFARM",
      lpToken: { code: "LP" },
      rewardTokens: [{ code: "SRK" }],
      baseAprPercent: 10,
      rewardAprPercent: 20,
      tvlUsd: 100_000,
    };
    farmTracker.registerFarm(farm);
    const seq = buildCompoundFarmSequence({
      account: SELLER,
      pool: farm,
      rewardAsset: { code: "SRK" },
      rewardAmount: 10,
    });
    expect(seq.status).toBe("ok");
    expect(
      calculateYieldReturns({
        farmId: farm.farmId,
        principalUsd: 1000,
        baseAprPercent: 10,
        rewardAprPercent: 20,
        durationDays: 365,
      }).status,
    ).toBe("ok");

    // #1152 Flash Loans
    const flTracker = createFlashLoanTracker(() => now);
    const fl = await executeFlashLoan(
      {
        borrower: SELLER,
        poolContractId: "CPOOL",
        receiverContractId: "CREC",
        asset: { code: "USDC" },
        amount: 1000,
        expectedReturnAmount: 1020,
        useAction: { contractId: "CARB", method: "run" },
      },
      { execute: async () => ({ txHash: "tx_fl_integ" }) },
      flTracker,
    );
    expect(fl.status).toBe("ok");

    // #1153 Arbitrage
    const best = findBestArbitrageRoute(
      [
        { pairId: "p1", dexName: "D1", baseAsset: "XLM", quoteAsset: "USDC", bidPrice: 0.12, askPrice: 0.121 },
        { pairId: "p2", dexName: "D2", baseAsset: "USDC", quoteAsset: "EURC", bidPrice: 1.0, askPrice: 1.01 },
        { pairId: "p3", dexName: "D3", baseAsset: "EURC", quoteAsset: "XLM", bidPrice: 9.0, askPrice: 9.1 },
      ],
      { startAsset: "XLM", inputAmount: 1000 },
    );
    expect(best.status).toBe("ok");
    if (best.status === "ok" && best.data) {
      const arb = await executeAtomicArbitrage(best.data, SELLER, {
        execute: async () => ({ txHash: "tx_arb_integ", actualOutput: 1075 }),
      });
      expect(arb.status).toBe("ok");
    }
  });
});
