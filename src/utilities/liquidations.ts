/**
 * Liquidation Helpers (#1154)
 *
 * Monitors collateral ratios and LTV for liquidation risk, identifies
 * liquidatable positions, estimates liquidation profit, builds safe
 * repay + seize transaction plans, and tracks liquidation history.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type LiquidationRiskLevel = "healthy" | "warning" | "at_risk" | "liquidatable";

export interface CollateralPosition {
  positionId: string;
  account: string;
  collateralAsset: string;
  debtAsset: string;
  collateralAmount: number;
  collateralPriceUsd: number;
  debtAmount: number;
  debtPriceUsd: number;
  /** Maximum loan-to-value ratio before liquidation (e.g. 0.8 = 80%). */
  liquidationThreshold: number;
  /** Optional warning LTV threshold (defaults to 0.9 * liquidationThreshold). */
  warningThreshold?: number | undefined;
  /** Fraction of debt eligible to be repaid in one liquidation (e.g. 0.5). */
  closeFactor?: number | undefined;
  /** Liquidation bonus awarded to the liquidator (e.g. 0.05 = 5%). */
  liquidationBonus?: number | undefined;
}

export interface PositionRiskAssessment {
  positionId: string;
  account: string;
  collateralValueUsd: number;
  debtValueUsd: number;
  ltv: number;
  collateralRatio: number;
  healthFactor: number;
  liquidationThreshold: number;
  riskLevel: LiquidationRiskLevel;
  isLiquidatable: boolean;
  /** Approximate collateral price drop (%) that would trigger liquidation. */
  bufferPercent: number;
}

export interface LiquidationOpportunity {
  assessment: PositionRiskAssessment;
  maxRepayDebtAmount: number;
  maxRepayValueUsd: number;
  expectedSeizeCollateralAmount: number;
  expectedSeizeValueUsd: number;
  grossProfitUsd: number;
  liquidationBonus: number;
}

export interface LiquidationProfitOptions {
  /** Debt amount to repay; defaults to max close-factor repayable debt. */
  repayDebtAmount?: number | undefined;
  /** Estimated transaction / gas cost in USD. Defaults to 0. */
  txFeeUsd?: number | undefined;
  /** Estimated swap / price slippage in basis points. Defaults to 0. */
  slippageBps?: number | undefined;
}

export interface LiquidationProfitEstimate {
  repayDebtAmount: number;
  repayValueUsd: number;
  seizeCollateralAmount: number;
  seizeValueUsd: number;
  grossProfitUsd: number;
  slippageCostUsd: number;
  txFeeUsd: number;
  netProfitUsd: number;
  roiPercent: number;
  profitable: boolean;
}

export interface LiquidationTxParams {
  position: CollateralPosition;
  liquidator: string;
  protocolContractId?: string | undefined;
  repayDebtAmount?: number | undefined;
  minSeizeCollateralAmount?: number | undefined;
  maxSlippageBps?: number | undefined;
  txFeeUsd?: number | undefined;
  minNetProfitUsd?: number | undefined;
  memo?: string | undefined;
}

export interface LiquidationOperationDescriptor {
  kind: "repay_debt" | "seize_collateral" | "protocol_liquidate";
  asset: string;
  amount: string;
  from: string;
  to: string;
  contractId?: string | undefined;
}

export interface LiquidationTransactionPlan {
  positionId: string;
  borrower: string;
  liquidator: string;
  repayAsset: string;
  repayAmount: number;
  seizeAsset: string;
  expectedSeizeAmount: number;
  minSeizeAmount: number;
  maxSlippageBps: number;
  profitEstimate: LiquidationProfitEstimate;
  operations: LiquidationOperationDescriptor[];
  safeToExecute: boolean;
  warnings: string[];
  memo?: string | undefined;
}

