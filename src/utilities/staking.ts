/**
 * Staking Pool Integration Helpers (#1149)
 *
 * Supports staking and unstaking flows, pool contract rate queries,
 * reward accrual and claiming, reward history tracking, and APY /
 * performance calculations.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export const DEFAULT_ANNUAL_SECONDS = 365 * 24 * 60 * 60;
export const DEFAULT_STAKING_COMPOUNDING_PERIODS = 365;

export interface StakingPoolRates {
  poolId: string;
  stakingToken: string;
  rewardToken: string;
  /** Reward tokens distributed per second across the entire pool. */
  rewardRatePerSecond: number;
  /** Total tokens currently staked in the pool. */
  totalStaked: number;
  /** Optional minimum lock duration in seconds before unstaking without forceUnlock. */
  lockDurationSeconds?: number | undefined;
  /** Optional override for seconds per year (defaults to 31_536_000). */
  annualSeconds?: number | undefined;
}

export interface StakingContractClient {
  getPoolRates(poolId: string): Promise<StakingPoolRates>;
  getStakedBalance?(poolId: string, account: string): Promise<number>;
  calculatePendingRewards?(poolId: string, account: string): Promise<number>;
  stake?(params: { poolId: string; account: string; amount: number }): Promise<{ txHash: string }>;
  unstake?(params: { poolId: string; account: string; amount: number }): Promise<{ txHash: string }>;
  claimRewards?(params: {
    poolId: string;
    account: string;
  }): Promise<{ txHash: string; claimedAmount?: number | undefined }>;
}

export interface StakePosition {
  poolId: string;
  account: string;
  stakingToken: string;
  rewardToken: string;
  stakedAmount: number;
  pendingRewards: number;
  claimedRewards: number;
  stakedAt: number;
  lastUpdatedAt: number;
  unlockAt?: number | undefined;
}

export interface StakingRewardRecord {
  id: string;
  poolId: string;
  account: string;
  rewardToken: string;
  amount: number;
  action: "accrue" | "claim" | "unstake";
  timestamp: number;
  txHash?: string | undefined;
}

export interface StakingApyMetrics {
  poolId: string;
  aprPercent: number;
  apyPercent: number;
  dailyRatePercent: number;
  rewardRatePerSecond: number;
  totalStaked: number;
  compoundingPeriodsPerYear: number;
}

export interface StakingPerformanceSummary {
  poolId: string;
  account: string;
  stakedAmount: number;
  pendingRewards: number;
  totalClaimedRewards: number;
  totalRewardsEarned: number;
  effectiveRoiPercent: number;
  annualizedApyPercent: number;
  holdingDurationSeconds: number;
}

export interface StakingOperationDescriptor {
  kind: "stake" | "unstake" | "claim_rewards";
  poolId: string;
  account: string;
  token: string;
  amount: string;
}

export interface StakingTransactionPlan {
  poolId: string;
  account: string;
  operations: StakingOperationDescriptor[];
  memo?: string | undefined;
}

export interface StakeInput {
  poolId: string;
  account: string;
  amount: number;
  memo?: string | undefined;
}

export interface UnstakeInput {
  poolId: string;
  account: string;
  amount: number;
  claimRewards?: boolean | undefined;
  forceUnlock?: boolean | undefined;
  memo?: string | undefined;
}

export interface ClaimStakingRewardsInput {
  poolId: string;
  account: string;
  memo?: string | undefined;
}

export interface StakeOperationResult {
  position: StakePosition;
  plan: StakingTransactionPlan;
  txHash?: string | undefined;
}

export interface UnstakeOperationResult {
  position: StakePosition;
  unstakedAmount: number;
  claimedRewards: number;
  plan: StakingTransactionPlan;
  txHash?: string | undefined;
}

export interface ClaimRewardsResult {
  poolId: string;
  account: string;
  rewardToken: string;
  claimedAmount: number;
  position: StakePosition;
  plan: StakingTransactionPlan;
  txHash?: string | undefined;
}

export interface StakingHistoryFilter {
  poolId?: string | undefined;
  account?: string | undefined;
  action?: StakingRewardRecord["action"] | undefined;
  sinceTimestamp?: number | undefined;
}

export interface StakingPoolManagerConfig {
  contractClient?: StakingContractClient | undefined;
  now?: (() => number) | undefined;
}

function isPositiveFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validatePoolRates(rates: StakingPoolRates): string | null {
  if (!rates.poolId.trim()) return "poolId is required";
  if (!rates.stakingToken.trim()) return "stakingToken is required";
  if (!rates.rewardToken.trim()) return "rewardToken is required";
  if (!isNonNegativeFinite(rates.rewardRatePerSecond)) {
    return "rewardRatePerSecond must be a non-negative finite number";
  }
  if (!isNonNegativeFinite(rates.totalStaked)) {
    return "totalStaked must be a non-negative finite number";
  }
  if (
    rates.lockDurationSeconds !== undefined &&
    !isNonNegativeFinite(rates.lockDurationSeconds)
  ) {
    return "lockDurationSeconds must be a non-negative finite number";
  }
  if (rates.annualSeconds !== undefined && !isPositiveFinite(rates.annualSeconds)) {
    return "annualSeconds must be a positive finite number";
  }
  return null;
}

/**
 * Calculate annualized percentage rate (APR%) from pool emission rate and total staked.
 */
export function calculateStakingApr(
  rewardRatePerSecond: number,
  totalStaked: number,
  rewardPriceInStakeUnits = 1,
  annualSeconds = DEFAULT_ANNUAL_SECONDS,
): SorokitResult<number> {
  if (!isNonNegativeFinite(rewardRatePerSecond)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "rewardRatePerSecond must be a non-negative finite number",
    );
  }
  if (!isNonNegativeFinite(totalStaked)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "totalStaked must be a non-negative finite number",
    );
  }
  if (!isPositiveFinite(rewardPriceInStakeUnits)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "rewardPriceInStakeUnits must be a positive finite number",
    );
  }
  if (!isPositiveFinite(annualSeconds)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "annualSeconds must be a positive finite number",
    );
  }
  if (totalStaked === 0) {
    return ok(0);
  }
  const annualRewards = rewardRatePerSecond * annualSeconds * rewardPriceInStakeUnits;
  return ok((annualRewards / totalStaked) * 100);
}

/**
 * Calculate APR, compounded APY, and daily yield metrics for a staking pool.
 */
export function calculateStakingApy(
  rates: StakingPoolRates,
  options: {
    compoundingPeriodsPerYear?: number | undefined;
    rewardTokenPriceUsd?: number | undefined;
    stakingTokenPriceUsd?: number | undefined;
  } = {},
): SorokitResult<StakingApyMetrics> {
  const ratesError = validatePoolRates(rates);
  if (ratesError !== null) {
    return err(SorokitErrorCode.VALIDATION, ratesError);
  }

  const compoundingPeriodsPerYear =
    options.compoundingPeriodsPerYear ?? DEFAULT_STAKING_COMPOUNDING_PERIODS;
  if (!Number.isInteger(compoundingPeriodsPerYear) || compoundingPeriodsPerYear < 1) {
    return err(
      SorokitErrorCode.VALIDATION,
      "compoundingPeriodsPerYear must be a positive integer",
    );
  }

  const rewardTokenPriceUsd = options.rewardTokenPriceUsd ?? 1;
  const stakingTokenPriceUsd = options.stakingTokenPriceUsd ?? 1;
  if (!isPositiveFinite(rewardTokenPriceUsd) || !isPositiveFinite(stakingTokenPriceUsd)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Token prices must be positive finite numbers",
    );
  }

  const priceRatio = rewardTokenPriceUsd / stakingTokenPriceUsd;
  const annualSeconds = rates.annualSeconds ?? DEFAULT_ANNUAL_SECONDS;
  const aprResult = calculateStakingApr(
    rates.rewardRatePerSecond,
    rates.totalStaked,
    priceRatio,
    annualSeconds,
  );
  if (aprResult.status === "error") {
    return aprResult;
  }

  const aprPercent = aprResult.data;
  const aprDecimal = aprPercent / 100;
  const apyPercent =
    aprDecimal === 0
      ? 0
      : (Math.pow(1 + aprDecimal / compoundingPeriodsPerYear, compoundingPeriodsPerYear) - 1) * 100;

  return ok({
    poolId: rates.poolId,
    aprPercent,
    apyPercent,
    dailyRatePercent: aprPercent / 365,
    rewardRatePerSecond: rates.rewardRatePerSecond,
    totalStaked: rates.totalStaked,
    compoundingPeriodsPerYear,
  });
}

