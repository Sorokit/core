/**
 * Portfolio Insurance Helpers (#1158)
 *
 * Constructs protective put and collar hedging strategies, computes
 * delta/beta-adjusted hedge ratios, calculates hedge cost and coverage,
 * and evaluates hedge effectiveness over time.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type ProtectiveStrategyKind = "protective_put" | "collar" | "synthetic_put";

export interface OptionLeg {
  type: "call" | "put";
  side: "long" | "short";
  strikePrice: number;
  premiumPerUnit: number;
  contracts: number;
  delta?: number | undefined;
}

export interface ProtectivePutInput {
  asset: string;
  quantity: number;
  spotPrice: number;
  putStrikePrice: number;
  putPremiumPerUnit: number;
  expiryDays: number;
  /** Optional option delta magnitude (0..1), defaults to 0.5. */
  putDelta?: number | undefined;
}

export interface ProtectivePutStrategy {
  asset: string;
  quantity: number;
  spotPrice: number;
  putStrikePrice: number;
  putPremiumPerUnit: number;
  totalPremiumCost: number;
  costPercentOfPortfolio: number;
  portfolioValue: number;
  floorValue: number;
  maxLoss: number;
  maxLossPercent: number;
  breakevenPrice: number;
  coverageRatio: number;
  annualizedCostPercent: number;
  legs: OptionLeg[];
}

export interface ProtectiveStrategyInput {
  strategyKind: ProtectiveStrategyKind;
  asset: string;
  quantity: number;
  spotPrice: number;
  putStrikePrice: number;
  putPremiumPerUnit: number;
  callStrikePrice?: number | undefined;
  callPremiumPerUnit?: number | undefined;
  expiryDays: number;
}

export interface ProtectiveStrategy {
  strategyKind: ProtectiveStrategyKind;
  asset: string;
  quantity: number;
  spotPrice: number;
  netCost: number;
  floorValue: number;
  ceilingValue?: number | undefined;
  maxLoss: number;
  coverageRatio: number;
  annualizedCostPercent: number;
  legs: OptionLeg[];
}

export interface HedgeRatioInput {
  portfolioValue: number;
  spotPrice: number;
  /** Portfolio beta relative to hedging instrument (defaults to 1). */
  beta?: number | undefined;
  /** Target protection ratio in (0, 1], defaults to 1 (100% hedged). */
  targetCoverageRatio?: number | undefined;
  /** Hedge instrument delta magnitude in (0, 1], defaults to 1. */
  instrumentDelta?: number | undefined;
  /** Underlying units per contract (defaults to 1). */
  contractSize?: number | undefined;
}

export interface HedgeRatioResult {
  hedgeRatio: number;
  requiredUnits: number;
  requiredContracts: number;
  notionalCovered: number;
  effectiveCoverageRatio: number;
}

export interface InsuranceCostInput {
  portfolioValue: number;
  netPremiumCost: number;
  protectedFloorValue: number;
  expiryDays: number;
}

export interface InsuranceCostBreakdown {
  netPremiumCost: number;
  costPercent: number;
  annualizedCostPercent: number;
  protectedFloorValue: number;
  coveragePercent: number;
  maxUncoveredLoss: number;
}

export interface HedgeSnapshotInput {
  timestamp?: number | undefined;
  spotPrice: number;
  hedgeMarkValue: number;
}

export interface HedgeEffectivenessReport {
  positionId: string;
  entryPortfolioValue: number;
  currentSpotValue: number;
  unhedgedPnl: number;
  hedgePnl: number;
  netHedgedPnl: number;
  downsideMitigated: number;
  /** Offset ratio: hedge gain divided by portfolio loss when spot drops. */
  effectivenessRatio: number;
  effective: boolean;
  timestamp: number;
}

export interface TrackedInsurancePosition {
  id: string;
  strategy: ProtectivePutStrategy;
  history: HedgeEffectivenessReport[];
}

