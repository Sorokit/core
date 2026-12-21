import { describe, it, expect, vi } from "vitest";
import {
  buildCompoundFarmSequence,
  buildEnterFarmSequence,
  buildExitFarmSequence,
  calculateYieldFarmApy,
  calculateYieldReturns,
  createYieldFarmTracker,
  fetchPoolApyData,
} from "./yieldFarming";
import type { YieldFarmDataProvider, YieldFarmPool } from "./yieldFarming";

const FARM: YieldFarmPool = {
  farmId: "farm_xlm_usdc",
  poolContractId: "CFARM123",
  lpToken: { code: "XLM-USDC-LP", contractId: "CLP123" },
  rewardTokens: [{ code: "SRK", contractId: "CSRK123" }],
  baseAprPercent: 12,
  rewardAprPercent: 24,
  tvlUsd: 500_000,
  compoundingPeriodsPerYear: 365,
  depositFeeBps: 25,
  withdrawalFeeBps: 50,
};

describe("yield farming helpers (#1150)", () => {
  it("calculates compounded APY, daily yield, and net returns with fees", () => {
    const apyRes = calculateYieldFarmApy(FARM);
    expect(apyRes.status).toBe("ok");
    if (apyRes.status === "ok") {
      expect(apyRes.data.totalAprPercent).toBe(36);
      expect(apyRes.data.effectiveApyPercent).toBeGreaterThan(43);
      expect(apyRes.data.dailyYieldPercent).toBeCloseTo(36 / 365, 6);
    }

    const retRes = calculateYieldReturns({
      farmId: FARM.farmId,
      principalUsd: 1000,
      baseAprPercent: 12,
      rewardAprPercent: 24,
      durationDays: 365,
      depositFeeBps: 25,
      withdrawalFeeBps: 50,
    });
    expect(retRes.status).toBe("ok");
    if (retRes.status === "ok") {
      expect(retRes.data.feesUsd).toBeGreaterThan(0);
      expect(retRes.data.netReturnUsd).toBeLessThan(retRes.data.grossReturnUsd);
      expect(retRes.data.totalValueUsd).toBeGreaterThan(1000);
      expect(retRes.data.roiPercent).toBeGreaterThan(40);
    }

    expect(
      calculateYieldReturns({
        farmId: "f",
        principalUsd: 0,
        baseAprPercent: 10,
        rewardAprPercent: 0,
        durationDays: 10,
      }).status,
    ).toBe("error");
    expect(
      calculateYieldFarmApy({
        farmId: "",
        baseAprPercent: 10,
        rewardAprPercent: 10,
      }).status,
    ).toBe("error");
  });

  it("queries pool APY data from a provider", async () => {
    const provider: YieldFarmDataProvider = {
      getPoolApyData: vi.fn(async () => ({
        baseAprPercent: 8,
        rewardAprPercent: 12,
        tvlUsd: 1_000_000,
      })),
    };
    const res = await fetchPoolApyData(FARM.farmId, provider);
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.data.totalAprPercent).toBe(20);
    }

    const errRes = await fetchPoolApyData(FARM.farmId, {
      getPoolApyData: async () => {
        throw new Error("timeout");
      },
    });
    expect(errRes.status).toBe("error");
  });

  it("builds multi-step enter, compound, and exit sequences", () => {
    const enterSimple = buildEnterFarmSequence({
      account: "GUSER1",
      pool: FARM,
      lpAmount: 100,
    });
    expect(enterSimple.status).toBe("ok");
    if (enterSimple.status === "ok") {
      expect(enterSimple.data.steps.map((s) => s.operation)).toEqual([
        "approve_token",
        "deposit_lp",
      ]);
      expect(enterSimple.data.warnings).toHaveLength(1);
    }

    const enterWithLiquidity = buildEnterFarmSequence({
      account: "GUSER1",
      pool: FARM,
      lpAmount: 100,
      addLiquidity: {
        routerContractId: "CROUTER",
        tokenA: { code: "XLM" },
        tokenB: { code: "USDC", contractId: "CUSDC" },
        amountA: 500,
        amountB: 50,
      },
    });
    expect(enterWithLiquidity.status).toBe("ok");
    if (enterWithLiquidity.status === "ok") {
      expect(enterWithLiquidity.data.steps.map((s) => s.operation)).toEqual([
        "approve_token",
        "approve_token",
        "add_liquidity",
        "approve_token",
        "deposit_lp",
      ]);
      expect(enterWithLiquidity.data.steps[4]?.dependsOn).toEqual([3]);
    }

    const compound = buildCompoundFarmSequence({
      account: "GUSER1",
      pool: FARM,
      rewardAsset: { code: "SRK" },
      rewardAmount: 25,
      routerContractId: "CROUTER",
    });
    expect(compound.status).toBe("ok");
    if (compound.status === "ok") {
      expect(compound.data.steps.map((s) => s.operation)).toEqual([
        "harvest_rewards",
        "swap_rewards",
        "add_liquidity",
        "deposit_lp",
      ]);
    }

    const exit = buildExitFarmSequence({
      account: "GUSER1",
      pool: FARM,
      lpAmount: 100,
      harvestFirst: true,
      unwrapLp: true,
      routerContractId: "CROUTER",
    });
    expect(exit.status).toBe("ok");
    if (exit.status === "ok") {
      expect(exit.data.steps.map((s) => s.operation)).toEqual([
        "harvest_rewards",
        "withdraw_lp",
        "remove_liquidity",
      ]);
      expect(exit.data.warnings).toHaveLength(1);
    }

    expect(
      buildEnterFarmSequence({ account: "", pool: FARM, lpAmount: 10 }).status,
    ).toBe("error");
    expect(
      buildCompoundFarmSequence({
        account: "G1",
        pool: FARM,
        rewardAsset: { code: "SRK" },
        rewardAmount: 0,
      }).status,
    ).toBe("error");
    expect(
      buildExitFarmSequence({ account: "G1", pool: FARM, lpAmount: -5 }).status,
    ).toBe("error");
  });

  it("tracks farming positions, rewards, harvests, and exits", async () => {
    let now = 10_000;
    const tracker = createYieldFarmTracker(() => now);
    expect(tracker.registerFarm(FARM).status).toBe("ok");
    expect(tracker.getFarm(FARM.farmId)?.farmId).toBe(FARM.farmId);

    const refreshRes = await tracker.refreshFarmApy(FARM.farmId, {
      getPoolApyData: async () => ({
        baseAprPercent: 15,
        rewardAprPercent: 30,
        tvlUsd: 750_000,
      }),
    });
    expect(refreshRes.status).toBe("ok");
    if (refreshRes.status === "ok") expect(refreshRes.data.totalAprPercent).toBe(45);

    const openRes = tracker.openPosition({
      farmId: FARM.farmId,
      account: "GUSER1",
      lpAmount: 200,
      principalUsd: 2000,
    });
    expect(openRes.status).toBe("ok");
    if (openRes.status !== "ok") return;
    const posId = openRes.data.positionId;

    expect(tracker.accruePositionRewards(posId, { SRK: 15, XLM: 2 }).status).toBe("ok");
    now += 5_000;
    const harvestRes = tracker.harvestPositionRewards(posId);
    expect(harvestRes.status).toBe("ok");
    if (harvestRes.status === "ok") {
      expect(harvestRes.data.harvested).toEqual({ SRK: 15, XLM: 2 });
      expect(harvestRes.data.position.harvestedRewards.SRK).toBe(15);
    }

    expect(tracker.accruePositionRewards(posId, { SRK: 5 }).status).toBe("ok");
    expect(tracker.getTotalRewardsByToken("GUSER1")).toEqual({ SRK: 20, XLM: 2 });

    const closeRes = tracker.closePosition(posId);
    expect(closeRes.status).toBe("ok");
    if (closeRes.status === "ok") {
      expect(closeRes.data.status).toBe("exited");
      expect(closeRes.data.lpAmount).toBe(0);
    }

    expect(tracker.listPositions({ status: "exited" })).toHaveLength(1);
    expect(tracker.accruePositionRewards(posId, { SRK: 1 }).status).toBe("error");
    expect(tracker.getPosition(posId)?.harvestedRewards.SRK).toBe(20);
  });
});