export interface LiquidationExecutionOptions {
  minNetProfitUsd?: number | undefined;
  maxSlippageBps?: number | undefined;
  txFeeUsd?: number | undefined;
  simulate?: (plan: LiquidationTransactionPlan) => Promise<{ ok: boolean; reason?: string | undefined }>;
  execute?: (plan: LiquidationTransactionPlan) => Promise<{ txHash: string; actualProfitUsd?: number | undefined }>;
}

export interface LiquidationExecutionResult {
  executed: boolean;
  txHash?: string | undefined;
  plan: LiquidationTransactionPlan;
  record?: LiquidationRecord | undefined;
}

export interface LiquidationRecord {
  id: string;
  positionId: string;
  borrower: string;
  liquidator: string;
  collateralAsset: string;
  debtAsset: string;
  repayAmount: number;
  seizeAmount: number;
  netProfitUsd: number;
  status: "executed" | "skipped" | "failed";
  txHash?: string | undefined;
  reason?: string | undefined;
  timestamp: number;
}

export interface LiquidationHistoryFilter {
  positionId?: string | undefined;
  liquidator?: string | undefined;
  status?: LiquidationRecord["status"] | undefined;
  sinceTimestamp?: number | undefined;
}

export interface LiquidationStats {
  totalAttempts: number;
  executedCount: number;
  skippedCount: number;
  failedCount: number;
  totalNetProfitUsd: number;
  averageNetProfitUsd: number;
}

const DEFAULT_CLOSE_FACTOR = 0.5;
const DEFAULT_LIQUIDATION_BONUS = 0.05;
const DEFAULT_MAX_SLIPPAGE_BPS = 100;