function isPositiveFinite(n: number): boolean {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function isNonNegativeFinite(n: number): boolean {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

/**
 * Construct a standard protective put strategy (long underlying + long put).
 */
export function constructProtectivePut(
  input: ProtectivePutInput,
): SorokitResult<ProtectivePutStrategy> {
  if (!input.asset.trim()) {
    return err(SorokitErrorCode.VALIDATION, "asset is required");
  }
  if (!isPositiveFinite(input.quantity) || !isPositiveFinite(input.spotPrice)) {
    return err(SorokitErrorCode.VALIDATION, "quantity and spotPrice must be positive finite numbers");
  }
  if (!isPositiveFinite(input.putStrikePrice) || !isNonNegativeFinite(input.putPremiumPerUnit)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "putStrikePrice must be positive and putPremiumPerUnit must be non-negative",
    );
  }
  if (!isPositiveFinite(input.expiryDays)) {
    return err(SorokitErrorCode.VALIDATION, "expiryDays must be a positive finite number");
  }

  const portfolioValue = input.quantity * input.spotPrice;
  const totalPremiumCost = input.quantity * input.putPremiumPerUnit;
  const floorValue = input.quantity * input.putStrikePrice - totalPremiumCost;
  const maxLoss = Math.max(0, portfolioValue - floorValue);
  const maxLossPercent = portfolioValue > 0 ? (maxLoss / portfolioValue) * 100 : 0;
  const costPercentOfPortfolio = portfolioValue > 0 ? (totalPremiumCost / portfolioValue) * 100 : 0;
  const annualizedCostPercent = costPercentOfPortfolio * (365 / input.expiryDays);
  const coverageRatio = input.spotPrice > 0 ? input.putStrikePrice / input.spotPrice : 0;
  const breakevenPrice = input.spotPrice + input.putPremiumPerUnit;

  return ok({
    asset: input.asset.trim().toUpperCase(),
    quantity: input.quantity,
    spotPrice: input.spotPrice,
    putStrikePrice: input.putStrikePrice,
    putPremiumPerUnit: input.putPremiumPerUnit,
    totalPremiumCost,
    costPercentOfPortfolio,
    portfolioValue,
    floorValue,
    maxLoss,
    maxLossPercent,
    breakevenPrice,
    coverageRatio,
    annualizedCostPercent,
    legs: [
      {
        type: "put",
        side: "long",
        strikePrice: input.putStrikePrice,
        premiumPerUnit: input.putPremiumPerUnit,
        contracts: input.quantity,
        delta: -(input.putDelta ?? 0.5),
      },
    ],
  });
}

/**
 * Construct a protective strategy: protective put, collar (long put + short call),
 * or synthetic protective structure (long call + short put).
 */
export function constructProtectiveStrategy(
  input: ProtectiveStrategyInput,
): SorokitResult<ProtectiveStrategy> {
  if (!input.asset.trim()) {
    return err(SorokitErrorCode.VALIDATION, "asset is required");
  }
  if (!isPositiveFinite(input.quantity) || !isPositiveFinite(input.spotPrice)) {
    return err(SorokitErrorCode.VALIDATION, "quantity and spotPrice must be positive finite numbers");
  }
  if (!isPositiveFinite(input.putStrikePrice) || !isNonNegativeFinite(input.putPremiumPerUnit)) {
    return err(SorokitErrorCode.VALIDATION, "Invalid put strike or premium");
  }
  if (!isPositiveFinite(input.expiryDays)) {
    return err(SorokitErrorCode.VALIDATION, "expiryDays must be a positive finite number");
  }

  const asset = input.asset.trim().toUpperCase();
  const portfolioValue = input.quantity * input.spotPrice;

  if (input.strategyKind === "protective_put") {
    const base = constructProtectivePut({
      asset,
      quantity: input.quantity,
      spotPrice: input.spotPrice,
      putStrikePrice: input.putStrikePrice,
      putPremiumPerUnit: input.putPremiumPerUnit,
      expiryDays: input.expiryDays,
    });
    if (base.status === "error") return err(base.error.code, base.error.message);
    return ok({
      strategyKind: "protective_put",
      asset,
      quantity: input.quantity,
      spotPrice: input.spotPrice,
      netCost: base.data.totalPremiumCost,
      floorValue: base.data.floorValue,
      maxLoss: base.data.maxLoss,
      coverageRatio: base.data.coverageRatio,
      annualizedCostPercent: base.data.annualizedCostPercent,
      legs: base.data.legs,
    });
  }

  if (input.callStrikePrice === undefined || !isPositiveFinite(input.callStrikePrice)) {
    return err(
      SorokitErrorCode.VALIDATION,
      `callStrikePrice is required for strategyKind "${input.strategyKind}"`,
    );
  }
  const callPremium = input.callPremiumPerUnit ?? 0;
  if (!isNonNegativeFinite(callPremium)) {
    return err(SorokitErrorCode.VALIDATION, "callPremiumPerUnit must be non-negative");
  }

  if (input.strategyKind === "collar") {
    const netCost = input.quantity * (input.putPremiumPerUnit - callPremium);
    const floorValue = input.quantity * input.putStrikePrice - netCost;
    const ceilingValue = input.quantity * input.callStrikePrice - netCost;
    const maxLoss = Math.max(0, portfolioValue - floorValue);
    const annualizedCostPercent = (netCost / portfolioValue) * 100 * (365 / input.expiryDays);

    return ok({
      strategyKind: "collar",
      asset,
      quantity: input.quantity,
      spotPrice: input.spotPrice,
      netCost,
      floorValue,
      ceilingValue,
      maxLoss,
      coverageRatio: input.putStrikePrice / input.spotPrice,
      annualizedCostPercent,
      legs: [
        {
          type: "put",
          side: "long",
          strikePrice: input.putStrikePrice,
          premiumPerUnit: input.putPremiumPerUnit,
          contracts: input.quantity,
        },
        {
          type: "call",
          side: "short",
          strikePrice: input.callStrikePrice,
          premiumPerUnit: callPremium,
          contracts: input.quantity,
        },
      ],
    });
  }

  // synthetic_put: buy call + short put
  const netCost = input.quantity * (callPremium - input.putPremiumPerUnit);
  const floorValue = input.quantity * input.putStrikePrice - netCost;
  const maxLoss = Math.max(0, portfolioValue - floorValue);
  const annualizedCostPercent = (netCost / portfolioValue) * 100 * (365 / input.expiryDays);

  return ok({
    strategyKind: "synthetic_put",
    asset,
    quantity: input.quantity,
    spotPrice: input.spotPrice,
    netCost,
    floorValue,
    maxLoss,
    coverageRatio: input.putStrikePrice / input.spotPrice,
    annualizedCostPercent,
    legs: [
      {
        type: "call",
        side: "long",
        strikePrice: input.callStrikePrice,
        premiumPerUnit: callPremium,
        contracts: input.quantity,
      },
      {
        type: "put",
        side: "short",
        strikePrice: input.putStrikePrice,
        premiumPerUnit: input.putPremiumPerUnit,
        contracts: input.quantity,
      },
    ],
  });
}

/**
 * Calculate beta- and delta-adjusted hedge ratio and required contracts.
 */
export function calculateHedgeRatio(
  input: HedgeRatioInput,
): SorokitResult<HedgeRatioResult> {
  if (!isPositiveFinite(input.portfolioValue) || !isPositiveFinite(input.spotPrice)) {
    return err(SorokitErrorCode.VALIDATION, "portfolioValue and spotPrice must be positive finite numbers");
  }
  const beta = input.beta ?? 1;
  const targetCoverageRatio = input.targetCoverageRatio ?? 1;
  const instrumentDelta = Math.abs(input.instrumentDelta ?? 1);
  const contractSize = input.contractSize ?? 1;

  if (!isPositiveFinite(beta) || !isPositiveFinite(targetCoverageRatio) || targetCoverageRatio > 2) {
    return err(SorokitErrorCode.VALIDATION, "beta must be positive and targetCoverageRatio in (0, 2]");
  }
  if (!isPositiveFinite(instrumentDelta) || instrumentDelta > 1) {
    return err(SorokitErrorCode.VALIDATION, "instrumentDelta magnitude must be in (0, 1]");
  }
  if (!isPositiveFinite(contractSize)) {
    return err(SorokitErrorCode.VALIDATION, "contractSize must be a positive finite number");
  }

  const hedgeRatio = (beta * targetCoverageRatio) / instrumentDelta;
  const baseUnits = input.portfolioValue / input.spotPrice;
  const requiredUnits = baseUnits * hedgeRatio;
  const requiredContracts = requiredUnits / contractSize;
  const notionalCovered = requiredUnits * input.spotPrice * instrumentDelta;
  const effectiveCoverageRatio = notionalCovered / input.portfolioValue;

  return ok({
    hedgeRatio,
    requiredUnits,
    requiredContracts,
    notionalCovered,
    effectiveCoverageRatio,
  });
}

/**
 * Compute cost and coverage percentages for an insurance position.
 */
export function calculateInsuranceCost(
  input: InsuranceCostInput,
): SorokitResult<InsuranceCostBreakdown> {
  if (!isPositiveFinite(input.portfolioValue) || !isPositiveFinite(input.expiryDays)) {
    return err(SorokitErrorCode.VALIDATION, "portfolioValue and expiryDays must be positive finite numbers");
  }
  if (!Number.isFinite(input.netPremiumCost) || !isNonNegativeFinite(input.protectedFloorValue)) {
    return err(SorokitErrorCode.VALIDATION, "Invalid netPremiumCost or protectedFloorValue");
  }

  const costPercent = (input.netPremiumCost / input.portfolioValue) * 100;
  const annualizedCostPercent = costPercent * (365 / input.expiryDays);
  const coveragePercent = Math.min(100, (input.protectedFloorValue / input.portfolioValue) * 100);
  const maxUncoveredLoss = Math.max(0, input.portfolioValue - input.protectedFloorValue);

  return ok({
    netPremiumCost: input.netPremiumCost,
    costPercent,
    annualizedCostPercent,
    protectedFloorValue: input.protectedFloorValue,
    coveragePercent,
    maxUncoveredLoss,
  });
}

/**
 * Evaluate hedge effectiveness at a given market snapshot.
 */
export function evaluateHedgeEffectiveness(
  positionId: string,
  strategy: ProtectivePutStrategy,
  snapshot: HedgeSnapshotInput,
): SorokitResult<HedgeEffectivenessReport> {
  if (!isPositiveFinite(snapshot.spotPrice) || !isNonNegativeFinite(snapshot.hedgeMarkValue)) {
    return err(SorokitErrorCode.VALIDATION, "spotPrice must be positive and hedgeMarkValue non-negative");
  }

  const currentSpotValue = strategy.quantity * snapshot.spotPrice;
  const unhedgedPnl = currentSpotValue - strategy.portfolioValue;
  const hedgePnl = snapshot.hedgeMarkValue - strategy.totalPremiumCost;
  const netHedgedPnl = unhedgedPnl + hedgePnl;
  const downsideMitigated = unhedgedPnl < 0 ? Math.max(0, netHedgedPnl - unhedgedPnl) : 0;

  let effectivenessRatio = 1;
  if (unhedgedPnl < 0) {
    effectivenessRatio = Math.max(0, hedgePnl / Math.abs(unhedgedPnl));
  }

  return ok({
    positionId,
    entryPortfolioValue: strategy.portfolioValue,
    currentSpotValue,
    unhedgedPnl,
    hedgePnl,
    netHedgedPnl,
    downsideMitigated,
    effectivenessRatio,
    effective: unhedgedPnl >= 0 ? true : effectivenessRatio >= 0.5,
    timestamp: snapshot.timestamp ?? Date.now(),
  });
}

/**
 * Tracks insured portfolio positions and hedge effectiveness over time.
 */
export class PortfolioInsuranceTracker {
  private readonly positions = new Map<string, TrackedInsurancePosition>();
  private seq = 0;

  addStrategy(
    input: ProtectivePutInput,
    customId?: string,
  ): SorokitResult<TrackedInsurancePosition> {
    const built = constructProtectivePut(input);
    if (built.status === "error") {
      return err(built.error.code, built.error.message);
    }

    this.seq += 1;
    const id = customId?.trim() || `ins_${this.seq}`;
    const position: TrackedInsurancePosition = {
      id,
      strategy: built.data,
      history: [],
    };
    this.positions.set(id, position);
    return ok({ id: position.id, strategy: position.strategy, history: [] });
  }

  recordSnapshot(
    positionId: string,
    snapshot: HedgeSnapshotInput,
  ): SorokitResult<HedgeEffectivenessReport> {
    const pos = this.positions.get(positionId);
    if (!pos) {
      return err(SorokitErrorCode.VALIDATION, `Insured position "${positionId}" not found`);
    }

    const report = evaluateHedgeEffectiveness(positionId, pos.strategy, snapshot);
    if (report.status === "error") {
      return err(report.error.code, report.error.message);
    }

    pos.history.push(report.data);
    return ok({ ...report.data });
  }

  getHistory(positionId: string): HedgeEffectivenessReport[] {
    const pos = this.positions.get(positionId);
    return pos ? pos.history.map((h) => ({ ...h })) : [];
  }

  listPositions(): TrackedInsurancePosition[] {
    return Array.from(this.positions.values()).map((p) => ({
      id: p.id,
      strategy: p.strategy,
      history: p.history.map((h) => ({ ...h })),
    }));
  }
}

export function createPortfolioInsuranceTracker(): PortfolioInsuranceTracker {
  return new PortfolioInsuranceTracker();
}
