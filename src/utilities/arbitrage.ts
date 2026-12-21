/**
 * Arbitrage Detection and Execution Helpers (#1153)
 *
 * Scans DEX pool/pair quotes to detect triangular arbitrage cycles,
 * calculates net profit after swap fees, slippage, and gas costs,
 * selects optimal routes, and executes atomic arbitrage transactions.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export const DEFAULT_ARBITRAGE_SLIPPAGE_BPS = 50;

export interface ArbitragePoolQuote {
  pairId: string;
  dexName: string;
  baseAsset: string;
  quoteAsset: string;
  /** Quote units received when selling 1 baseAsset. */
  bidPrice: number;
  /** Quote units required to buy 1 baseAsset. */
  askPrice: number;
  /** Optional pool fee in basis points (defaults to 0). */
  feeBps?: number | undefined;
  /** Optional available base reserve for liquidity checks. */
  baseReserve?: number | undefined;
  /** Optional available quote reserve for liquidity checks. */
  quoteReserve?: number | undefined;
}

export interface ArbitrageLeg {
  pairId: string;
  dexName: string;
  fromAsset: string;
  toAsset: string;
  effectiveRate: number;
  feeBps: number;
  inputAmount: number;
  outputAmount: number;
}

export interface ArbitrageTriangle {
  id: string;
  startAsset: string;
  path: [string, string, string, string];
  legs: [ArbitrageLeg, ArbitrageLeg, ArbitrageLeg];
  impliedRate: number;
  grossReturnRatio: number;
}

export interface ArbitrageProfitEstimate {
  inputAmount: number;
  outputAmount: number;
  grossProfit: number;
  feeCost: number;
  slippageCost: number;
  gasCostInStartAsset: number;
  netProfit: number;
  roiPercent: number;
  profitable: boolean;
}

export interface ArbitrageOpportunity {
  triangle: ArbitrageTriangle;
  profit: ArbitrageProfitEstimate;
}

export interface ArbitrageDetectOptions {
  startAsset: string;
  inputAmount: number;
  minNetProfit?: number | undefined;
  minRoiPercent?: number | undefined;
  maxSlippageBps?: number | undefined;
  gasCostInStartAsset?: number | undefined;
}

export interface ArbitrageSwapOperation {
  step: number;
  operation: "swap";
  pairId: string;
  dexName: string;
  fromAsset: string;
  toAsset: string;
  expectedInput: number;
  minOutput: number;
}

export interface ArbitrageExecutionPlan {
  opportunityId: string;
  account: string;
  startAsset: string;
  inputAmount: number;
  minFinalOutput: number;
  maxSlippageBps: number;
  atomic: true;
  operations: [ArbitrageSwapOperation, ArbitrageSwapOperation, ArbitrageSwapOperation];
  profitEstimate: ArbitrageProfitEstimate;
}

export interface ArbitrageExecutionOptions {
  maxSlippageBps?: number | undefined;
  minNetProfit?: number | undefined;
  simulate?: (
    plan: ArbitrageExecutionPlan,
  ) => Promise<{ ok: boolean; actualOutput?: number | undefined; reason?: string | undefined }>;
  execute: (
    plan: ArbitrageExecutionPlan,
  ) => Promise<{ txHash: string; actualOutput?: number | undefined }>;
}

export interface ArbitrageExecutionResult {
  executed: boolean;
  txHash?: string | undefined;
  plan: ArbitrageExecutionPlan;
  actualOutput?: number | undefined;
  realizedProfit?: number | undefined;
}

function isPositiveFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeAssetCode(asset: string): string {
  return asset.trim().toUpperCase();
}