/**
 * Compute rewards accrued over `elapsedSeconds` given a staker's share of `totalStaked`.
 */
export function calculateAccruedStakingRewards(
  stakedAmount: number,
  totalStaked: number,
  rewardRatePerSecond: number,
  elapsedSeconds: number,
): SorokitResult<number> {
  if (
    !isNonNegativeFinite(stakedAmount) ||
    !isNonNegativeFinite(totalStaked) ||
    !isNonNegativeFinite(rewardRatePerSecond) ||
    !isNonNegativeFinite(elapsedSeconds)
  ) {
    return err(
      SorokitErrorCode.VALIDATION,
      "All reward calculation inputs must be non-negative finite numbers",
    );
  }
  if (
    stakedAmount === 0 ||
    totalStaked === 0 ||
    rewardRatePerSecond === 0 ||
    elapsedSeconds === 0
  ) {
    return ok(0);
  }
  const share = Math.min(1, stakedAmount / totalStaked);
  return ok(rewardRatePerSecond * elapsedSeconds * share);
}

/**
 * Build a declarative stake transaction plan.
 */
export function buildStakeTransactionPlan(params: {
  poolId: string;
  account: string;
  stakingToken: string;
  amount: number;
  memo?: string | undefined;
}): SorokitResult<StakingTransactionPlan> {
  if (!params.poolId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "poolId is required");
  }
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  if (!params.stakingToken.trim()) {
    return err(SorokitErrorCode.VALIDATION, "stakingToken is required");
  }
  if (!isPositiveFinite(params.amount)) {
    return err(SorokitErrorCode.VALIDATION, "amount must be a positive finite number");
  }

  return ok({
    poolId: params.poolId,
    account: params.account,
    operations: [
      {
        kind: "stake",
        poolId: params.poolId,
        account: params.account,
        token: params.stakingToken,
        amount: params.amount.toFixed(7),
      },
    ],
    ...(params.memo !== undefined ? { memo: params.memo } : {}),
  });
}

/**
 * Build a declarative unstake (and optional reward claim) transaction plan.
 */
export function buildUnstakeTransactionPlan(params: {
  poolId: string;
  account: string;
  stakingToken: string;
  amount: number;
  rewardToken?: string | undefined;
  claimRewards?: boolean | undefined;
  memo?: string | undefined;
}): SorokitResult<StakingTransactionPlan> {
  if (!params.poolId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "poolId is required");
  }
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  if (!params.stakingToken.trim()) {
    return err(SorokitErrorCode.VALIDATION, "stakingToken is required");
  }
  if (!isPositiveFinite(params.amount)) {
    return err(SorokitErrorCode.VALIDATION, "amount must be a positive finite number");
  }

  const operations: StakingOperationDescriptor[] = [
    {
      kind: "unstake",
      poolId: params.poolId,
      account: params.account,
      token: params.stakingToken,
      amount: params.amount.toFixed(7),
    },
  ];
  if (params.claimRewards) {
    operations.push({
      kind: "claim_rewards",
      poolId: params.poolId,
      account: params.account,
      token: params.rewardToken ?? params.stakingToken,
      amount: "0.0000000",
    });
  }

  return ok({
    poolId: params.poolId,
    account: params.account,
    operations,
    ...(params.memo !== undefined ? { memo: params.memo } : {}),
  });
}

/**
 * Build a declarative reward claim transaction plan.
 */
export function buildClaimRewardsTransactionPlan(params: {
  poolId: string;
  account: string;
  rewardToken: string;
  estimatedAmount?: number | undefined;
  memo?: string | undefined;
}): SorokitResult<StakingTransactionPlan> {
  if (!params.poolId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "poolId is required");
  }
  if (!params.account.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
  }
  if (!params.rewardToken.trim()) {
    return err(SorokitErrorCode.VALIDATION, "rewardToken is required");
  }
  const amount = params.estimatedAmount ?? 0;
  if (!isNonNegativeFinite(amount)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "estimatedAmount must be a non-negative finite number",
    );
  }

  return ok({
    poolId: params.poolId,
    account: params.account,
    operations: [
      {
        kind: "claim_rewards",
        poolId: params.poolId,
        account: params.account,
        token: params.rewardToken,
        amount: amount.toFixed(7),
      },
    ],
    ...(params.memo !== undefined ? { memo: params.memo } : {}),
  });
}

