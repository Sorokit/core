import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_FLASH_LOAN_FEE_BPS,
  buildFlashLoanSequence,
  calculateFlashLoanFee,
  createFlashLoanTracker,
  executeFlashLoan,
  validateFlashLoanRepayment,
} from "./flashLoans";
import type { FlashLoanBuildParams } from "./flashLoans";

const BASE_PARAMS: FlashLoanBuildParams = {
  loanId: "loan_1",
  borrower: "GBORROWER1",
  poolContractId: "CPOOL_FLASH",
  receiverContractId: "CRECEIVER",
  asset: { code: "USDC", contractId: "CUSDC" },
  amount: 10_000,
  feeBps: 9,
  gasFeeEstimate: 0.5,
  poolLiquidity: 50_000,
  expectedReturnAmount: 10_150,
  useAction: {
    contractId: "CARB_ROUTER",
    method: "execute_arbitrage",
    args: { minProfit: "10" },
  },
};

describe("flash loan helpers (#1152)", () => {
  it("calculates protocol fees and validates repayment sufficiency", () => {
    const feeRes = calculateFlashLoanFee(10_000, DEFAULT_FLASH_LOAN_FEE_BPS, 1);
    expect(feeRes.status).toBe("ok");
    if (feeRes.status === "ok") {
      expect(feeRes.data.protocolFee).toBeCloseTo(9, 8);
      expect(feeRes.data.totalRepayment).toBeCloseTo(10_009, 8);
      expect(feeRes.data.netRequiredProceeds).toBeCloseTo(10_010, 8);
    }

    const okRepay = validateFlashLoanRepayment(10_000, 10_050, 9, 1);
    expect(okRepay.status).toBe("ok");
    if (okRepay.status === "ok") {
      expect(okRepay.data.sufficient).toBe(true);
      expect(okRepay.data.shortfall).toBe(0);
      expect(okRepay.data.netProfit).toBeCloseTo(40, 8);
    }

    const shortRepay = validateFlashLoanRepayment(10_000, 10_002, 9, 1);
    expect(shortRepay.status).toBe("ok");
    if (shortRepay.status === "ok") {
      expect(shortRepay.data.sufficient).toBe(false);
      expect(shortRepay.data.shortfall).toBeCloseTo(7, 8);
    }

    expect(calculateFlashLoanFee(0).status).toBe("error");
    expect(calculateFlashLoanFee(100, 20_000).status).toBe("error");
    expect(validateFlashLoanRepayment(100, -1).status).toBe("error");
  });

  it("constructs an atomic 3-operation borrow -> use -> repay sequence", () => {
    const seqRes = buildFlashLoanSequence(BASE_PARAMS);
    expect(seqRes.status).toBe("ok");
    if (seqRes.status === "ok") {
      expect(seqRes.data.atomic).toBe(true);
      expect(seqRes.data.isValid).toBe(true);
      expect(seqRes.data.operations).toHaveLength(3);
      expect(seqRes.data.operations.map((op) => op.phase)).toEqual([
        "borrow",
        "use",
        "repay",
      ]);
      expect(seqRes.data.operations[0].amount).toBe("10000.0000000");
      expect(seqRes.data.operations[2].amount).toBe("10009.0000000");
    }

    // Exceeding pool liquidity returns error
    const tooBig = buildFlashLoanSequence({ ...BASE_PARAMS, amount: 100_000 });
    expect(tooBig.status).toBe("error");

    // Unprofitable return marks sequence invalid with warning
    const invalidSeq = buildFlashLoanSequence({
      ...BASE_PARAMS,
      loanId: "loan_bad",
      expectedReturnAmount: 10_001,
    });
    expect(invalidSeq.status).toBe("ok");
    if (invalidSeq.status === "ok") {
      expect(invalidSeq.data.isValid).toBe(false);
      expect(invalidSeq.data.warnings.length).toBeGreaterThan(0);
    }
  });

  it("tracks state transitions and executes profitable flash loans", async () => {
    let clock = 1000;
    const tracker = createFlashLoanTracker(() => (clock += 100));

    const res = await executeFlashLoan(
      BASE_PARAMS,
      {
        simulate: vi.fn(async () => ({ ok: true, expectedOutput: 10_150 })),
        execute: vi.fn(async () => ({ txHash: "tx_fl_1", actualReturnAmount: 10_160 })),
      },
      tracker,
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.data.txHash).toBe("tx_fl_1");
      expect(res.data.netProfit).toBeCloseTo(150.5, 6);
      expect(res.data.state?.status).toBe("repaid");
      expect(res.data.state?.transitions.map((t) => t.to)).toEqual([
        "pending",
        "borrowed",
        "executing",
        "repaid",
      ]);
    }

    expect(tracker.getStats().repaid).toBe(1);
    expect(tracker.getStats().totalFeesPaid).toBeCloseTo(9, 8);
    expect(tracker.listLoans("repaid")).toHaveLength(1);
  });

  it("records reverted and failed states when validation, simulation, or execution fails", async () => {
    const tracker = createFlashLoanTracker();

    const simFail = await executeFlashLoan(
      { ...BASE_PARAMS, loanId: "loan_sim_fail" },
      {
        simulate: async () => ({ ok: false, reason: "Slippage too high" }),
        execute: async () => ({ txHash: "unused" }),
      },
      tracker,
    );
    expect(simFail.status).toBe("error");
    expect(tracker.getLoan("loan_sim_fail")?.status).toBe("reverted");

    const execFail = await executeFlashLoan(
      { ...BASE_PARAMS, loanId: "loan_exec_fail" },
      {
        execute: async () => {
          throw new Error("tx rejected");
        },
      },
      tracker,
    );
    expect(execFail.status).toBe("error");
    expect(tracker.getLoan("loan_exec_fail")?.status).toBe("failed");

    // Rejects invalid state transitions out of terminal states
    const badTransition = tracker.transitionState("loan_exec_fail", "repaid");
    expect(badTransition.status).toBe("error");
    expect(tracker.getStats().reverted).toBe(1);
    expect(tracker.getStats().failed).toBe(1);
  });
});
