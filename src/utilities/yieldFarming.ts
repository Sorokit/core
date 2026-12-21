/**
 * Yield Farming Helpers (#1150)
 *
 * Composes multi-step yield farming transaction sequences (enter, harvest &
 * compound, exit), computes compounded APY and net returns, queries pool APY
 * data, and tracks farming positions and accrued/harvested rewards.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export const DEFAULT_FARM_COMPOUNDING_PERIODS = 365;
export const DEFAULT_ESTIMATED_STEP_GAS_XLM = 0.001;

export interface FarmAsset {
  code: string;
  issuer?: string | undefined;
  contractId?: string | undefined;
}

export interface YieldFarmPool {
  farmId: string;
  poolContractId: string;
  lpToken: FarmAsset;
  rewardTokens: FarmAsset[];
  baseAprPercent: number;
  rewardAprPercent: number;
  tvlUsd: number;
  compoundingPeriodsPerYear?: number | undefined;
  depositFeeBps?: number | undefined;
  withdrawalFeeBps?: number | undefined;
}

export interface YieldFarmDataProvider {
  getPoolApyData(farmId: string): Promise<{
    baseAprPercent: number;
    rewardAprPercent: number;
    tvlUsd: number;
  }>;
}

export type FarmOperationKind =
  | "approve_token"
  | "add_liquidity"
  | "deposit_lp"
  | "harvest_rewards"
  | "swap_rewards"
  | "withdraw_lp"
  | "remove_liquidity";

export interface YieldFarmStep {
  stepIndex: number;
  operation: FarmOperationKind;
  contractId: string;
  method: string;
  asset: FarmAsset;
  amount: string;
  description: string;
  dependsOn?: number[] | undefined;
}

export interface YieldFarmSequence {
  sequenceId: string;
  action: "enter" | "harvest_and_compound" | "exit";
  farmId: string;
  account: string;
  steps: YieldFarmStep[];
  estimatedGasFeeXlm: number;
  warnings: string[];
}

export interface YieldApyBreakdown {
  farmId: string;
  baseAprPercent: number;
  rewardAprPercent: number;
  totalAprPercent: number;
  effectiveApyPercent: number;
  compoundingPeriodsPerYear: number;
  dailyYieldPercent: number;
}

export interface YieldReturnsEstimate {
  principalUsd: number;
  grossReturnUsd: number;
  netReturnUsd: number;
  feesUsd: number;
  totalValueUsd: number;
  roiPercent: number;
  effectiveApyPercent: number;
  durationDays: number;
}

export interface FarmingPosition {
  positionId: string;
  farmId: string;
  account: string;
  lpAmount: number;
  principalUsd: number;
  accruedRewards: Record<string, number>;
  harvestedRewards: Record<string, number>;
  enteredAt: number;
  lastHarvestAt: number;
  status: "active" | "exited";
}

export interface FarmingPositionFilter {
  account?: string | undefined;
  farmId?: string | undefined;
  status?: FarmingPosition["status"] | undefined;
}

export interface EnterFarmParams {
  account: string;
  pool: YieldFarmPool;
  lpAmount: number;
  addLiquidity?: {
    routerContractId: string;
    tokenA: FarmAsset;
    tokenB: FarmAsset;
    amountA: number;
    amountB: number;
  } | undefined;
  sequenceId?: string | undefined;
}

export interface CompoundFarmParams {
  account: string;
  pool: YieldFarmPool;
  rewardAsset: FarmAsset;
  rewardAmount: number;
  routerContractId?: string | undefined;
  lpPoolContractId?: string | undefined;
  sequenceId?: string | undefined;
}

export interface ExitFarmParams {
  account: string;
  pool: YieldFarmPool;
  lpAmount: number;
  harvestFirst?: boolean | undefined;
  unwrapLp?: boolean | undefined;
  routerContractId?: string | undefined;
  sequenceId?: string | undefined;
}

export interface EstimateYieldReturnsParams {
  farmId: string;
  principalUsd: number;
  baseAprPercent: number;
  rewardAprPercent: number;
  durationDays: number;
  compoundingPeriodsPerYear?: number | undefined;
  depositFeeBps?: number | undefined;
  withdrawalFeeBps?: number | undefined;
}

function isPositiveFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validateFarmPool(pool: YieldFarmPool): string | null {
  if (!pool.farmId.trim()) return "farmId is required";
  if (!pool.poolContractId.trim()) return "poolContractId is required";
  if (!pool.lpToken.code.trim()) return "lpToken.code is required";
  if (!isNonNegativeFinite(pool.baseAprPercent) || !isNonNegativeFinite(pool.rewardAprPercent)) {
    return "baseAprPercent and rewardAprPercent must be non-negative finite numbers";
  }
  if (!isNonNegativeFinite(pool.tvlUsd)) {
    return "tvlUsd must be a non-negative finite number";
  }
  return null;
}

/**
 * Calculate total APR, compounded APY, and daily yield for a yield farm.
 */