/**
 * Coordinates staking pool rate queries, stake/unstake/claim flows,
 * per-account stake positions, and reward history tracking.
 */
export class StakingPoolManager {
  private readonly contractClient: StakingContractClient | undefined;
  private readonly nowFn: () => number;
  private readonly pools = new Map<string, StakingPoolRates>();
  private readonly positions = new Map<string, StakePosition>();
  private readonly rewardHistory: StakingRewardRecord[] = [];
  private rewardSeq = 0;

  constructor(config: StakingPoolManagerConfig = {}) {
    this.contractClient = config.contractClient;
    this.nowFn = config.now ?? (() => Date.now());
  }

  private positionKey(poolId: string, account: string): string {
    return `${poolId.trim()}::${account.trim()}`;
  }

  registerPool(rates: StakingPoolRates): SorokitResult<StakingPoolRates> {
    const validationError = validatePoolRates(rates);
    if (validationError !== null) {
      return err(SorokitErrorCode.VALIDATION, validationError);
    }
    const copy: StakingPoolRates = { ...rates };
    this.pools.set(rates.poolId, copy);
    return ok({ ...copy });
  }

  getPoolRates(poolId: string): StakingPoolRates | undefined {
    const pool = this.pools.get(poolId);
    return pool ? { ...pool } : undefined;
  }