function isValidPositiveNumber(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isValidNonNegativeNumber(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validatePosition(position: CollateralPosition): string | null {
  if (!position.positionId.trim()) return "positionId is required";
  if (!position.account.trim()) return "account is required";
  if (!position.collateralAsset.trim()) return "collateralAsset is required";
  if (!position.debtAsset.trim()) return "debtAsset is required";
  if (!isValidNonNegativeNumber(position.collateralAmount)) {
    return "collateralAmount must be a finite non-negative number";
  }
  if (!isValidPositiveNumber(position.collateralPriceUsd)) {
    return "collateralPriceUsd must be a finite positive number";
  }
  if (!isValidNonNegativeNumber(position.debtAmount)) {
    return "debtAmount must be a finite non-negative number";
  }
  if (!isValidPositiveNumber(position.debtPriceUsd)) {
    return "debtPriceUsd must be a finite positive number";
  }
  if (
    !Number.isFinite(position.liquidationThreshold) ||
    position.liquidationThreshold <= 0 ||
    position.liquidationThreshold > 1
  ) {
    return "liquidationThreshold must be between 0 (exclusive) and 1 (inclusive)";
  }
  if (
    position.closeFactor !== undefined &&
    (!Number.isFinite(position.closeFactor) || position.closeFactor <= 0 || position.closeFactor > 1)
  ) {
    return "closeFactor must be between 0 (exclusive) and 1 (inclusive)";
  }
  if (
    position.liquidationBonus !== undefined &&
    (!Number.isFinite(position.liquidationBonus) || position.liquidationBonus < 0)
  ) {
    return "liquidationBonus must be a non-negative finite number";
  }
  return null;
}

/**
 * Calculate Loan-to-Value (LTV) ratio: debtValue / collateralValue.
 * Returns Infinity when collateralValue is 0 and debtValue > 0, or 0 when debtValue is 0.
 */
export function calculateLtv(collateralValueUsd: number, debtValueUsd: number): number {
  if (debtValueUsd <= 0) return 0;
  if (collateralValueUsd <= 0) return Number.POSITIVE_INFINITY;
  return debtValueUsd / collateralValueUsd;
}

/**
 * Calculate health factor: (collateralValue * liquidationThreshold) / debtValue.
 * Values below 1.0 indicate the position is eligible for liquidation.
 */
export function calculateHealthFactor(
  collateralValueUsd: number,
  debtValueUsd: number,
  liquidationThreshold: number,
): number {
  if (debtValueUsd <= 0) return Number.POSITIVE_INFINITY;
  if (collateralValueUsd <= 0 || liquidationThreshold <= 0) return 0;
  return (collateralValueUsd * liquidationThreshold) / debtValueUsd;
}

/**
 * Assess liquidation risk for a single collateralized position.
 */
export function evaluatePositionRisk(
  position: CollateralPosition,
): SorokitResult<PositionRiskAssessment> {
  const validationError = validatePosition(position);
  if (validationError !== null) {
    return err(SorokitErrorCode.VALIDATION, validationError);
  }

  const collateralValueUsd = position.collateralAmount * position.collateralPriceUsd;
  const debtValueUsd = position.debtAmount * position.debtPriceUsd;
  const ltv = calculateLtv(collateralValueUsd, debtValueUsd);
  const collateralRatio = debtValueUsd > 0 ? collateralValueUsd / debtValueUsd : Number.POSITIVE_INFINITY;
  const healthFactor = calculateHealthFactor(
    collateralValueUsd,
    debtValueUsd,
    position.liquidationThreshold,
  );
  const warningThreshold = position.warningThreshold ?? position.liquidationThreshold * 0.9;
  const isLiquidatable = debtValueUsd > 0 && healthFactor < 1;

  let riskLevel: LiquidationRiskLevel = "healthy";
  if (isLiquidatable) {
    riskLevel = "liquidatable";
  } else if (ltv >= position.liquidationThreshold * 0.95) {
    riskLevel = "at_risk";
  } else if (ltv >= warningThreshold) {
    riskLevel = "warning";
  }

  const bufferPercent =
    debtValueUsd <= 0
      ? 100
      : healthFactor <= 1
        ? 0
        : (1 - 1 / healthFactor) * 100;

  return ok({
    positionId: position.positionId,
    account: position.account,
    collateralValueUsd,
    debtValueUsd,
    ltv,
    collateralRatio,
    healthFactor,
    liquidationThreshold: position.liquidationThreshold,
    riskLevel,
    isLiquidatable,
    bufferPercent,
  });
}

/**
 * Calculate expected liquidation profit including close factor, bonus, slippage, and fees.
 */
export function calculateLiquidationProfit(
  position: CollateralPosition,
  options: LiquidationProfitOptions = {},
): SorokitResult<LiquidationProfitEstimate> {
  const validationError = validatePosition(position);
  if (validationError !== null) {
    return err(SorokitErrorCode.VALIDATION, validationError);
  }

  const closeFactor = position.closeFactor ?? DEFAULT_CLOSE_FACTOR;
  const bonus = position.liquidationBonus ?? DEFAULT_LIQUIDATION_BONUS;
  const maxRepayDebt = position.debtAmount * closeFactor;
  const requestedRepay = options.repayDebtAmount ?? maxRepayDebt;

  if (!isValidPositiveNumber(requestedRepay)) {
    return err(SorokitErrorCode.VALIDATION, "repayDebtAmount must be a positive finite number");
  }

  const repayDebtAmount = Math.min(requestedRepay, maxRepayDebt);
  const repayValueUsd = repayDebtAmount * position.debtPriceUsd;
  const rawSeizeValueUsd = repayValueUsd * (1 + bonus);
  const maxCollateralValueUsd = position.collateralAmount * position.collateralPriceUsd;
  const seizeValueUsd = Math.min(rawSeizeValueUsd, maxCollateralValueUsd);
  const seizeCollateralAmount = seizeValueUsd / position.collateralPriceUsd;

  const slippageBps = options.slippageBps ?? 0;
  const txFeeUsd = options.txFeeUsd ?? 0;
  if (!isValidNonNegativeNumber(slippageBps) || !isValidNonNegativeNumber(txFeeUsd)) {
    return err(SorokitErrorCode.VALIDATION, "slippageBps and txFeeUsd must be non-negative finite numbers");
  }

  const grossProfitUsd = seizeValueUsd - repayValueUsd;
  const slippageCostUsd = seizeValueUsd * (slippageBps / 10_000);
  const netProfitUsd = grossProfitUsd - slippageCostUsd - txFeeUsd;
  const roiPercent = repayValueUsd > 0 ? (netProfitUsd / repayValueUsd) * 100 : 0;

  return ok({
    repayDebtAmount,
    repayValueUsd,
    seizeCollateralAmount,
    seizeValueUsd,
    grossProfitUsd,
    slippageCostUsd,
    txFeeUsd,
    netProfitUsd,
    roiPercent,
    profitable: netProfitUsd > 0,
  });
}

/**
 * Scan a list of positions and return actionable liquidation opportunities sorted by profit descending.
 */
export function findLiquidatablePositions(
  positions: CollateralPosition[],
  minGrossProfitUsd = 0,
): SorokitResult<LiquidationOpportunity[]> {
  if (!Array.isArray(positions)) {
    return err(SorokitErrorCode.VALIDATION, "positions must be an array");
  }
  if (!isValidNonNegativeNumber(minGrossProfitUsd)) {
    return err(SorokitErrorCode.VALIDATION, "minGrossProfitUsd must be a non-negative finite number");
  }

  const opportunities: LiquidationOpportunity[] = [];
  for (const pos of positions) {
    const riskResult = evaluatePositionRisk(pos);
    if (riskResult.status === "error") {
      return err(riskResult.error.code, riskResult.error.message);
    }
    if (!riskResult.data.isLiquidatable) continue;

    const profitResult = calculateLiquidationProfit(pos);
    if (profitResult.status === "error") {
      return err(profitResult.error.code, profitResult.error.message);
    }

    if (profitResult.data.grossProfitUsd >= minGrossProfitUsd) {
      opportunities.push({
        assessment: riskResult.data,
        maxRepayDebtAmount: profitResult.data.repayDebtAmount,
        maxRepayValueUsd: profitResult.data.repayValueUsd,
        expectedSeizeCollateralAmount: profitResult.data.seizeCollateralAmount,
        expectedSeizeValueUsd: profitResult.data.seizeValueUsd,
        grossProfitUsd: profitResult.data.grossProfitUsd,
        liquidationBonus: pos.liquidationBonus ?? DEFAULT_LIQUIDATION_BONUS,
      });
    }
  }

  opportunities.sort((a, b) => b.grossProfitUsd - a.grossProfitUsd);
  return ok(opportunities);
}

/**
 * Build a safe seize + repay liquidation transaction plan.
 */
export function buildLiquidationTransaction(
  params: LiquidationTxParams,
): SorokitResult<LiquidationTransactionPlan> {
  if (!params.liquidator.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "liquidator address is required");
  }

  const riskResult = evaluatePositionRisk(params.position);
  if (riskResult.status === "error") {
    return err(riskResult.error.code, riskResult.error.message);
  }
  if (!riskResult.data.isLiquidatable) {
    return err(
      SorokitErrorCode.VALIDATION,
      `Position "${params.position.positionId}" is healthy (healthFactor=${riskResult.data.healthFactor.toFixed(4)}) and cannot be liquidated`,
    );
  }

  const maxSlippageBps = params.maxSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS;
  if (!isValidNonNegativeNumber(maxSlippageBps) || maxSlippageBps > 5_000) {
    return err(SorokitErrorCode.VALIDATION, "maxSlippageBps must be between 0 and 5000");
  }

  const profitResult = calculateLiquidationProfit(params.position, {
    repayDebtAmount: params.repayDebtAmount,
    txFeeUsd: params.txFeeUsd ?? 0,
    slippageBps: maxSlippageBps,
  });
  if (profitResult.status === "error") {
    return err(profitResult.error.code, profitResult.error.message);
  }

  const profit = profitResult.data;
  const minSeizeAmount =
    params.minSeizeCollateralAmount ??
    profit.seizeCollateralAmount * (1 - maxSlippageBps / 10_000);

  const warnings: string[] = [];
  const minNetProfitUsd = params.minNetProfitUsd ?? 0;
  if (profit.netProfitUsd < minNetProfitUsd) {
    warnings.push(
      `Net profit ($${profit.netProfitUsd.toFixed(4)}) is below minimum threshold ($${minNetProfitUsd.toFixed(4)})`,
    );
  }
  if (profit.seizeCollateralAmount < minSeizeAmount) {
    warnings.push("Expected seize amount is below minSeizeCollateralAmount");
  }

  const target = params.protocolContractId ?? params.position.account;
  const operations: LiquidationOperationDescriptor[] = [
    {
      kind: "repay_debt",
      asset: params.position.debtAsset,
      amount: profit.repayDebtAmount.toFixed(7),
      from: params.liquidator,
      to: target,
      ...(params.protocolContractId !== undefined ? { contractId: params.protocolContractId } : {}),
    },
    {
      kind: "seize_collateral",
      asset: params.position.collateralAsset,
      amount: profit.seizeCollateralAmount.toFixed(7),
      from: params.position.account,
      to: params.liquidator,
      ...(params.protocolContractId !== undefined ? { contractId: params.protocolContractId } : {}),
    },
  ];

  const plan: LiquidationTransactionPlan = {
    positionId: params.position.positionId,
    borrower: params.position.account,
    liquidator: params.liquidator,
    repayAsset: params.position.debtAsset,
    repayAmount: profit.repayDebtAmount,
    seizeAsset: params.position.collateralAsset,
    expectedSeizeAmount: profit.seizeCollateralAmount,
    minSeizeAmount,
    maxSlippageBps,
    profitEstimate: profit,
    operations,
    safeToExecute: warnings.length === 0 && profit.profitable,
    warnings,
    ...(params.memo !== undefined ? { memo: params.memo } : {}),
  };

  return ok(plan);
}

/**
 * Tracks liquidation execution history and aggregate profit statistics.
 */
export class LiquidationTracker {
  private records: LiquidationRecord[] = [];
  private sequence = 0;

  recordLiquidation(
    entry: Omit<LiquidationRecord, "id" | "timestamp"> & { timestamp?: number | undefined },
  ): LiquidationRecord {
    this.sequence += 1;
    const record: LiquidationRecord = {
      id: `liq_${this.sequence}`,
      positionId: entry.positionId,
      borrower: entry.borrower,
      liquidator: entry.liquidator,
      collateralAsset: entry.collateralAsset,
      debtAsset: entry.debtAsset,
      repayAmount: entry.repayAmount,
      seizeAmount: entry.seizeAmount,
      netProfitUsd: entry.netProfitUsd,
      status: entry.status,
      timestamp: entry.timestamp ?? Date.now(),
      ...(entry.txHash !== undefined ? { txHash: entry.txHash } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    };
    this.records.push(record);
    return { ...record };
  }

  getHistory(filter?: LiquidationHistoryFilter): LiquidationRecord[] {
    return this.records
      .filter((r) => {
        if (filter?.positionId !== undefined && r.positionId !== filter.positionId) return false;
        if (filter?.liquidator !== undefined && r.liquidator !== filter.liquidator) return false;
        if (filter?.status !== undefined && r.status !== filter.status) return false;
        if (filter?.sinceTimestamp !== undefined && r.timestamp < filter.sinceTimestamp) return false;
        return true;
      })
      .map((r) => ({ ...r }));
  }

  getStats(): LiquidationStats {
    let executedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let totalNetProfitUsd = 0;

    for (const r of this.records) {
      if (r.status === "executed") {
        executedCount += 1;
        totalNetProfitUsd += r.netProfitUsd;
      } else if (r.status === "skipped") {
        skippedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    return {
      totalAttempts: this.records.length,
      executedCount,
      skippedCount,
      failedCount,
      totalNetProfitUsd,
      averageNetProfitUsd: executedCount > 0 ? totalNetProfitUsd / executedCount : 0,
    };
  }

  clearHistory(): void {
    this.records = [];
  }
}

export function createLiquidationTracker(): LiquidationTracker {
  return new LiquidationTracker();
}

/**
 * Safely build, simulate, and optionally execute a liquidation without reverting on-chain.
 */
export async function executeLiquidationSafely(
  params: LiquidationTxParams,
  options: LiquidationExecutionOptions = {},
  tracker?: LiquidationTracker,
): Promise<SorokitResult<LiquidationExecutionResult>> {
  const planResult = buildLiquidationTransaction({
    ...params,
    minNetProfitUsd: options.minNetProfitUsd ?? params.minNetProfitUsd,
    maxSlippageBps: options.maxSlippageBps ?? params.maxSlippageBps,
    txFeeUsd: options.txFeeUsd ?? params.txFeeUsd,
  });

  if (planResult.status === "error") {
    return err(planResult.error.code, planResult.error.message);
  }

  const plan = planResult.data;
  if (!plan.safeToExecute) {
    const reason = plan.warnings.join("; ") || "Liquidation is not profitable";
    const record = tracker?.recordLiquidation({
      positionId: plan.positionId,
      borrower: plan.borrower,
      liquidator: plan.liquidator,
      collateralAsset: plan.seizeAsset,
      debtAsset: plan.repayAsset,
      repayAmount: plan.repayAmount,
      seizeAmount: plan.expectedSeizeAmount,
      netProfitUsd: plan.profitEstimate.netProfitUsd,
      status: "skipped",
      reason,
    });
    return ok({
      executed: false,
      plan,
      ...(record !== undefined ? { record } : {}),
    });
  }

  if (options.simulate) {
    try {
      const sim = await options.simulate(plan);
      if (!sim.ok) {
        const reason = sim.reason ?? "Pre-execution simulation failed";
        const record = tracker?.recordLiquidation({
          positionId: plan.positionId,
          borrower: plan.borrower,
          liquidator: plan.liquidator,
          collateralAsset: plan.seizeAsset,
          debtAsset: plan.repayAsset,
          repayAmount: plan.repayAmount,
          seizeAmount: plan.expectedSeizeAmount,
          netProfitUsd: plan.profitEstimate.netProfitUsd,
          status: "skipped",
          reason,
        });
        return ok({
          executed: false,
          plan,
          ...(record !== undefined ? { record } : {}),
        });
      }
    } catch (cause) {
      return err(
        SorokitErrorCode.TX_SIMULATE_FAILED,
        cause instanceof Error ? cause.message : "Simulation failed",
        cause,
      );
    }
  }

  if (!options.execute) {
    return ok({ executed: false, plan });
  }

  try {
    const execResult = await options.execute(plan);
    const actualProfit = execResult.actualProfitUsd ?? plan.profitEstimate.netProfitUsd;
    const record = tracker?.recordLiquidation({
      positionId: plan.positionId,
      borrower: plan.borrower,
      liquidator: plan.liquidator,
      collateralAsset: plan.seizeAsset,
      debtAsset: plan.repayAsset,
      repayAmount: plan.repayAmount,
      seizeAmount: plan.expectedSeizeAmount,
      netProfitUsd: actualProfit,
      status: "executed",
      txHash: execResult.txHash,
    });
    return ok({
      executed: true,
      txHash: execResult.txHash,
      plan,
      ...(record !== undefined ? { record } : {}),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : "Execution failed";
    tracker?.recordLiquidation({
      positionId: plan.positionId,
      borrower: plan.borrower,
      liquidator: plan.liquidator,
      collateralAsset: plan.seizeAsset,
      debtAsset: plan.repayAsset,
      repayAmount: plan.repayAmount,
      seizeAmount: plan.expectedSeizeAmount,
      netProfitUsd: 0,
      status: "failed",
      reason,
    });
    return err(SorokitErrorCode.TX_SUBMIT_FAILED, reason, cause);
  }
}
