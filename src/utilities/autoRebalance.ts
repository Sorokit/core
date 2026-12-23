/**
 * Portfolio Rebalancing Automation (#1161)
 *
 * Monitors current vs. target asset allocations, detects drift, calculates
 * rebalancing trades optimized to minimize fees and slippage, and executes
 * rebalancing atomically with rollback-safe batch semantics.
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface RebalanceAssetHolding {
  assetId: string;
  amount: number;
  price: number;
}

export interface TargetAllocation {
  assetId: string;
  /** Target weight as a fraction in [0, 1]. All targets must sum to 1.0. */
  targetWeight: number;
}

export interface AllocationDrift {
  assetId: string;
  currentAmount: number;
  currentValue: number;
  currentWeight: number;
  targetWeight: number;
  /** Signed weight difference (`currentWeight - targetWeight`). */
  drift: number;
  driftPercent: number;
  needsRebalance: boolean;
}

export interface DriftReport {
  totalValue: number;
  allocations: AllocationDrift[];
  maxAbsDrift: number;
  totalDrift: number;
  rebalanceRequired: boolean;
}

export interface RebalanceTrade {
  id: string;
  fromAsset: string;
  toAsset: string;
  sellAmount: number;
  buyAmount: number;
  estimatedValue: number;
  estimatedFee: number;
  estimatedSlippageBps: number;
  priority: number;
}

export interface RebalancePlan {
  driftReport: DriftReport;
  trades: RebalanceTrade[];
  totalTradeValue: number;
  totalEstimatedFees: number;
  totalEstimatedSlippage: number;
  projectedAllocations: Array<{ assetId: string; weight: number }>;
}

export interface AtomicRebalanceExecutionOutput {
  ok: boolean;
  txHash?: string | undefined;
  error?: string | undefined;
}

export type AtomicRebalanceExecutor = (
  trades: RebalanceTrade[],
  plan: RebalancePlan,
) => Promise<AtomicRebalanceExecutionOutput> | AtomicRebalanceExecutionOutput;

export interface RebalancePlanOptions {
  /** Minimum absolute weight drift to trigger rebalance. Default: 0.05 (5%). */
  driftThreshold?: number | undefined;
  /** Minimum trade value in quote currency to avoid dust trades. Default: 1. */
  minTradeValue?: number | undefined;
  /** Trading fee in basis points per trade. Default: 10. */
  feeBps?: number | undefined;
  /** Base slippage in basis points when liquidity depth is not specified. Default: 5. */
  baseSlippageBps?: number | undefined;
  /** Optional order-book depth by assetId (in quote value) to estimate price impact. */
  liquidityDepthByAsset?: Record<string, number> | undefined;
  /** Force generating trades even if drift is within threshold. Default: false. */
  force?: boolean | undefined;
}

export interface ExecuteRebalanceOptions extends RebalancePlanOptions {
  /** Optional atomic batch executor (e.g. multi-op Horizon transaction submitter). */
  executor?: AtomicRebalanceExecutor | undefined;
}

export interface RebalanceExecutionResult {
  executed: boolean;
  atomic: boolean;
  plan: RebalancePlan;
  txHash?: string | undefined;
  executedTrades: RebalanceTrade[];
  postHoldings: RebalanceAssetHolding[];
  timestamp: string;
}

export interface AutoRebalanceConfig extends ExecuteRebalanceOptions {
  targets: TargetAllocation[];
}

// ─── Validation Helpers ───────────────────────────────────────────────────────

function validateTargets(targets: TargetAllocation[]): string | null {
  if (!Array.isArray(targets) || targets.length === 0) {
    return "At least one target allocation is required";
  }
  const seen = new Set<string>();
  let sum = 0;
  for (const t of targets) {
    if (!t.assetId || !t.assetId.trim()) {
      return "Each target allocation must specify an assetId";
    }
    if (seen.has(t.assetId)) {
      return `Duplicate target allocation for ${t.assetId}`;
    }
    seen.add(t.assetId);
    if (!Number.isFinite(t.targetWeight) || t.targetWeight < 0 || t.targetWeight > 1) {
      return `Invalid targetWeight for ${t.assetId}; must be in [0, 1]`;
    }
    sum += t.targetWeight;
  }
  if (Math.abs(sum - 1) > 1e-4) {
    return `Target allocations must sum to 1.0 (received ${sum.toFixed(6)})`;
  }
  return null;
}

function validateHoldings(holdings: RebalanceAssetHolding[]): string | null {
  if (!Array.isArray(holdings)) {
    return "holdings must be an array";
  }
  for (const h of holdings) {
    if (!h.assetId || !h.assetId.trim()) {
      return "Each holding must specify an assetId";
    }
    if (!Number.isFinite(h.amount) || h.amount < 0) {
      return `Invalid holding amount for ${h.assetId}`;
    }
    if (!Number.isFinite(h.price) || h.price <= 0) {
      return `Invalid positive price for ${h.assetId}`;
    }
  }
  return null;
}