export function calculateYieldFarmApy(
  pool: Pick<
    YieldFarmPool,
    "farmId" | "baseAprPercent" | "rewardAprPercent" | "compoundingPeriodsPerYear"
  >,
): SorokitResult<YieldApyBreakdown> {
  if (!pool.farmId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "farmId is required");
  }
  if (!isNonNegativeFinite(pool.baseAprPercent) || !isNonNegativeFinite(pool.rewardAprPercent)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "baseAprPercent and rewardAprPercent must be non-negative finite numbers",
    );
  }
  const compoundingPeriodsPerYear =
    pool.compoundingPeriodsPerYear ?? DEFAULT_FARM_COMPOUNDING_PERIODS;
  if (!Number.isInteger(compoundingPeriodsPerYear) || compoundingPeriodsPerYear < 1) {
    return err(
      SorokitErrorCode.VALIDATION,
      "compoundingPeriodsPerYear must be a positive integer",
    );
  }

  const totalAprPercent = pool.baseAprPercent + pool.rewardAprPercent;
  const totalAprDecimal = totalAprPercent / 100;
  const effectiveApyPercent =
    totalAprDecimal === 0
      ? 0
      : (Math.pow(1 + totalAprDecimal / compoundingPeriodsPerYear, compoundingPeriodsPerYear) - 1) * 100;

  return ok({
    farmId: pool.farmId,
    baseAprPercent: pool.baseAprPercent,
    rewardAprPercent: pool.rewardAprPercent,
    totalAprPercent,
    effectiveApyPercent,
    compoundingPeriodsPerYear,
    dailyYieldPercent: totalAprPercent / 365,
  });
}

/**
 * Estimate gross and net returns for a farming position over `durationDays`,
 * accounting for compounding and optional deposit/withdrawal fees.
 */
export function calculateYieldReturns(
  params: EstimateYieldReturnsParams,
): SorokitResult<YieldReturnsEstimate> {
  if (!isPositiveFinite(params.principalUsd)) {
    return err(SorokitErrorCode.VALIDATION, "principalUsd must be a positive finite number");
  }
  if (!isNonNegativeFinite(params.durationDays)) {
    return err(SorokitErrorCode.VALIDATION, "durationDays must be a non-negative finite number");
  }

  const depositFeeBps = params.depositFeeBps ?? 0;
  const withdrawalFeeBps = params.withdrawalFeeBps ?? 0;
  if (
    !isNonNegativeFinite(depositFeeBps) ||
    depositFeeBps > 10_000 ||
    !isNonNegativeFinite(withdrawalFeeBps) ||
    withdrawalFeeBps > 10_000
  ) {
    return err(SorokitErrorCode.VALIDATION, "Fee bps must be between 0 and 10000");
  }

  const apyRes = calculateYieldFarmApy({
    farmId: params.farmId,
    baseAprPercent: params.baseAprPercent,
    rewardAprPercent: params.rewardAprPercent,
    compoundingPeriodsPerYear: params.compoundingPeriodsPerYear,
  });
  if (apyRes.status === "error") {
    return err(apyRes.error.code, apyRes.error.message);
  }

  const depositFeeUsd = params.principalUsd * (depositFeeBps / 10_000);
  const effectivePrincipal = params.principalUsd - depositFeeUsd;
  const yearFraction = params.durationDays / 365;
  const grossEndValue =
    effectivePrincipal * Math.pow(1 + apyRes.data.effectiveApyPercent / 100, yearFraction);
  const withdrawalFeeUsd = grossEndValue * (withdrawalFeeBps / 10_000);
  const totalValueUsd = grossEndValue - withdrawalFeeUsd;
  const feesUsd = depositFeeUsd + withdrawalFeeUsd;
  const grossReturnUsd = grossEndValue - effectivePrincipal;
  const netReturnUsd = totalValueUsd - params.principalUsd;

  return ok({
    principalUsd: params.principalUsd,
    grossReturnUsd,
    netReturnUsd,
    feesUsd,
    totalValueUsd,
    roiPercent: (netReturnUsd / params.principalUsd) * 100,
    effectiveApyPercent: apyRes.data.effectiveApyPercent,
    durationDays: params.durationDays,
  });
}

