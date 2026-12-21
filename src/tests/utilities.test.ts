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

const { mockOffersCall, mockLoadAccount } = vi.hoisted(() => ({
  mockOffersCall: vi.fn(),
  mockLoadAccount: vi.fn(),
}));

// ─── Mock Horizon server ──────────────────────────────────────────────────────

vi.mock("../shared/serverFactory", () => ({
  createHorizonServer: vi.fn(() => ({
    offers: () => ({
      offer: (_id: string) => ({ call: mockOffersCall }),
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
// Liquidation Helpers tests (#1154)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  calculateLtv,
  calculateHealthFactor,
  evaluatePositionRisk,
  calculateLiquidationProfit,
  findLiquidatablePositions,
  buildLiquidationTransaction,
  executeLiquidationSafely,
  createLiquidationTracker,
} from "../utilities/liquidations";
import type { CollateralPosition } from "../utilities/liquidations";

const HEALTHY_POS: CollateralPosition = {
  positionId: "pos-1",
  account: "GBTABBLFJWSIJKGRVJMOV477L42GXCHFHGDUOCDMC7MXWASTPZKQNB25",
  collateralAsset: "XLM",
  debtAsset: "USDC",
  collateralAmount: 1000,
  collateralPriceUsd: 0.2,
  debtAmount: 80,
  debtPriceUsd: 1,
  liquidationThreshold: 0.8,
  closeFactor: 0.5,
  liquidationBonus: 0.1,
};

const RISKY_POS: CollateralPosition = {
  ...HEALTHY_POS,
  positionId: "pos-2",
  debtAmount: 170,
};

describe("liquidations (#1154)", () => {
  it("calculates LTV and health factor accurately", () => {
    expect(calculateLtv(200, 80)).toBeCloseTo(0.4);
    expect(calculateHealthFactor(200, 80, 0.8)).toBeCloseTo(2.0);
    expect(calculateHealthFactor(200, 170, 0.8)).toBeLessThan(1.0);
  });

  it("evaluates position risk and finds liquidatable positions", () => {
    const healthy = evaluatePositionRisk(HEALTHY_POS);
    expect(healthy.status).toBe("ok");
    if (healthy.status === "ok") {
      expect(healthy.data.isLiquidatable).toBe(false);
      expect(healthy.data.riskLevel).toBe("healthy");
    }

    const found = findLiquidatablePositions([HEALTHY_POS, RISKY_POS]);
    expect(found.status).toBe("ok");
    if (found.status === "ok") {
      expect(found.data).toHaveLength(1);
      expect(found.data[0]!.assessment.positionId).toBe("pos-2");
      expect(found.data[0]!.grossProfitUsd).toBeCloseTo(8.5);
    }
  });

  it("builds repay+seize liquidation transaction plan and estimates profit", () => {
    const profit = calculateLiquidationProfit(RISKY_POS, { txFeeUsd: 0.5, slippageBps: 50 });
    expect(profit.status).toBe("ok");
    if (profit.status === "ok") {
      expect(profit.data.repayDebtAmount).toBe(85);
      expect(profit.data.profitable).toBe(true);
    }

    const plan = buildLiquidationTransaction({
      position: RISKY_POS,
      liquidator: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      txFeeUsd: 0.5,
    });
    expect(plan.status).toBe("ok");
    if (plan.status === "ok") {
      expect(plan.data.operations).toHaveLength(2);
      expect(plan.data.operations[0]!.kind).toBe("repay_debt");
      expect(plan.data.operations[1]!.kind).toBe("seize_collateral");
      expect(plan.data.safeToExecute).toBe(true);
    }
  });

  it("refuses liquidation for healthy positions and executes safely with tracker", async () => {
    const bad = buildLiquidationTransaction({
      position: HEALTHY_POS,
      liquidator: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    });
    expect(bad.status).toBe("error");

    const tracker = createLiquidationTracker();
    const res = await executeLiquidationSafely(
      {
        position: RISKY_POS,
        liquidator: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      },
      {
        simulate: async () => ({ ok: true }),
        execute: async () => ({ txHash: "liq_tx_001" }),
      },
      tracker,
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.data.executed).toBe(true);
      expect(res.data.txHash).toBe("liq_tx_001");
      expect(tracker.getHistory()).toHaveLength(1);
      expect(tracker.getStats().executedCount).toBe(1);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Real-Time Price Monitoring tests (#1155)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  createPriceMonitor,
  DEFAULT_PRICE_HISTORY_WINDOW_MS,
} from "../utilities/priceMonitoring";

describe("priceMonitoring (#1155)", () => {
  it("polls prices, emits update/change events, and prunes 1h history", async () => {
    let clock = 10_000_000;
    let currentXlm = 0.12;
    const updates: number[] = [];
    const changes: number[] = [];

    const monitor = createPriceMonitor({
      assets: ["XLM", "USDC"],
      pollIntervalMs: 1000,
      now: () => clock,
      fetcher: async () => ({ XLM: currentXlm, USDC: 1.0 }),
    });

    monitor.onPriceUpdate((p) => {
      if (p.asset === "XLM") updates.push(p.price);
    });
    monitor.onPriceChange((e) => {
      if (e.asset === "XLM") changes.push(e.changePercent);
    });

    await monitor.pollOnce();
    clock += 1_000;
    currentXlm = 0.15;
    await monitor.pollOnce();

    expect(updates).toEqual([0.12, 0.15]);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toBeCloseTo(25);

    const stats = monitor.getPriceStats("XLM");
    expect(stats?.latestPrice).toBe(0.15);
    expect(stats?.minPrice).toBe(0.12);

    // Advance past 1h window
    clock += DEFAULT_PRICE_HISTORY_WINDOW_MS + 5_000;
    currentXlm = 0.16;
    await monitor.pollOnce();
    expect(monitor.getPriceHistory("XLM")).toHaveLength(1);
    monitor.dispose();
  });

  it("triggers threshold crossing and percent change alerts", () => {
    let clock = 1_000_000;
    const triggered: string[] = [];
    const monitor = createPriceMonitor({
      assets: ["XLM"],
      now: () => clock,
      fetcher: () => ({ XLM: 0.1 }),
    });

    monitor.addAlert({ id: "cross-up", asset: "XLM", condition: "above", threshold: 0.15, oneShot: true });
    monitor.addAlert({ id: "pct-move", asset: "XLM", condition: "change_percent", threshold: 20 });
    monitor.onAlert((ev) => triggered.push(ev.ruleId));

    monitor.recordPrice("XLM", 0.11, clock);
    clock += 1_000;
    monitor.recordPrice("XLM", 0.16, clock);

    expect(triggered).toContain("cross-up");
    expect(triggered).toContain("pct-move");
    // oneShot alert was removed
    expect(monitor.listAlerts().map((a) => a.id)).toEqual(["pct-move"]);
    monitor.dispose();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Market Making Helpers tests (#1156)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  createMarketMaker,
  calculateMakerQuotes,
  isSpreadWithinTolerance,
  computeInventorySkew,
} from "../utilities/marketMaking";

describe("marketMaking (#1156)", () => {
  const mmConfig = {
    account: "GBTABBLFJWSIJKGRVJMOV477L42GXCHFHGDUOCDMC7MXWASTPZKQNB25",
    baseAsset: { code: "XLM" },
    quoteAsset: { code: "USDC" },
    targetSpreadBps: 100,
    minSpreadBps: 50,
    maxSpreadBps: 200,
    orderSizeBase: 500,
    targetBaseRatio: 0.5,
    rebalanceThreshold: 0.1,
  };

  it("computes quotes within tolerance and skews for imbalanced inventory", () => {
    const neutral = calculateMakerQuotes(0.2, 100, { minSpreadBps: 50, maxSpreadBps: 200 });
    expect(neutral.status).toBe("ok");
    if (neutral.status === "ok") {
      expect(neutral.data.withinTolerance).toBe(true);
      expect(neutral.data.askPrice).toBeGreaterThan(neutral.data.bidPrice);
    }

    const skew = computeInventorySkew(1000, 50, 0.2, 0.5);
    expect(skew).toBeGreaterThan(0);
    expect(isSpreadWithinTolerance(100, 50, 200)).toBe(true);
  });

  it("places/adjusts orders on price change, tracks fills, and signals inventory rebalance", () => {
    const mm = createMarketMaker(mmConfig, { baseBalance: 1000, quoteBalance: 200 });
    const first = mm.updateMarketPrice(0.2);
    expect(first.status).toBe("ok");
    if (first.status !== "ok") return;
    expect(first.data.adjusted).toBe(true);
    expect(mm.getActiveOrders()).toHaveLength(2);

    const askOrder = mm.getActiveOrders().find((o) => o.side === "ask")!;
    const fill = mm.recordFill({ orderId: askOrder.id, filledBaseAmount: 500 });
    expect(fill.status).toBe("ok");
    if (fill.status === "ok") {
      expect(fill.data.status).toBe("filled");
    }

    const metrics = mm.getSpreadMetrics();
    expect(metrics.fillCount).toBe(1);
    expect(metrics.totalFilledBase).toBe(500);
    expect(metrics.withinTolerance).toBe(true);

    const rebalance = mm.rebalanceInventory(0.2);
    expect(rebalance.status).toBe("ok");
    if (rebalance.status === "ok") {
      expect(rebalance.data.needsRebalance).toBe(true);
      expect(rebalance.data.side).toBe("buy_base");
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Portfolio Insurance Helpers tests (#1158)
// ═══════════════════════════════════════════════════════════════════════════════

import {
  constructProtectivePut,
  constructProtectiveStrategy,
  calculateHedgeRatio,
  calculateInsuranceCost,
  createPortfolioInsuranceTracker,
} from "../utilities/portfolioInsurance";

describe("portfolioInsurance (#1158)", () => {
  it("constructs protective put and synthetic/collar strategies", () => {
    const put = constructProtectivePut({
      asset: "XLM",
      quantity: 10_000,
      spotPrice: 0.2,
      putStrikePrice: 0.18,
      putPremiumPerUnit: 0.01,
      expiryDays: 30,
    });
    expect(put.status).toBe("ok");
    if (put.status === "ok") {
      expect(put.data.portfolioValue).toBe(2000);
      expect(put.data.totalPremiumCost).toBe(100);
      expect(put.data.floorValue).toBe(1700);
      expect(put.data.maxLoss).toBe(300);
    }

    const synthetic = constructProtectiveStrategy({
      strategyKind: "synthetic_put",
      asset: "XLM",
      quantity: 1000,
      spotPrice: 0.2,
      putStrikePrice: 0.18,
      putPremiumPerUnit: 0.01,
      callStrikePrice: 0.22,
      callPremiumPerUnit: 0.015,
      expiryDays: 30,
    });
    expect(synthetic.status).toBe("ok");
    if (synthetic.status === "ok") {
      expect(synthetic.data.legs).toHaveLength(2);
    }
  });

  it("calculates hedge ratios, costs, and tracks hedge effectiveness", () => {
    const ratio = calculateHedgeRatio({
      portfolioValue: 10_000,
      spotPrice: 0.2,
      beta: 1.2,
      targetCoverageRatio: 1,
      instrumentDelta: 0.5,
      contractSize: 100,
    });
    expect(ratio.status).toBe("ok");
    if (ratio.status === "ok") {
      expect(ratio.data.hedgeRatio).toBeCloseTo(2.4);
      expect(ratio.data.requiredUnits).toBeCloseTo(120_000);
    }

    const cost = calculateInsuranceCost({
      portfolioValue: 2000,
      netPremiumCost: 100,
      protectedFloorValue: 1700,
      expiryDays: 30,
    });
    expect(cost.status).toBe("ok");
    if (cost.status === "ok") {
      expect(cost.data.costPercent).toBeCloseTo(5);
      expect(cost.data.coveragePercent).toBeCloseTo(85);
    }

    const tracker = createPortfolioInsuranceTracker();
    const added = tracker.addStrategy({
      asset: "XLM",
      quantity: 10_000,
      spotPrice: 0.2,
      putStrikePrice: 0.18,
      putPremiumPerUnit: 0.01,
      expiryDays: 30,
    }, "xlm-hedge");
    expect(added.status).toBe("ok");

    // Spot drops from 0.20 to 0.12 (unhedged loss = $800, put worth $600 => hedgePnl = $500)
    const snap = tracker.recordSnapshot("xlm-hedge", {
      spotPrice: 0.12,
      hedgeMarkValue: 600,
    });
    expect(snap.status).toBe("ok");
    if (snap.status === "ok") {
      expect(snap.data.unhedgedPnl).toBeCloseTo(-800);
      expect(snap.data.hedgePnl).toBeCloseTo(500);
      expect(snap.data.effectivenessRatio).toBeCloseTo(0.625);
      expect(snap.data.effective).toBe(true);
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