function estimateLegSlippageBps(
  fromAsset: string,
  toAsset: string,
  tradeValue: number,
  baseSlippageBps: number,
  depthMap?: Record<string, number>,
): number {
  if (!depthMap) return baseSlippageBps;
  const fromDepth = depthMap[fromAsset];
  const toDepth = depthMap[toAsset];
  const limitingDepth =
    fromDepth !== undefined && toDepth !== undefined
      ? Math.min(fromDepth, toDepth)
      : (fromDepth ?? toDepth);

  if (limitingDepth === undefined || limitingDepth <= 0) {
    return baseSlippageBps;
  }
  const impactBps = (tradeValue / limitingDepth) * 10_000;
  return baseSlippageBps + impactBps;
}

// ─── Core Functions ───────────────────────────────────────────────────────────

/**
 * Compare current portfolio holdings against target allocations and report drift.
 */
export function detectAllocationDrift(
  holdings: RebalanceAssetHolding[],
  targets: TargetAllocation[],
  driftThreshold = 0.05,
): SorokitResult<DriftReport> {
  const holdingsErr = validateHoldings(holdings);
  if (holdingsErr) return err(SorokitErrorCode.VALIDATION, holdingsErr);

  const targetsErr = validateTargets(targets);
  if (targetsErr) return err(SorokitErrorCode.VALIDATION, targetsErr);

  if (!Number.isFinite(driftThreshold) || driftThreshold < 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "driftThreshold must be a non-negative finite number",
    );
  }

  const holdingById = new Map<string, RebalanceAssetHolding>();
  let totalValue = 0;

  for (const h of holdings) {
    const existing = holdingById.get(h.assetId);
    const amount = (existing?.amount ?? 0) + h.amount;
    holdingById.set(h.assetId, { assetId: h.assetId, amount, price: h.price });
    totalValue += h.amount * h.price;
  }

  if (totalValue <= 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Total portfolio value must be positive to compute allocation drift",
    );
  }

  const allAssetIds = new Set<string>([
    ...holdingById.keys(),
    ...targets.map((t) => t.assetId),
  ]);
  const targetById = new Map<string, number>(
    targets.map((t) => [t.assetId, t.targetWeight]),
  );

  const allocations: AllocationDrift[] = [];
  let maxAbsDrift = 0;
  let totalDrift = 0;
  let rebalanceRequired = false;

  for (const assetId of allAssetIds) {
    const h = holdingById.get(assetId);
    const currentAmount = h?.amount ?? 0;
    const currentValue = h ? h.amount * h.price : 0;
    const currentWeight = currentValue / totalValue;
    const targetWeight = targetById.get(assetId) ?? 0;
    const drift = currentWeight - targetWeight;
    const absDrift = Math.abs(drift);
    const needsRebalance = absDrift > driftThreshold;

    if (absDrift > maxAbsDrift) maxAbsDrift = absDrift;
    totalDrift += absDrift;
    if (needsRebalance) rebalanceRequired = true;

    allocations.push({
      assetId,
      currentAmount,
      currentValue,
      currentWeight,
      targetWeight,
      drift,
      driftPercent: drift * 100,
      needsRebalance,
    });
  }

  allocations.sort((a, b) => Math.abs(b.drift) - Math.abs(a.drift));

  return ok({
    totalValue,
    allocations,
    maxAbsDrift,
    totalDrift: totalDrift / 2,
    rebalanceRequired,
  });
}

/**
 * Calculate rebalancing trades needed to reach target weights while minimizing
 * fees, dust legs, and estimated slippage.
 */