  async fetchPoolRates(poolId: string): Promise<SorokitResult<StakingPoolRates>> {
    if (!poolId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "poolId is required");
    }
    if (!this.contractClient) {
      const cached = this.pools.get(poolId);
      if (cached) {
        return ok({ ...cached });
      }
      return err(
        SorokitErrorCode.CONTRACT_READ_FAILED,
        `No contractClient configured and pool "${poolId}" is not registered`,
      );
    }
    try {
      const rates = await this.contractClient.getPoolRates(poolId);
      return this.registerPool(rates);
    } catch (cause) {
      return err(
        SorokitErrorCode.CONTRACT_READ_FAILED,
        cause instanceof Error ? cause.message : "Failed to fetch staking pool rates",
        cause,
      );
    }
  }

  private async ensurePool(poolId: string): Promise<SorokitResult<StakingPoolRates>> {
    const cached = this.pools.get(poolId);
    if (cached) {
      return ok(cached);
    }
    return this.fetchPoolRates(poolId);
  }

  private accruePositionLocally(
    position: StakePosition,
    pool: StakingPoolRates,
    timestampMs: number,
  ): number {
    if (timestampMs <= position.lastUpdatedAt || position.stakedAmount <= 0) {
      position.lastUpdatedAt = Math.max(position.lastUpdatedAt, timestampMs);
      return 0;
    }
    const elapsedSeconds = (timestampMs - position.lastUpdatedAt) / 1000;
    const accruedRes = calculateAccruedStakingRewards(
      position.stakedAmount,
      pool.totalStaked,
      pool.rewardRatePerSecond,
      elapsedSeconds,
    );
    const accrued = accruedRes.status === "ok" ? accruedRes.data : 0;
    position.lastUpdatedAt = timestampMs;
    if (accrued > 0) {
      position.pendingRewards += accrued;
      this.recordReward({
        poolId: position.poolId,
        account: position.account,
        rewardToken: position.rewardToken,
        amount: accrued,
        action: "accrue",
        timestamp: timestampMs,
      });
    }
    return accrued;
  }

  private recordReward(
    entry: Omit<StakingRewardRecord, "id">,
  ): StakingRewardRecord {
    this.rewardSeq += 1;
    const record: StakingRewardRecord = {
      id: `stk_rw_${this.rewardSeq}`,
      ...entry,
    };
    this.rewardHistory.push(record);
    return { ...record };
  }

  async stake(input: StakeInput): Promise<SorokitResult<StakeOperationResult>> {
    if (!input.poolId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "poolId is required");
    }
    if (!input.account.trim()) {
      return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
    }
    if (!isPositiveFinite(input.amount)) {
      return err(SorokitErrorCode.VALIDATION, "amount must be a positive finite number");
    }

    const poolResult = await this.ensurePool(input.poolId);
    if (poolResult.status === "error") {
      return err(poolResult.error.code, poolResult.error.message, poolResult.error.cause);
    }
    const pool = this.pools.get(input.poolId)!;

    const planResult = buildStakeTransactionPlan({
      poolId: input.poolId,
      account: input.account,
      stakingToken: pool.stakingToken,
      amount: input.amount,
      memo: input.memo,
    });
    if (planResult.status === "error") {
      return err(planResult.error.code, planResult.error.message);
    }

    const now = this.nowFn();
    const key = this.positionKey(input.poolId, input.account);
    const existing = this.positions.get(key);
    if (existing) {
      this.accruePositionLocally(existing, pool, now);
    }

    let txHash: string | undefined;
    if (this.contractClient?.stake) {
      try {
        const res = await this.contractClient.stake({
          poolId: input.poolId,
          account: input.account,
          amount: input.amount,
        });
        txHash = res.txHash;
      } catch (cause) {
        return err(
          SorokitErrorCode.CONTRACT_INVOKE_FAILED,
          cause instanceof Error ? cause.message : "Stake contract call failed",
          cause,
        );
      }
    }

    pool.totalStaked += input.amount;
    const lockMs = (pool.lockDurationSeconds ?? 0) * 1000;
    const unlockAt = lockMs > 0 ? now + lockMs : undefined;

    const position: StakePosition = existing
      ? {
          ...existing,
          stakedAmount: existing.stakedAmount + input.amount,
          lastUpdatedAt: now,
          ...(unlockAt !== undefined ? { unlockAt } : {}),
        }
      : {
          poolId: input.poolId,
          account: input.account,
          stakingToken: pool.stakingToken,
          rewardToken: pool.rewardToken,
          stakedAmount: input.amount,
          pendingRewards: 0,
          claimedRewards: 0,
          stakedAt: now,
          lastUpdatedAt: now,
          ...(unlockAt !== undefined ? { unlockAt } : {}),
        };

    this.positions.set(key, position);
    return ok({
      position: { ...position },
      plan: planResult.data,
      ...(txHash !== undefined ? { txHash } : {}),
    });
  }

  async unstake(input: UnstakeInput): Promise<SorokitResult<UnstakeOperationResult>> {
    if (!input.poolId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "poolId is required");
    }
    if (!input.account.trim()) {
      return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
    }
    if (!isPositiveFinite(input.amount)) {
      return err(SorokitErrorCode.VALIDATION, "amount must be a positive finite number");
    }

    const key = this.positionKey(input.poolId, input.account);
    const position = this.positions.get(key);
    if (!position || position.stakedAmount <= 0) {
      return err(
        SorokitErrorCode.VALIDATION,
        `No active stake found for account "${input.account}" in pool "${input.poolId}"`,
      );
    }
    if (input.amount > position.stakedAmount) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Unstake amount (${input.amount}) exceeds staked balance (${position.stakedAmount})`,
      );
    }

    const now = this.nowFn();
    if (
      position.unlockAt !== undefined &&
      now < position.unlockAt &&
      !input.forceUnlock
    ) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Stake is locked until ${position.unlockAt}; pass forceUnlock=true to override`,
      );
    }

    const poolResult = await this.ensurePool(input.poolId);
    if (poolResult.status === "error") {
      return err(poolResult.error.code, poolResult.error.message, poolResult.error.cause);
    }
    const pool = this.pools.get(input.poolId)!;

    const planResult = buildUnstakeTransactionPlan({
      poolId: input.poolId,
      account: input.account,
      stakingToken: pool.stakingToken,
      amount: input.amount,
      rewardToken: pool.rewardToken,
      claimRewards: input.claimRewards,
      memo: input.memo,
    });
    if (planResult.status === "error") {
      return err(planResult.error.code, planResult.error.message);
    }

    this.accruePositionLocally(position, pool, now);

    let txHash: string | undefined;
    if (this.contractClient?.unstake) {
      try {
        const res = await this.contractClient.unstake({
          poolId: input.poolId,
          account: input.account,
          amount: input.amount,
        });
        txHash = res.txHash;
      } catch (cause) {
        return err(
          SorokitErrorCode.CONTRACT_INVOKE_FAILED,
          cause instanceof Error ? cause.message : "Unstake contract call failed",
          cause,
        );
      }
    }

    position.stakedAmount -= input.amount;
    pool.totalStaked = Math.max(0, pool.totalStaked - input.amount);

    let claimedRewards = 0;
    if (input.claimRewards && position.pendingRewards > 0) {
      claimedRewards = position.pendingRewards;
      position.claimedRewards += claimedRewards;
      position.pendingRewards = 0;
      this.recordReward({
        poolId: input.poolId,
        account: input.account,
        rewardToken: position.rewardToken,
        amount: claimedRewards,
        action: "unstake",
        timestamp: now,
        ...(txHash !== undefined ? { txHash } : {}),
      });
    }

    return ok({
      position: { ...position },
      unstakedAmount: input.amount,
      claimedRewards,
      plan: planResult.data,
      ...(txHash !== undefined ? { txHash } : {}),
    });
  }

  async claimRewards(
    input: ClaimStakingRewardsInput,
  ): Promise<SorokitResult<ClaimRewardsResult>> {
    if (!input.poolId.trim()) {
      return err(SorokitErrorCode.VALIDATION, "poolId is required");
    }
    if (!input.account.trim()) {
      return err(SorokitErrorCode.INVALID_ADDRESS, "account is required");
    }

    const poolResult = await this.ensurePool(input.poolId);
    if (poolResult.status === "error") {
      return err(poolResult.error.code, poolResult.error.message, poolResult.error.cause);
    }
    const pool = this.pools.get(input.poolId)!;

    const key = this.positionKey(input.poolId, input.account);
    const now = this.nowFn();
    let position = this.positions.get(key);
    if (!position) {
      position = {
        poolId: input.poolId,
        account: input.account,
        stakingToken: pool.stakingToken,
        rewardToken: pool.rewardToken,
        stakedAmount: 0,
        pendingRewards: 0,
        claimedRewards: 0,
        stakedAt: now,
        lastUpdatedAt: now,
      };
      this.positions.set(key, position);
    } else {
      this.accruePositionLocally(position, pool, now);
    }

    let pending = position.pendingRewards;
    if (this.contractClient?.calculatePendingRewards) {
      try {
        const contractPending = await this.contractClient.calculatePendingRewards(
          input.poolId,
          input.account,
        );
        if (isNonNegativeFinite(contractPending)) {
          pending = Math.max(pending, contractPending);
        }
      } catch (cause) {
        return err(
          SorokitErrorCode.CONTRACT_READ_FAILED,
          cause instanceof Error ? cause.message : "Failed to calculate pending rewards",
          cause,
        );
      }
    }

    const planResult = buildClaimRewardsTransactionPlan({
      poolId: input.poolId,
      account: input.account,
      rewardToken: pool.rewardToken,
      estimatedAmount: pending,
      memo: input.memo,
    });
    if (planResult.status === "error") {
      return err(planResult.error.code, planResult.error.message);
    }

    if (pending <= 0) {
      return ok({
        poolId: input.poolId,
        account: input.account,
        rewardToken: pool.rewardToken,
        claimedAmount: 0,
        position: { ...position },
        plan: planResult.data,
      });
    }

    let txHash: string | undefined;
    let claimedAmount = pending;
    if (this.contractClient?.claimRewards) {
      try {
        const res = await this.contractClient.claimRewards({
          poolId: input.poolId,
          account: input.account,
        });
        txHash = res.txHash;
        if (res.claimedAmount !== undefined && isNonNegativeFinite(res.claimedAmount)) {
          claimedAmount = res.claimedAmount;
        }
      } catch (cause) {
        return err(
          SorokitErrorCode.CONTRACT_INVOKE_FAILED,
          cause instanceof Error ? cause.message : "Claim rewards contract call failed",
          cause,
        );
      }
    }

    position.pendingRewards = 0;
    position.claimedRewards += claimedAmount;
    position.lastUpdatedAt = now;

    this.recordReward({
      poolId: input.poolId,
      account: input.account,
      rewardToken: pool.rewardToken,
      amount: claimedAmount,
      action: "claim",
      timestamp: now,
      ...(txHash !== undefined ? { txHash } : {}),
    });

    return ok({
      poolId: input.poolId,
      account: input.account,
      rewardToken: pool.rewardToken,
      claimedAmount,
      position: { ...position },
      plan: planResult.data,
      ...(txHash !== undefined ? { txHash } : {}),
    });
  }

  async calculateRewards(
    poolId: string,
    account: string,
    asOfMs?: number,
  ): Promise<SorokitResult<number>> {
    if (!poolId.trim() || !account.trim()) {
      return err(SorokitErrorCode.VALIDATION, "poolId and account are required");
    }

    if (this.contractClient?.calculatePendingRewards) {
      try {
        const contractRewards = await this.contractClient.calculatePendingRewards(
          poolId,
          account,
        );
        if (!isNonNegativeFinite(contractRewards)) {
          return err(
            SorokitErrorCode.CONTRACT_READ_FAILED,
            "Contract returned invalid reward amount",
          );
        }
        return ok(contractRewards);
      } catch (cause) {
        return err(
          SorokitErrorCode.CONTRACT_READ_FAILED,
          cause instanceof Error ? cause.message : "Reward calculation call failed",
          cause,
        );
      }
    }

    const position = this.positions.get(this.positionKey(poolId, account));
    if (!position) return ok(0);
    const pool = this.pools.get(poolId);
    if (!pool) return ok(position.pendingRewards);

    const targetTime = asOfMs ?? this.nowFn();
    const elapsedSeconds = Math.max(0, (targetTime - position.lastUpdatedAt) / 1000);
    const accrued = calculateAccruedStakingRewards(
      position.stakedAmount,
      pool.totalStaked,
      pool.rewardRatePerSecond,
      elapsedSeconds,
    );
    if (accrued.status === "error") {
      return accrued;
    }
    return ok(position.pendingRewards + accrued.data);
  }

  getPosition(poolId: string, account: string): StakePosition | undefined {
    const pos = this.positions.get(this.positionKey(poolId, account));
    return pos ? { ...pos } : undefined;
  }

  listPositions(account?: string): StakePosition[] {
    const out: StakePosition[] = [];
    for (const pos of this.positions.values()) {
      if (account !== undefined && pos.account !== account) continue;
      out.push({ ...pos });
    }
    return out;
  }

  getRewardHistory(filter?: StakingHistoryFilter): StakingRewardRecord[] {
    return this.rewardHistory
      .filter((entry) => {
        if (filter?.poolId !== undefined && entry.poolId !== filter.poolId) return false;
        if (filter?.account !== undefined && entry.account !== filter.account) return false;
        if (filter?.action !== undefined && entry.action !== filter.action) return false;
        if (
          filter?.sinceTimestamp !== undefined &&
          entry.timestamp < filter.sinceTimestamp
        ) {
          return false;
        }
        return true;
      })
      .map((entry) => ({ ...entry }));
  }

  async getPerformance(
    poolId: string,
    account: string,
    asOfMs?: number,
  ): Promise<SorokitResult<StakingPerformanceSummary>> {
    const position = this.positions.get(this.positionKey(poolId, account));
    if (!position) {
      return err(
        SorokitErrorCode.VALIDATION,
        `No staking position found for account "${account}" in pool "${poolId}"`,
      );
    }
    const poolResult = await this.ensurePool(poolId);
    if (poolResult.status === "error") {
      return err(poolResult.error.code, poolResult.error.message, poolResult.error.cause);
    }
    const pendingRes = await this.calculateRewards(poolId, account, asOfMs);
    if (pendingRes.status === "error") {
      return err(pendingRes.error.code, pendingRes.error.message, pendingRes.error.cause);
    }
    const apyRes = calculateStakingApy(poolResult.data);
    if (apyRes.status === "error") {
      return err(apyRes.error.code, apyRes.error.message);
    }

    const refTime = asOfMs ?? this.nowFn();
    const holdingDurationSeconds = Math.max(0, (refTime - position.stakedAt) / 1000);
    const pendingRewards = pendingRes.data;
    const totalRewardsEarned = position.claimedRewards + pendingRewards;
    const effectiveRoiPercent =
      position.stakedAmount > 0 ? (totalRewardsEarned / position.stakedAmount) * 100 : 0;

    return ok({
      poolId,
      account,
      stakedAmount: position.stakedAmount,
      pendingRewards,
      totalClaimedRewards: position.claimedRewards,
      totalRewardsEarned,
      effectiveRoiPercent,
      annualizedApyPercent: apyRes.data.apyPercent,
      holdingDurationSeconds,
    });
  }
}

export function createStakingPoolManager(
  config?: StakingPoolManagerConfig,
): StakingPoolManager {
  return new StakingPoolManager(config);
}