function validateQuote(quote: ArbitragePoolQuote): string | null {
  if (!quote.pairId.trim()) return "pairId is required";
  if (!quote.dexName.trim()) return "dexName is required";
  const base = normalizeAssetCode(quote.baseAsset);
  const counter = normalizeAssetCode(quote.quoteAsset);
  if (!base || !counter) return "baseAsset and quoteAsset are required";
  if (base === counter) return "baseAsset and quoteAsset must be distinct";
  if (!isPositiveFinite(quote.bidPrice) || !isPositiveFinite(quote.askPrice)) {
    return "bidPrice and askPrice must be positive finite numbers";
  }
  const feeBps = quote.feeBps ?? 0;
  if (!isNonNegativeFinite(feeBps) || feeBps >= 10_000) {
    return "feeBps must be between 0 (inclusive) and 10000 (exclusive)";
  }
  if (quote.baseReserve !== undefined && !isNonNegativeFinite(quote.baseReserve)) {
    return "baseReserve must be a non-negative finite number";
  }
  if (quote.quoteReserve !== undefined && !isNonNegativeFinite(quote.quoteReserve)) {
    return "quoteReserve must be a non-negative finite number";
  }
  return null;
}

/**
 * Evaluate swapping `inputAmount` of `fromAsset` across a single DEX quote.
 */
export function evaluateArbitrageLeg(
  quote: ArbitragePoolQuote,
  fromAsset: string,
  inputAmount: number,
): SorokitResult<ArbitrageLeg> {
  const quoteErr = validateQuote(quote);
  if (quoteErr !== null) {
    return err(SorokitErrorCode.VALIDATION, quoteErr);
  }
  if (!isPositiveFinite(inputAmount)) {
    return err(SorokitErrorCode.VALIDATION, "inputAmount must be a positive finite number");
  }

  const from = normalizeAssetCode(fromAsset);
  const base = normalizeAssetCode(quote.baseAsset);
  const counter = normalizeAssetCode(quote.quoteAsset);
  const feeBps = quote.feeBps ?? 0;
  const feeFactor = 1 - feeBps / 10_000;

  let toAsset: string;
  let grossRate: number;
  let availableReserve: number | undefined;

  if (from === base) {
    toAsset = counter;
    grossRate = quote.bidPrice;
    availableReserve = quote.quoteReserve;
  } else if (from === counter) {
    toAsset = base;
    grossRate = 1 / quote.askPrice;
    availableReserve = quote.baseReserve;
  } else {
    return err(
      SorokitErrorCode.VALIDATION,
      `Asset "${fromAsset}" is not part of pair "${quote.pairId}" (${base}/${counter})`,
    );
  }

  const effectiveRate = grossRate * feeFactor;
  const outputAmount = inputAmount * effectiveRate;

  if (availableReserve !== undefined && outputAmount > availableReserve) {
    return err(
      SorokitErrorCode.ROUTER_INSUFFICIENT_LIQUIDITY,
      `Output (${outputAmount}) exceeds available ${toAsset} reserve (${availableReserve}) on ${quote.pairId}`,
    );
  }

  return ok({
    pairId: quote.pairId,
    dexName: quote.dexName,
    fromAsset: from,
    toAsset,
    effectiveRate,
    feeBps,
    inputAmount,
    outputAmount,
  });
}

/**
 * Calculate net arbitrage profit accounting for slippage, gas costs, and fee drag.
 */
