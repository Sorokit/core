import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_ANNUAL_SECONDS,
  StakingPoolManager,
  buildClaimRewardsTransactionPlan,
  buildStakeTransactionPlan,
  buildUnstakeTransactionPlan,
  calculateAccruedStakingRewards,
  calculateStakingApr,
  calculateStakingApy,
  createStakingPoolManager,
} from "./staking";
import type { StakingContractClient, StakingPoolRates } from "./staking";

const POOL: StakingPoolRates = {
  poolId: "pool_xlm_usdc",
  stakingToken: "XLM",
  rewardToken: "SRK",
  rewardRatePerSecond: 1,
  totalStaked: 1000,
};

describe("staking helpers (#1149)", () => {
  it("calculates APR, APY, and zero-stake edge cases", () => {
    const aprZero = calculateStakingApr(1, 0);
    expect(aprZero.status).toBe("ok");
    if (aprZero.status === "ok") expect(aprZero.data).toBe(0);

    const apyRes = calculateStakingApy({
      ...POOL,
      rewardRatePerSecond: 100 / DEFAULT_ANNUAL_SECONDS,
      totalStaked: 1000,
    });
    expect(apyRes.status).toBe("ok");
    if (apyRes.status === "ok") {
      expect(apyRes.data.aprPercent).toBeCloseTo(10, 6);
      expect(apyRes.data.apyPercent).toBeGreaterThan(10);
      expect(apyRes.data.dailyRatePercent).toBeCloseTo(10 / 365, 6);
    }

    const bad = calculateStakingApy({ ...POOL, totalStaked: -1 });
    expect(bad.status).toBe("error");
    const badApr = calculateStakingApr(-1, 100);
    expect(badApr.status).toBe("error");
    const badPeriod = calculateStakingApy(POOL, { compoundingPeriodsPerYear: 0 });
    expect(badPeriod.status).toBe("error");
    const badPrice = calculateStakingApy(POOL, { rewardTokenPriceUsd: 0 });
    expect(badPrice.status).toBe("error");
  });

  it("calculates accrued rewards proportionally and builds declarative plans", () => {
    const accrued = calculateAccruedStakingRewards(250, 1000, 2, 10);
    expect(accrued.status).toBe("ok");
    if (accrued.status === "ok") expect(accrued.data).toBeCloseTo(5, 8);

    const zeroAccrued = calculateAccruedStakingRewards(0, 1000, 2, 10);
    expect(zeroAccrued.status).toBe("ok");
    if (zeroAccrued.status === "ok") expect(zeroAccrued.data).toBe(0);

    expect(calculateAccruedStakingRewards(-1, 100, 1, 1).status).toBe("error");

    const stakePlan = buildStakeTransactionPlan({
      poolId: "pool_1",
      account: "GACC1",
      stakingToken: "XLM",
      amount: 50,
      memo: "stake",
    });
    expect(stakePlan.status).toBe("ok");
    if (stakePlan.status === "ok") {
      expect(stakePlan.data.operations[0]?.kind).toBe("stake");
      expect(stakePlan.data.memo).toBe("stake");
    }

    const unstakePlan = buildUnstakeTransactionPlan({
      poolId: "pool_1",
      account: "GACC1",
      stakingToken: "XLM",
      amount: 25,
      rewardToken: "SRK",
      claimRewards: true,
    });
    expect(unstakePlan.status).toBe("ok");
    if (unstakePlan.status === "ok") {
      expect(unstakePlan.data.operations).toHaveLength(2);
      expect(unstakePlan.data.operations[1]?.kind).toBe("claim_rewards");
    }

    const claimPlan = buildClaimRewardsTransactionPlan({
      poolId: "pool_1",
      account: "GACC1",
      rewardToken: "SRK",
      estimatedAmount: 12.5,
    });
    expect(claimPlan.status).toBe("ok");
    expect(
      buildStakeTransactionPlan({ poolId: "", account: "G1", stakingToken: "XLM", amount: 1 })
        .status,
    ).toBe("error");
    expect(
      buildUnstakeTransactionPlan({ poolId: "p", account: "", stakingToken: "XLM", amount: 1 })
        .status,
    ).toBe("error");
    expect(
      buildClaimRewardsTransactionPlan({ poolId: "p", account: "G1", rewardToken: "" }).status,
    ).toBe("error");
  });

  it("supports full stake -> accrue -> claim -> unstake flow and reward history", async () => {
    let clock = 1_000_000;
    const client: StakingContractClient = {
      getPoolRates: vi.fn(async () => ({ ...POOL })),
      stake: vi.fn(async () => ({ txHash: "tx_stake_1" })),
      unstake: vi.fn(async () => ({ txHash: "tx_unstake_1" })),
      claimRewards: vi.fn(async () => ({ txHash: "tx_claim_1" })),
    };

    const manager = createStakingPoolManager({ contractClient: client, now: () => clock });
    const fetched = await manager.fetchPoolRates(POOL.poolId);
    expect(fetched.status).toBe("ok");

    const stakeRes = await manager.stake({
      poolId: POOL.poolId,
      account: "GUSER1",
      amount: 1000,
    });
    expect(stakeRes.status).toBe("ok");
    if (stakeRes.status === "ok") {
      expect(stakeRes.data.txHash).toBe("tx_stake_1");
      expect(stakeRes.data.position.stakedAmount).toBe(1000);
    }

    // Advance 10 seconds -> share is 1000 / 2000 = 0.5 -> 5 SRK rewards
    clock += 10_000;
    const pendingRes = await manager.calculateRewards(POOL.poolId, "GUSER1");
    expect(pendingRes.status).toBe("ok");
    if (pendingRes.status === "ok") expect(pendingRes.data).toBeCloseTo(5, 6);

    const claimRes = await manager.claimRewards({
      poolId: POOL.poolId,
      account: "GUSER1",
    });
    expect(claimRes.status).toBe("ok");
    if (claimRes.status === "ok") {
      expect(claimRes.data.claimedAmount).toBeCloseTo(5, 6);
      expect(claimRes.data.txHash).toBe("tx_claim_1");
    }

    // Advance another 4 seconds -> share 0.5 -> 2 SRK pending, unstake with claimRewards=true
    clock += 4_000;
    const unstakeRes = await manager.unstake({
      poolId: POOL.poolId,
      account: "GUSER1",
      amount: 400,
      claimRewards: true,
    });
    expect(unstakeRes.status).toBe("ok");
    if (unstakeRes.status === "ok") {
      expect(unstakeRes.data.position.stakedAmount).toBe(600);
      expect(unstakeRes.data.claimedRewards).toBeCloseTo(2, 6);
      expect(unstakeRes.data.txHash).toBe("tx_unstake_1");
    }

    const history = manager.getRewardHistory({ account: "GUSER1" });
    expect(history.length).toBeGreaterThanOrEqual(3);
    expect(manager.getRewardHistory({ action: "claim" })).toHaveLength(1);
    expect(manager.listPositions("GUSER1")).toHaveLength(1);
    expect(manager.getPosition(POOL.poolId, "GUSER1")?.claimedRewards).toBeCloseTo(7, 6);

    const perf = await manager.getPerformance(POOL.poolId, "GUSER1");
    expect(perf.status).toBe("ok");
    if (perf.status === "ok") {
      expect(perf.data.totalClaimedRewards).toBeCloseTo(7, 6);
      expect(perf.data.holdingDurationSeconds).toBe(14);
    }
  });

  it("enforces lock duration and handles zero-claim & contract failures safely", async () => {
    let clock = 5_000;
    const manager = new StakingPoolManager({ now: () => clock });
    manager.registerPool({ ...POOL, lockDurationSeconds: 60 });

    await manager.stake({ poolId: POOL.poolId, account: "GUSER2", amount: 500 });
    const lockedUnstake = await manager.unstake({
      poolId: POOL.poolId,
      account: "GUSER2",
      amount: 100,
    });
    expect(lockedUnstake.status).toBe("error");

    const forced = await manager.unstake({
      poolId: POOL.poolId,
      account: "GUSER2",
      amount: 100,
      forceUnlock: true,
    });
    expect(forced.status).toBe("ok");

    // Zero pending claim should succeed safely with 0
    const zeroClaim = await manager.claimRewards({
      poolId: POOL.poolId,
      account: "GUSER_EMPTY",
    });
    expect(zeroClaim.status).toBe("ok");
    if (zeroClaim.status === "ok") expect(zeroClaim.data.claimedAmount).toBe(0);

    // Excess unstake fails
    const excess = await manager.unstake({
      poolId: POOL.poolId,
      account: "GUSER2",
      amount: 9999,
      forceUnlock: true,
    });
    expect(excess.status).toBe("error");

    // Contract error path
    const failingManager = createStakingPoolManager({
      contractClient: {
        getPoolRates: async () => {
          throw new Error("RPC down");
        },
      },
    });
    const failRes = await failingManager.fetchPoolRates("missing");
    expect(failRes.status).toBe("error");
    clock += 1000;
  });
});