export function planRebalance(
  holdings: RebalanceAssetHolding[],
  targets: TargetAllocation[],
  options: RebalancePlanOptions = {},
): SorokitResult<RebalancePlan> {
  const driftThreshold = options.driftThreshold ?? 0.05;
  const minTradeValue = options.minTradeValue ?? 1;
  const feeBps = options.feeBps ?? 10;
  const baseSlippageBps = options.baseSlippageBps ?? 5;

  if (!Number.isFinite(minTradeValue) || minTradeValue < 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "minTradeValue must be non-negative",
    );
  }
  if (!Number.isFinite(feeBps) || feeBps < 0) {
    return err(SorokitErrorCode.VALIDATION, "feeBps must be non-negative");
  }
  if (!Number.isFinite(baseSlippageBps) || baseSlippageBps < 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      "baseSlippageBps must be non-negative",
    );
  }

  const driftRes = detectAllocationDrift(holdings, targets, driftThreshold);
  if (driftRes.status === "error") return driftRes;
  const driftReport = driftRes.data;

  const priceById = new Map<string, number>();
  for (const h of holdings) {
    priceById.set(h.assetId, h.price);
  }

  if (!driftReport.rebalanceRequired && !options.force) {
    return ok({
      driftReport,
      trades: [],
      totalTradeValue: 0,
      totalEstimatedFees: 0,
      totalEstimatedSlippage: 0,
      projectedAllocations: driftReport.allocations.map((a) => ({
        assetId: a.assetId,
        weight: a.currentWeight,
      })),
    });
  }

  interface Bucket {
    assetId: string;
    remainingValue: number;
    price: number;
    depth: number;
  }

  const sellers: Bucket[] = [];
  const buyers: Bucket[] = [];

  for (const alloc of driftReport.allocations) {
    const price = priceById.get(alloc.assetId);
    if (price === undefined || price <= 0) {
      if (alloc.targetWeight > 0 && alloc.currentValue === 0) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Missing price for target asset ${alloc.assetId} in holdings`,
        );
      }
      continue;
    }

    const targetValue = driftReport.totalValue * alloc.targetWeight;
    const delta = targetValue - alloc.currentValue;
    const depth =
      options.liquidityDepthByAsset?.[alloc.assetId] ?? Number.MAX_SAFE_INTEGER;

    if (delta < -minTradeValue) {
      sellers.push({
        assetId: alloc.assetId,
        remainingValue: Math.abs(delta),
        price,
        depth,
      });
    } else if (delta > minTradeValue) {
      buyers.push({
        assetId: alloc.assetId,
        remainingValue: delta,
        price,
        depth,
      });
    }
  }

  // Sort deepest / largest buckets first to pair efficiently with minimal splits.
  sellers.sort(
    (a, b) => b.depth - a.depth || b.remainingValue - a.remainingValue,
  );
  buyers.sort(
    (a, b) => b.depth - a.depth || b.remainingValue - a.remainingValue,
  );

  const trades: RebalanceTrade[] = [];
  let tradeIndex = 1;
  let totalTradeValue = 0;
  let totalEstimatedFees = 0;
  let totalEstimatedSlippage = 0;

  let sIdx = 0;
  let bIdx = 0;
  while (sIdx < sellers.length && bIdx < buyers.length) {
    const seller = sellers[sIdx]!;
    const buyer = buyers[bIdx]!;

    const legValue = Math.min(seller.remainingValue, buyer.remainingValue);
    if (legValue >= minTradeValue) {
      const slippageBps = estimateLegSlippageBps(
        seller.assetId,
        buyer.assetId,
        legValue,
        baseSlippageBps,
        options.liquidityDepthByAsset,
      );
      const fee = legValue * (feeBps / 10_000);
      const slippageCost = legValue * (slippageBps / 10_000);
      const sellAmount = legValue / seller.price;
      const buyAmount = legValue / buyer.price;

      trades.push({
        id: `rebal-${tradeIndex}`,
        fromAsset: seller.assetId,
        toAsset: buyer.assetId,
        sellAmount,
        buyAmount,
        estimatedValue: legValue,
        estimatedFee: fee,
        estimatedSlippageBps: slippageBps,
        priority: tradeIndex,
      });

      tradeIndex++;
      totalTradeValue += legValue;
      totalEstimatedFees += fee;
      totalEstimatedSlippage += slippageCost;
    }

    seller.remainingValue -= legValue;
    buyer.remainingValue -= legValue;

    if (seller.remainingValue < minTradeValue) sIdx++;
    if (buyer.remainingValue < minTradeValue) bIdx++;
  }

  // Project post-trade allocations
  const projectedValueById = new Map<string, number>();
  for (const alloc of driftReport.allocations) {
    projectedValueById.set(alloc.assetId, alloc.currentValue);
  }
  for (const trade of trades) {
    projectedValueById.set(
      trade.fromAsset,
      Math.max(0, (projectedValueById.get(trade.fromAsset) ?? 0) - trade.estimatedValue),
    );
    projectedValueById.set(
      trade.toAsset,
      (projectedValueById.get(trade.toAsset) ?? 0) + trade.estimatedValue,
    );
  }

  const projectedAllocations = [...projectedValueById.entries()].map(
    ([assetId, val]) => ({
      assetId,
      weight: driftReport.totalValue > 0 ? val / driftReport.totalValue : 0,
    }),
  );

  return ok({
    driftReport,
    trades,
    totalTradeValue,
    totalEstimatedFees,
    totalEstimatedSlippage,
    projectedAllocations,
  });
}

/**
 * Execute a portfolio rebalance atomically. If an `executor` is provided and fails
 * or throws, no partial updates are applied to the returned holdings.
 */
export async function executeAtomicRebalance(
  holdings: RebalanceAssetHolding[],
  targets: TargetAllocation[],
  options: ExecuteRebalanceOptions = {},
): Promise<SorokitResult<RebalanceExecutionResult>> {
  const planRes = planRebalance(holdings, targets, options);
  if (planRes.status === "error") return planRes;
  const plan = planRes.data;

  const cloneHoldings = holdings.map((h) => ({ ...h }));

  if (plan.trades.length === 0) {
    return ok({
      executed: false,
      atomic: true,
      plan,
      executedTrades: [],
      postHoldings: cloneHoldings,
      timestamp: new Date().toISOString(),
    });
  }

  let txHash: string | undefined;
  if (options.executor) {
    try {
      const execOut = await Promise.resolve(
        options.executor(plan.trades, plan),
      );
      if (!execOut || !execOut.ok) {
        return err(
          SorokitErrorCode.TX_SUBMIT_FAILED,
          `Atomic rebalance execution failed: ${execOut?.error ?? "executor rejected batch"}`,
        );
      }
      txHash = execOut.txHash;
    } catch (cause) {
      return err(
        SorokitErrorCode.TX_SUBMIT_FAILED,
        `Atomic rebalance execution threw: ${toMessage(cause)}`,
        cause,
      );
    }
  }

  // Apply all planned trades atomically to cloned holdings.
  const holdingMap = new Map<string, RebalanceAssetHolding>();
  for (const h of cloneHoldings) {
    holdingMap.set(h.assetId, h);
  }

  for (const trade of plan.trades) {
    const seller = holdingMap.get(trade.fromAsset);
    if (seller) {
      seller.amount = Math.max(0, seller.amount - trade.sellAmount);
    }
    const buyer = holdingMap.get(trade.toAsset);
    if (buyer) {
      buyer.amount += trade.buyAmount;
    }
  }

  return ok({
    executed: true,
    atomic: true,
    plan,
    ...(txHash !== undefined ? { txHash } : {}),
    executedTrades: plan.trades,
    postHoldings: [...holdingMap.values()],
    timestamp: new Date().toISOString(),
  });
}

// ─── Stateful Rebalancer Manager ──────────────────────────────────────────────

/**
 * Automated portfolio rebalancer managing target allocations, drift checks,
 * trade planning, and atomic execution history.
 */
export class PortfolioRebalancer {
  private _targets: TargetAllocation[];
  private readonly _options: ExecuteRebalanceOptions;
  private readonly _history: RebalanceExecutionResult[] = [];

  constructor(config: AutoRebalanceConfig) {
    const targetsErr = validateTargets(config.targets);
    if (targetsErr) {
      throw new RangeError(`PortfolioRebalancer: ${targetsErr}`);
    }
    this._targets = config.targets.map((t) => ({ ...t }));
    const { targets: _t, ...opts } = config;
    this._options = opts;
  }

  getTargets(): TargetAllocation[] {
    return this._targets.map((t) => ({ ...t }));
  }

  updateTargets(targets: TargetAllocation[]): SorokitResult<TargetAllocation[]> {
    const targetsErr = validateTargets(targets);
    if (targetsErr) {
      return err(SorokitErrorCode.VALIDATION, targetsErr);
    }
    this._targets = targets.map((t) => ({ ...t }));
    return ok(this.getTargets());
  }

  checkDrift(
    holdings: RebalanceAssetHolding[],
    driftThreshold?: number,
  ): SorokitResult<DriftReport> {
    return detectAllocationDrift(
      holdings,
      this._targets,
      driftThreshold ?? this._options.driftThreshold ?? 0.05,
    );
  }

  plan(
    holdings: RebalanceAssetHolding[],
    overrides: RebalancePlanOptions = {},
  ): SorokitResult<RebalancePlan> {
    return planRebalance(holdings, this._targets, {
      ...this._options,
      ...overrides,
    });
  }

  async rebalance(
    holdings: RebalanceAssetHolding[],
    overrides: ExecuteRebalanceOptions = {},
  ): Promise<SorokitResult<RebalanceExecutionResult>> {
    const res = await executeAtomicRebalance(holdings, this._targets, {
      ...this._options,
      ...overrides,
    });
    if (res.status === "ok" && res.data.executed) {
      this._history.push(res.data);
    }
    return res;
  }

  getHistory(): RebalanceExecutionResult[] {
    return [...this._history];
  }
}

/**
 * Factory helper to create a {@link PortfolioRebalancer}.
 */
export function createPortfolioRebalancer(
  config: AutoRebalanceConfig,
): PortfolioRebalancer {
  return new PortfolioRebalancer(config);
}