export function calculateArbitrageProfit(
  outputAmount: number,
  inputAmount: number,
  options: {
    slippageBps?: number | undefined;
    gasCostInStartAsset?: number | undefined;
    feeCost?: number | undefined;
  } = {},
): SorokitResult<ArbitrageProfitEstimate> {
  if (!isPositiveFinite(inputAmount)) {
    return err(SorokitErrorCode.VALIDATION, "inputAmount must be a positive finite number");
  }
  if (!isNonNegativeFinite(outputAmount)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "outputAmount must be a non-negative finite number",
    );
  }
  const slippageBps = options.slippageBps ?? 0;
  const gasCostInStartAsset = options.gasCostInStartAsset ?? 0;
  const feeCost = options.feeCost ?? 0;

  if (!isNonNegativeFinite(slippageBps) || slippageBps > 5_000) {
    return err(SorokitErrorCode.VALIDATION, "slippageBps must be between 0 and 5000");
  }
  if (!isNonNegativeFinite(gasCostInStartAsset) || !isNonNegativeFinite(feeCost)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "gasCostInStartAsset and feeCost must be non-negative finite numbers",
    );
  }

  const grossProfit = outputAmount - inputAmount;
  const slippageCost = outputAmount * (slippageBps / 10_000);
  const netProfit = grossProfit - slippageCost - gasCostInStartAsset;
  const roiPercent = (netProfit / inputAmount) * 100;

  return ok({
    inputAmount,
    outputAmount,
    grossProfit,
    feeCost,
    slippageCost,
    gasCostInStartAsset,
    netProfit,
    roiPercent,
    profitable: netProfit > 0,
  });
}

interface GraphEdge {
  quote: ArbitragePoolQuote;
  from: string;
  to: string;
}

/**
 * Detect 3-hop triangular arbitrage opportunities starting and ending in `options.startAsset`,
 * sorted by `netProfit` descending.
 */
export function detectArbitrageTriangles(
  quotes: ArbitragePoolQuote[],
  options: ArbitrageDetectOptions,
): SorokitResult<ArbitrageOpportunity[]> {
  if (!Array.isArray(quotes)) {
    return err(SorokitErrorCode.VALIDATION, "quotes must be an array");
  }
  const startAsset = normalizeAssetCode(options.startAsset);
  if (!startAsset) {
    return err(SorokitErrorCode.VALIDATION, "startAsset is required");
  }
  if (!isPositiveFinite(options.inputAmount)) {
    return err(SorokitErrorCode.VALIDATION, "inputAmount must be a positive finite number");
  }

  const slippageBps = options.maxSlippageBps ?? 0;
  const gasCost = options.gasCostInStartAsset ?? 0;
  if (!isNonNegativeFinite(slippageBps) || slippageBps > 5_000) {
    return err(SorokitErrorCode.VALIDATION, "maxSlippageBps must be between 0 and 5000");
  }
  if (!isNonNegativeFinite(gasCost)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "gasCostInStartAsset must be a non-negative finite number",
    );
  }

  const edgesByFrom = new Map<string, GraphEdge[]>();
  for (const quote of quotes) {
    const qErr = validateQuote(quote);
    if (qErr !== null) {
      return err(SorokitErrorCode.VALIDATION, qErr);
    }
    const base = normalizeAssetCode(quote.baseAsset);
    const counter = normalizeAssetCode(quote.quoteAsset);

    const baseEdges = edgesByFrom.get(base) ?? [];
    baseEdges.push({ quote, from: base, to: counter });
    edgesByFrom.set(base, baseEdges);

    const counterEdges = edgesByFrom.get(counter) ?? [];
    counterEdges.push({ quote, from: counter, to: base });
    edgesByFrom.set(counter, counterEdges);
  }

  const opportunities: ArbitrageOpportunity[] = [];
  const seenCycles = new Set<string>();
  const firstHops = edgesByFrom.get(startAsset) ?? [];

  for (const edge1 of firstHops) {
    const assetB = edge1.to;
    if (assetB === startAsset) continue;
    const secondHops = edgesByFrom.get(assetB) ?? [];

    for (const edge2 of secondHops) {
      const assetC = edge2.to;
      if (assetC === startAsset || assetC === assetB) continue;
      if (edge2.quote.pairId === edge1.quote.pairId) continue;
      const thirdHops = edgesByFrom.get(assetC) ?? [];

      for (const edge3 of thirdHops) {
        if (edge3.to !== startAsset) continue;
        if (
          edge3.quote.pairId === edge1.quote.pairId ||
          edge3.quote.pairId === edge2.quote.pairId
        ) {
          continue;
        }

        const cycleId = `${edge1.quote.pairId}:${startAsset}->${assetB}|${edge2.quote.pairId}:${assetB}->${assetC}|${edge3.quote.pairId}:${assetC}->${startAsset}`;
        if (seenCycles.has(cycleId)) continue;
        seenCycles.add(cycleId);

        const leg1Res = evaluateArbitrageLeg(edge1.quote, startAsset, options.inputAmount);
        if (leg1Res.status === "error") continue;
        const leg2Res = evaluateArbitrageLeg(edge2.quote, assetB, leg1Res.data.outputAmount);
        if (leg2Res.status === "error") continue;
        const leg3Res = evaluateArbitrageLeg(edge3.quote, assetC, leg2Res.data.outputAmount);
        if (leg3Res.status === "error") continue;

        const leg1 = leg1Res.data;
        const leg2 = leg2Res.data;
        const leg3 = leg3Res.data;
        const impliedRate = leg1.effectiveRate * leg2.effectiveRate * leg3.effectiveRate;

        const noFeeRate1 =
          leg1.feeBps > 0 ? leg1.effectiveRate / (1 - leg1.feeBps / 10_000) : leg1.effectiveRate;
        const noFeeRate2 =
          leg2.feeBps > 0 ? leg2.effectiveRate / (1 - leg2.feeBps / 10_000) : leg2.effectiveRate;
        const noFeeRate3 =
          leg3.feeBps > 0 ? leg3.effectiveRate / (1 - leg3.feeBps / 10_000) : leg3.effectiveRate;
        const noFeeOutput = options.inputAmount * noFeeRate1 * noFeeRate2 * noFeeRate3;
        const feeCost = Math.max(0, noFeeOutput - leg3.outputAmount);

        const profitRes = calculateArbitrageProfit(leg3.outputAmount, options.inputAmount, {
          slippageBps,
          gasCostInStartAsset: gasCost,
          feeCost,
        });
        if (profitRes.status === "error") continue;

        const profit = profitRes.data;
        if (options.minNetProfit !== undefined) {
          if (profit.netProfit < options.minNetProfit) continue;
        } else if (profit.netProfit <= 0) {
          continue;
        }
        if (options.minRoiPercent !== undefined && profit.roiPercent < options.minRoiPercent) {
          continue;
        }

        opportunities.push({
          triangle: {
            id: cycleId,
            startAsset,
            path: [startAsset, assetB, assetC, startAsset],
            legs: [leg1, leg2, leg3],
            impliedRate,
            grossReturnRatio: leg3.outputAmount / options.inputAmount,
          },
          profit,
        });
      }
    }
  }

  opportunities.sort((a, b) => b.profit.netProfit - a.profit.netProfit);
  return ok(opportunities);
}