/**
 * Query a yield farm data provider for APR/TVL data and return APY breakdown.
 */
export async function fetchPoolApyData(
  farmId: string,
  provider: YieldFarmDataProvider,
  compoundingPeriodsPerYear = DEFAULT_FARM_COMPOUNDING_PERIODS,
): Promise<SorokitResult<YieldApyBreakdown>> {
  if (!farmId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "farmId is required");
  }
  try {
    const raw = await provider.getPoolApyData(farmId);
    return calculateYieldFarmApy({
      farmId,
      baseAprPercent: raw.baseAprPercent,
      rewardAprPercent: raw.rewardAprPercent,
      compoundingPeriodsPerYear,
    });
  } catch (cause) {
    return err(
      SorokitErrorCode.CONTRACT_READ_FAILED,
      cause instanceof Error ? cause.message : "Failed to fetch pool APY data",
      cause,
    );
  }
}

/**
 * Build a multi-step sequence to enter a yield farm (approve -> optional add liquidity -> deposit LP).
 */
export function buildEnterFarmSequence(
  params: EnterFarmParams,
): SorokitResult<YieldFarmSequence> {
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  const poolErr = validateFarmPool(params.pool);
  if (poolErr !== null) {
    return err(SorokitErrorCode.VALIDATION, poolErr);
  }
  if (!isPositiveFinite(params.lpAmount)) {
    return err(SorokitErrorCode.VALIDATION, "lpAmount must be a positive finite number");
  }

  const steps: YieldFarmStep[] = [];
  const warnings: string[] = [];

  if (params.addLiquidity) {
    const liq = params.addLiquidity;
    if (
      !liq.routerContractId.trim() ||
      !liq.tokenA.code.trim() ||
      !liq.tokenB.code.trim() ||
      !isPositiveFinite(liq.amountA) ||
      !isPositiveFinite(liq.amountB)
    ) {
      return err(SorokitErrorCode.VALIDATION, "Invalid addLiquidity parameters");
    }
    steps.push({
      stepIndex: 0,
      operation: "approve_token",
      contractId: liq.tokenA.contractId ?? liq.routerContractId,
      method: "approve",
      asset: liq.tokenA,
      amount: liq.amountA.toFixed(7),
      description: `Approve ${liq.amountA} ${liq.tokenA.code} for liquidity router`,
    });
    steps.push({
      stepIndex: 1,
      operation: "approve_token",
      contractId: liq.tokenB.contractId ?? liq.routerContractId,
      method: "approve",
      asset: liq.tokenB,
      amount: liq.amountB.toFixed(7),
      description: `Approve ${liq.amountB} ${liq.tokenB.code} for liquidity router`,
    });
    steps.push({
      stepIndex: 2,
      operation: "add_liquidity",
      contractId: liq.routerContractId,
      method: "add_liquidity",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Add ${liq.tokenA.code}/${liq.tokenB.code} liquidity to receive LP tokens`,
      dependsOn: [0, 1],
    });
    steps.push({
      stepIndex: 3,
      operation: "approve_token",
      contractId: params.pool.lpToken.contractId ?? params.pool.poolContractId,
      method: "approve",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Approve ${params.lpAmount} ${params.pool.lpToken.code} for farm deposit`,
      dependsOn: [2],
    });
    steps.push({
      stepIndex: 4,
      operation: "deposit_lp",
      contractId: params.pool.poolContractId,
      method: "deposit",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Deposit ${params.lpAmount} ${params.pool.lpToken.code} into farm ${params.pool.farmId}`,
      dependsOn: [3],
    });
  } else {
    steps.push({
      stepIndex: 0,
      operation: "approve_token",
      contractId: params.pool.lpToken.contractId ?? params.pool.poolContractId,
      method: "approve",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Approve ${params.lpAmount} ${params.pool.lpToken.code} for farm deposit`,
    });
    steps.push({
      stepIndex: 1,
      operation: "deposit_lp",
      contractId: params.pool.poolContractId,
      method: "deposit",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Deposit ${params.lpAmount} ${params.pool.lpToken.code} into farm ${params.pool.farmId}`,
      dependsOn: [0],
    });
  }

  if ((params.pool.depositFeeBps ?? 0) > 0) {
    warnings.push(`Farm charges a ${params.pool.depositFeeBps} bps deposit fee`);
  }

  return ok({
    sequenceId: params.sequenceId ?? `enter_${params.pool.farmId}`,
    action: "enter",
    farmId: params.pool.farmId,
    account: params.account,
    steps,
    estimatedGasFeeXlm: steps.length * DEFAULT_ESTIMATED_STEP_GAS_XLM,
    warnings,
  });
}

/**
 * Build a multi-step harvest-and-compound sequence:
 * harvest_rewards -> swap_rewards -> add_liquidity -> deposit_lp.
 */
export function buildCompoundFarmSequence(
  params: CompoundFarmParams,
): SorokitResult<YieldFarmSequence> {
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  const poolErr = validateFarmPool(params.pool);
  if (poolErr !== null) {
    return err(SorokitErrorCode.VALIDATION, poolErr);
  }
  if (!params.rewardAsset.code.trim() || !isPositiveFinite(params.rewardAmount)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "rewardAsset.code and positive rewardAmount are required",
    );
  }

  const routerContractId = params.routerContractId ?? params.pool.poolContractId;
  const lpPoolContractId = params.lpPoolContractId ?? routerContractId;
  const steps: YieldFarmStep[] = [
    {
      stepIndex: 0,
      operation: "harvest_rewards",
      contractId: params.pool.poolContractId,
      method: "harvest",
      asset: params.rewardAsset,
      amount: params.rewardAmount.toFixed(7),
      description: `Harvest ${params.rewardAmount} ${params.rewardAsset.code} rewards`,
    },
    {
      stepIndex: 1,
      operation: "swap_rewards",
      contractId: routerContractId,
      method: "swap",
      asset: params.rewardAsset,
      amount: params.rewardAmount.toFixed(7),
      description: `Swap ${params.rewardAsset.code} into LP constituent assets`,
      dependsOn: [0],
    },
    {
      stepIndex: 2,
      operation: "add_liquidity",
      contractId: lpPoolContractId,
      method: "add_liquidity",
      asset: params.pool.lpToken,
      amount: "0.0000000",
      description: `Add swapped assets to mint ${params.pool.lpToken.code}`,
      dependsOn: [1],
    },
    {
      stepIndex: 3,
      operation: "deposit_lp",
      contractId: params.pool.poolContractId,
      method: "deposit",
      asset: params.pool.lpToken,
      amount: "0.0000000",
      description: `Re-deposit ${params.pool.lpToken.code} into farm ${params.pool.farmId}`,
      dependsOn: [2],
    },
  ];

  return ok({
    sequenceId: params.sequenceId ?? `compound_${params.pool.farmId}`,
    action: "harvest_and_compound",
    farmId: params.pool.farmId,
    account: params.account,
    steps,
    estimatedGasFeeXlm: steps.length * DEFAULT_ESTIMATED_STEP_GAS_XLM,
    warnings: [],
  });
}

/**
 * Build a multi-step exit farm sequence:
 * optional harvest_rewards -> withdraw_lp -> optional remove_liquidity.
 */
export function buildExitFarmSequence(
  params: ExitFarmParams,
): SorokitResult<YieldFarmSequence> {
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  const poolErr = validateFarmPool(params.pool);
  if (poolErr !== null) {
    return err(SorokitErrorCode.VALIDATION, poolErr);
  }
  if (!isPositiveFinite(params.lpAmount)) {
    return err(SorokitErrorCode.VALIDATION, "lpAmount must be a positive finite number");
  }

  const steps: YieldFarmStep[] = [];
  const warnings: string[] = [];
  const harvestFirst = params.harvestFirst ?? true;

  if (harvestFirst) {
    const primaryReward = params.pool.rewardTokens[0] ?? params.pool.lpToken;
    steps.push({
      stepIndex: 0,
      operation: "harvest_rewards",
      contractId: params.pool.poolContractId,
      method: "harvest",
      asset: primaryReward,
      amount: "0.0000000",
      description: `Harvest pending ${primaryReward.code} rewards before exiting`,
    });
  }

  const withdrawIdx = steps.length;
  steps.push({
    stepIndex: withdrawIdx,
    operation: "withdraw_lp",
    contractId: params.pool.poolContractId,
    method: "withdraw",
    asset: params.pool.lpToken,
    amount: params.lpAmount.toFixed(7),
    description: `Withdraw ${params.lpAmount} ${params.pool.lpToken.code} from farm`,
    ...(withdrawIdx > 0 ? { dependsOn: [withdrawIdx - 1] } : {}),
  });

  if (params.unwrapLp) {
    const removeIdx = steps.length;
    steps.push({
      stepIndex: removeIdx,
      operation: "remove_liquidity",
      contractId: params.routerContractId ?? params.pool.poolContractId,
      method: "remove_liquidity",
      asset: params.pool.lpToken,
      amount: params.lpAmount.toFixed(7),
      description: `Unwrap ${params.lpAmount} ${params.pool.lpToken.code} into underlying tokens`,
      dependsOn: [withdrawIdx],
    });
  }

  if ((params.pool.withdrawalFeeBps ?? 0) > 0) {
    warnings.push(`Farm charges a ${params.pool.withdrawalFeeBps} bps withdrawal fee`);
  }

  return ok({
    sequenceId: params.sequenceId ?? `exit_${params.pool.farmId}`,
    action: "exit",
    farmId: params.pool.farmId,
    account: params.account,
    steps,
    estimatedGasFeeXlm: steps.length * DEFAULT_ESTIMATED_STEP_GAS_XLM,
    warnings,
  });
}

function cloneRewardMap(map: Record<string, number>): Record<string, number> {
  return { ...map };
}

function clonePosition(pos: FarmingPosition): FarmingPosition {
  return {
    ...pos,
    accruedRewards: cloneRewardMap(pos.accruedRewards),
    harvestedRewards: cloneRewardMap(pos.harvestedRewards),
  };
}

/**
 * Tracks yield farming pools, active/exited positions, and per-position reward balances.
 */
export class YieldFarmTracker {
  private readonly nowFn: () => number;
  private readonly farms = new Map<string, YieldFarmPool>();
  private readonly positions = new Map<string, FarmingPosition>();
  private positionSeq = 0;

  constructor(now?: () => number) {
    this.nowFn = now ?? (() => Date.now());
  }

  registerFarm(pool: YieldFarmPool): SorokitResult<YieldFarmPool> {
    const poolErr = validateFarmPool(pool);
    if (poolErr !== null) {
      return err(SorokitErrorCode.VALIDATION, poolErr);
    }
    this.farms.set(pool.farmId, { ...pool, rewardTokens: [...pool.rewardTokens] });
    return ok({ ...pool, rewardTokens: [...pool.rewardTokens] });
  }

  getFarm(farmId: string): YieldFarmPool | undefined {
    const farm = this.farms.get(farmId);
    return farm ? { ...farm, rewardTokens: [...farm.rewardTokens] } : undefined;
  }

  async refreshFarmApy(
    farmId: string,
    provider: YieldFarmDataProvider,
  ): Promise<SorokitResult<YieldApyBreakdown>> {
    const farm = this.farms.get(farmId);
    if (!farm) {
      return err(SorokitErrorCode.VALIDATION, `Farm "${farmId}" is not registered`);
    }
    try {
      const updated = await provider.getPoolApyData(farmId);
      const nextPool: YieldFarmPool = {
        ...farm,
        baseAprPercent: updated.baseAprPercent,
        rewardAprPercent: updated.rewardAprPercent,
        tvlUsd: updated.tvlUsd,
      };
      const apyRes = calculateYieldFarmApy(nextPool);
      if (apyRes.status === "error") {
        return apyRes;
      }
      this.farms.set(farmId, nextPool);
      return apyRes;
    } catch (cause) {
      return err(
        SorokitErrorCode.CONTRACT_READ_FAILED,
        cause instanceof Error ? cause.message : "Failed to refresh farm APY",
        cause,
      );
    }
  }

  openPosition(input: {
    positionId?: string | undefined;
    farmId: string;
    account: string;
    lpAmount: number;
    principalUsd: number;
    timestamp?: number | undefined;
  }): SorokitResult<FarmingPosition> {
    if (!input.farmId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "farmId is required");
    }
    if (!input.account.trim()) {
      return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
    }
    if (!isPositiveFinite(input.lpAmount) || !isPositiveFinite(input.principalUsd)) {
      return err(
        SorokitErrorCode.VALIDATION,
        "lpAmount and principalUsd must be positive finite numbers",
      );
    }

    this.positionSeq += 1;
    const positionId = input.positionId?.trim() || `farm_pos_${this.positionSeq}`;
    const ts = input.timestamp ?? this.nowFn();
    const pos: FarmingPosition = {
      positionId,
      farmId: input.farmId,
      account: input.account,
      lpAmount: input.lpAmount,
      principalUsd: input.principalUsd,
      accruedRewards: {},
      harvestedRewards: {},
      enteredAt: ts,
      lastHarvestAt: ts,
      status: "active",
    };
    this.positions.set(positionId, pos);
    return ok(clonePosition(pos));
  }

  accruePositionRewards(
    positionId: string,
    rewards: Record<string, number>,
  ): SorokitResult<FarmingPosition> {
    const pos = this.positions.get(positionId);
    if (!pos) {
      return err(SorokitErrorCode.VALIDATION, `Position "${positionId}" not found`);
    }
    if (pos.status !== "active") {
      return err(SorokitErrorCode.VALIDATION, `Position "${positionId}" is already exited`);
    }
    for (const [token, amount] of Object.entries(rewards)) {
      if (!token.trim() || !isNonNegativeFinite(amount)) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Invalid reward entry for "${token}": must be non-negative finite`,
        );
      }
      pos.accruedRewards[token] = (pos.accruedRewards[token] ?? 0) + amount;
    }
    return ok(clonePosition(pos));
  }

  harvestPositionRewards(
    positionId: string,
    timestamp?: number,
  ): SorokitResult<{ position: FarmingPosition; harvested: Record<string, number> }> {
    const pos = this.positions.get(positionId);
    if (!pos) {
      return err(SorokitErrorCode.VALIDATION, `Position "${positionId}" not found`);
    }
    const harvested: Record<string, number> = {};
    for (const [token, amount] of Object.entries(pos.accruedRewards)) {
      if (amount > 0) {
        harvested[token] = amount;
        pos.harvestedRewards[token] = (pos.harvestedRewards[token] ?? 0) + amount;
      }
      pos.accruedRewards[token] = 0;
    }
    pos.lastHarvestAt = timestamp ?? this.nowFn();
    return ok({ position: clonePosition(pos), harvested });
  }

  closePosition(positionId: string, timestamp?: number): SorokitResult<FarmingPosition> {
    const pos = this.positions.get(positionId);
    if (!pos) {
      return err(SorokitErrorCode.VALIDATION, `Position "${positionId}" not found`);
    }
    this.harvestPositionRewards(positionId, timestamp);
    pos.lpAmount = 0;
    pos.status = "exited";
    return ok(clonePosition(pos));
  }

  getPosition(positionId: string): FarmingPosition | undefined {
    const pos = this.positions.get(positionId);
    return pos ? clonePosition(pos) : undefined;
  }

  listPositions(filter?: FarmingPositionFilter): FarmingPosition[] {
    const out: FarmingPosition[] = [];
    for (const pos of this.positions.values()) {
      if (filter?.account !== undefined && pos.account !== filter.account) continue;
      if (filter?.farmId !== undefined && pos.farmId !== filter.farmId) continue;
      if (filter?.status !== undefined && pos.status !== filter.status) continue;
      out.push(clonePosition(pos));
    }
    return out;
  }

  getTotalRewardsByToken(account?: string): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const pos of this.positions.values()) {
      if (account !== undefined && pos.account !== account) continue;
      for (const [token, amount] of Object.entries(pos.accruedRewards)) {
        totals[token] = (totals[token] ?? 0) + amount;
      }
      for (const [token, amount] of Object.entries(pos.harvestedRewards)) {
        totals[token] = (totals[token] ?? 0) + amount;
      }
    }
    return totals;
  }
}

export function createYieldFarmTracker(now?: () => number): YieldFarmTracker {
  return new YieldFarmTracker(now);
}
