import { describe, expect, it, vi } from "vitest";
import { createDcaStrategy, compareDcaToLumpSum } from "../utilities/dca";
import { createProfitTakingStrategy } from "../utilities/profitTaking";
import { createTrailingStopStrategy } from "../utilities/trailingStop";
import { analyzeSentiment, calculateCompositeSentiment, calculateSentimentPriceCorrelation, fetchAndAnalyzeSentiment } from "../utilities/sentimentAnalysis";

describe("DCA strategy (#1162)", () => {
  it("executes installments and calculates cost basis and performance", async () => {
    const execute = vi.fn();
    const strategy = createDcaStrategy({ asset: "XLM", totalAmount: 300, installments: 3, intervalMs: 1000, execute });
    expect((await strategy.executeDue(0, () => 10)).status).toBe("ok");
    expect((await strategy.executeDue(500, () => 20)).data).toBeNull();
    expect((await strategy.executeDue(1000, () => 20)).status).toBe("ok");
    await strategy.executeDue(2000, () => 30);
    expect(strategy.getCostBasis().quantity).toBeCloseTo(18.3333333);
    expect(strategy.getCostBasis().averageCost).toBeCloseTo(16.3636364);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(strategy.getPerformance(20).data?.profit).toBeCloseTo(66.6666667);
  });
  it("compares DCA with a lump sum at the first purchase price", () => {
    const result = compareDcaToLumpSum(300, [
      { asset: "XLM", amount: 100, price: 10, quantity: 10, timestamp: 0 },
      { asset: "XLM", amount: 100, price: 20, quantity: 5, timestamp: 1 },
      { asset: "XLM", amount: 100, price: 30, quantity: 3.333333333, timestamp: 2 },
    ], 20);
    expect(result.dcaOutperformedLumpSum).toBe(false);
    expect(result.lumpSumQuantity).toBe(30);
  });
});

describe("profit taking (#1163)", () => {
  it("executes targets at or above target price and records gains", async () => {
    const executor = vi.fn();
    const strategy = createProfitTakingStrategy({ targets: [{ id: "p1", asset: "XLM", quantity: 10, entryPrice: 1, targetPrice: 1.5 }], executor });
    const result = await strategy.checkPrices(() => 1.5);
    expect(result.status).toBe("ok");
    expect(result.data).toHaveLength(1);
    expect(result.data?.[0]?.realizedGain).toBe(5);
    expect(strategy.getRealizedGain()).toBe(5);
    expect(executor).toHaveBeenCalledOnce();
  });
});

describe("trailing stops (#1165)", () => {
  it("raises the stop with new highs and executes on a retracement", async () => {
    const executor = vi.fn();
    const strategy = createTrailingStopStrategy({ positions: [{ id: "t1", asset: "XLM", quantity: 10, entryPrice: 100, trailDistance: 5 }], executor });
    await strategy.checkPrices(() => 120);
    expect(strategy.getPositions()[0]?.stopPrice).toBe(115);
    const result = await strategy.checkPrices(() => 114);
    expect(result.data?.[0]?.realizedGain).toBe(140);
    expect(executor).toHaveBeenCalledOnce();
  });
});

describe("sentiment analysis (#1168)", () => {
  it("scores and aggregates multiple sources", async () => {
    expect(analyzeSentiment("bullish growth and strong rally", "news").score).toBeGreaterThan(0);
    const summary = calculateCompositeSentiment([analyzeSentiment("bullish", "news"), analyzeSentiment("bearish crash", "social")]);
    expect(summary.sourceCount).toBe(2);
    const fetched = await fetchAndAnalyzeSentiment([{ name: "news", fetch: () => ["positive growth", "strong rally"] }]);
    expect(fetched.label).toBe("positive");
    expect(calculateSentimentPriceCorrelation([{ sentiment: -1, priceChange: -0.1 }, { sentiment: 1, priceChange: 0.1 }])).toBeCloseTo(1);
  });
});
