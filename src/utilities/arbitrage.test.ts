import { describe, it, expect, vi } from "vitest";
import {
  buildAtomicArbitrageTransaction,
  calculateArbitrageProfit,
  detectArbitrageTriangles,
  evaluateArbitrageLeg,
  executeAtomicArbitrage,
  findBestArbitrageRoute,
} from "./arbitrage";
import type { ArbitragePoolQuote } from "./arbitrage";

const PROFITABLE_QUOTES: ArbitragePoolQuote[] = [
  // 1 XLM -> 0.12 USDC (or 1 USDC -> 1/0.12 XLM)
  {
    pairId: "xlm_usdc_dex1",
    dexName: "SDEX",
    baseAsset: "XLM",
    quoteAsset: "USDC",
    bidPrice: 0.12,
    askPrice: 0.121,
    feeBps: 10,
  },
  // 1 USDC -> 1.01 EURC
  {
    pairId: "usdc_eurc_dex2",
    dexName: "Soroswap",
    baseAsset: "USDC",
    quoteAsset: "EURC",
    bidPrice: 1.01,
    askPrice: 1.02,
    feeBps: 10,
  },
  // 1 EURC -> 9.0 XLM (via EURC/XLM bid 9.0) -> 1000 * 0.12 * 1.01 * 9.0 ~ 1090.8 XLM
  {
    pairId: "eurc_xlm_dex3",
    dexName: "Phoenix",
    baseAsset: "EURC",
    quoteAsset: "XLM",
    bidPrice: 9.0,
    askPrice: 9.05,
    feeBps: 10,
  },
];

describe("arbitrage helpers (#1153)", () => {
  it("evaluates single swap legs in both directions and enforces liquidity", () => {
    const quote = PROFITABLE_QUOTES[0]!;
    const forward = evaluateArbitrageLeg(quote, "XLM", 1000);
    expect(forward.status).toBe("ok");
    if (forward.status === "ok") {
      expect(forward.data.toAsset).toBe("USDC");
      expect(forward.data.outputAmount).toBeCloseTo(120 * 0.999, 6);
    }

    const reverse = evaluateArbitrageLeg(quote, "USDC", 121);
    expect(reverse.status).toBe("ok");
    if (reverse.status === "ok") {
      expect(reverse.data.toAsset).toBe("XLM");
      expect(reverse.data.outputAmount).toBeCloseTo(1000 * 0.999, 6);
    }

    const lowLiq = evaluateArbitrageLeg(
      { ...quote, quoteReserve: 50 },
      "XLM",
      1000,
    );
    expect(lowLiq.status).toBe("error");
    expect(evaluateArbitrageLeg(quote, "BTC", 10).status).toBe("error");
  });

  it("detects profitable triangular arbitrage cycles and picks the best route", () => {
    const detected = detectArbitrageTriangles(PROFITABLE_QUOTES, {
      startAsset: "XLM",
      inputAmount: 1000,
      maxSlippageBps: 20,
      gasCostInStartAsset: 1,
    });
    expect(detected.status).toBe("ok");
    if (detected.status === "ok") {
      expect(detected.data.length).toBeGreaterThanOrEqual(1);
      const best = detected.data[0]!;
      expect(best.triangle.path).toEqual(["XLM", "USDC", "EURC", "XLM"]);
      expect(best.profit.netProfit).toBeGreaterThan(80);
      expect(best.profit.profitable).toBe(true);
    }

    const bestRes = findBestArbitrageRoute(PROFITABLE_QUOTES, {
      startAsset: "XLM",
      inputAmount: 1000,
    });
    expect(bestRes.status).toBe("ok");
    if (bestRes.status === "ok") {
      expect(bestRes.data).not.toBeNull();
    }

    // High minNetProfit filters out routes cleanly
    const filteredOut = findBestArbitrageRoute(PROFITABLE_QUOTES, {
      startAsset: "XLM",
      inputAmount: 1000,
      minNetProfit: 5000,
    });
    expect(filteredOut.status).toBe("ok");
    if (filteredOut.status === "ok") expect(filteredOut.data).toBeNull();
  });

  it("builds atomic 3-swap execution plans and executes arbitrage safely", async () => {
    const bestRes = findBestArbitrageRoute(PROFITABLE_QUOTES, {
      startAsset: "XLM",
      inputAmount: 1000,
      gasCostInStartAsset: 1,
    });
    expect(bestRes.status).toBe("ok");
    if (bestRes.status !== "ok" || !bestRes.data) return;
    const opportunity = bestRes.data;

    const planRes = buildAtomicArbitrageTransaction(opportunity, "GTRADER1", 50);
    expect(planRes.status).toBe("ok");
    if (planRes.status === "ok") {
      expect(planRes.data.atomic).toBe(true);
      expect(planRes.data.operations).toHaveLength(3);
      expect(planRes.data.minFinalOutput).toBeCloseTo(
        opportunity.profit.outputAmount * 0.995,
        6,
      );
    }

    const execRes = await executeAtomicArbitrage(opportunity, "GTRADER1", {
      maxSlippageBps: 50,
      simulate: vi.fn(async () => ({ ok: true, actualOutput: 1085 })),
      execute: vi.fn(async () => ({ txHash: "tx_arb_1", actualOutput: 1085 })),
    });
    expect(execRes.status).toBe("ok");
    if (execRes.status === "ok") {
      expect(execRes.data.executed).toBe(true);
      expect(execRes.data.txHash).toBe("tx_arb_1");
      expect(execRes.data.realizedProfit).toBeCloseTo(84, 6);
    }

    const simFail = await executeAtomicArbitrage(opportunity, "GTRADER1", {
      simulate: async () => ({ ok: false, reason: "Price moved" }),
      execute: async () => ({ txHash: "unused" }),
    });
    expect(simFail.status).toBe("error");

    const slippageFail = await executeAtomicArbitrage(opportunity, "GTRADER1", {
      maxSlippageBps: 50,
      simulate: async () => ({ ok: true, actualOutput: 900 }),
      execute: async () => ({ txHash: "unused" }),
    });
    expect(slippageFail.status).toBe("error");

    expect(calculateArbitrageProfit(100, 0).status).toBe("error");
    expect(buildAtomicArbitrageTransaction(opportunity, "").status).toBe("error");
  });
});