/**
 * Find the single highest-net-profit arbitrage triangle route, or null if none qualify.
 */
export function findBestArbitrageRoute(
  quotes: ArbitragePoolQuote[],
  options: ArbitrageDetectOptions,
): SorokitResult<ArbitrageOpportunity | null> {
  const detected = detectArbitrageTriangles(quotes, options);
  if (detected.status === "error") {
    return err(detected.error.code, detected.error.message);
  }
  return ok(detected.data[0] ?? null);
}

/**
 * Build an atomic 3-swap arbitrage transaction plan from a detected opportunity.
 */
export function buildAtomicArbitrageTransaction(
  opportunity: ArbitrageOpportunity,
  account: string,
  maxSlippageBps = DEFAULT_ARBITRAGE_SLIPPAGE_BPS,
): SorokitResult<ArbitrageExecutionPlan> {
  if (!account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account address is required");
  }
  if (!isNonNegativeFinite(maxSlippageBps) || maxSlippageBps > 5_000) {
    return err(SorokitErrorCode.VALIDATION, "maxSlippageBps must be between 0 and 5000");
  }

  const [leg1, leg2, leg3] = opportunity.triangle.legs;
  const slippageFactor = 1 - maxSlippageBps / 10_000;
  const legSlippageFactor = Math.pow(slippageFactor, 1 / 3);

  const operations: [
    ArbitrageSwapOperation,
    ArbitrageSwapOperation,
    ArbitrageSwapOperation,
  ] = [
    {
      step: 0,
      operation: "swap",
      pairId: leg1.pairId,
      dexName: leg1.dexName,
      fromAsset: leg1.fromAsset,
      toAsset: leg1.toAsset,
      expectedInput: leg1.inputAmount,
      minOutput: leg1.outputAmount * legSlippageFactor,
    },
    {
      step: 1,
      operation: "swap",
      pairId: leg2.pairId,
      dexName: leg2.dexName,
      fromAsset: leg2.fromAsset,
      toAsset: leg2.toAsset,
      expectedInput: leg2.inputAmount,
      minOutput: leg2.outputAmount * legSlippageFactor,
    },
    {
      step: 2,
      operation: "swap",
      pairId: leg3.pairId,
      dexName: leg3.dexName,
      fromAsset: leg3.fromAsset,
      toAsset: leg3.toAsset,
      expectedInput: leg3.inputAmount,
      minOutput: leg3.outputAmount * slippageFactor,
    },
  ];

  return ok({
    opportunityId: opportunity.triangle.id,
    account,
    startAsset: opportunity.triangle.startAsset,
    inputAmount: opportunity.profit.inputAmount,
    minFinalOutput: opportunity.profit.outputAmount * slippageFactor,
    maxSlippageBps,
    atomic: true,
    operations,
    profitEstimate: { ...opportunity.profit },
  });
}

/**
 * Build, validate, optionally simulate, and execute an atomic triangular arbitrage transaction.
 */
export async function executeAtomicArbitrage(
  opportunity: ArbitrageOpportunity,
  account: string,
  options: ArbitrageExecutionOptions,
): Promise<SorokitResult<ArbitrageExecutionResult>> {
  const planRes = buildAtomicArbitrageTransaction(
    opportunity,
    account,
    options.maxSlippageBps ?? DEFAULT_ARBITRAGE_SLIPPAGE_BPS,
  );
  if (planRes.status === "error") {
    return err(planRes.error.code, planRes.error.message);
  }
  const plan = planRes.data;

  const minNetProfit = options.minNetProfit ?? 0;
  if (plan.profitEstimate.netProfit < minNetProfit) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Estimated net profit (${plan.profitEstimate.netProfit}) is below threshold (${minNetProfit})`,
    );
  }

  if (options.simulate) {
    try {
      const sim = await options.simulate(plan);
      if (!sim.ok) {
        return err(
          SorokitErrorCode.TX_SIMULATE_FAILED,
          sim.reason ?? "Arbitrage simulation failed",
        );
      }
      if (sim.actualOutput !== undefined && sim.actualOutput < plan.minFinalOutput) {
        return err(
          SorokitErrorCode.ROUTER_SLIPPAGE_EXCEEDED,
          `Simulated output (${sim.actualOutput}) is below minFinalOutput (${plan.minFinalOutput})`,
        );
      }
    } catch (cause) {
      return err(
        SorokitErrorCode.TX_SIMULATE_FAILED,
        cause instanceof Error ? cause.message : "Arbitrage simulation failed",
        cause,
      );
    }
  }

  try {
    const exec = await options.execute(plan);
    const actualOutput = exec.actualOutput ?? plan.profitEstimate.outputAmount;
    const realizedProfit =
      actualOutput - plan.inputAmount - plan.profitEstimate.gasCostInStartAsset;
    return ok({
      executed: true,
      txHash: exec.txHash,
      plan,
      actualOutput,
      realizedProfit,
    });
  } catch (cause) {
    return err(
      SorokitErrorCode.TX_SUBMIT_FAILED,
      cause instanceof Error ? cause.message : "Arbitrage execution failed",
      cause,
    );
  }
}
