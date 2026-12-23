/**
 * Flash Loan Pattern Support (#1152)
 *
 * Constructs atomic 3-operation flash loan sequences (borrow -> use -> repay),
 * calculates flash loan protocol fees and required repayment amounts,
 * tracks flash loan lifecycle state transitions, and coordinates execution.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export const DEFAULT_FLASH_LOAN_FEE_BPS = 9; // 0.09%

export type FlashLoanStatus =
  | "pending"
  | "borrowed"
  | "executing"
  | "repaid"
  | "reverted"
  | "failed";

export interface FlashLoanAsset {
  code: string;
  issuer?: string | undefined;
  contractId?: string | undefined;
}

export interface FlashLoanFeeBreakdown {
  principal: number;
  feeBps: number;
  protocolFee: number;
  gasFeeEstimate: number;
  totalRepayment: number;
  netRequiredProceeds: number;
}

export interface FlashLoanActionOperation {
  contractId: string;
  method: string;
  args?: Record<string, unknown> | undefined;
  description?: string | undefined;
}

export interface FlashLoanOperation {
  index: number;
  phase: "borrow" | "use" | "repay";
  contractId: string;
  method: string;
  asset: FlashLoanAsset;
  amount: string;
  args: Record<string, unknown>;
}

export interface FlashLoanSequence {
  loanId: string;
  borrower: string;
  poolContractId: string;
  receiverContractId: string;
  asset: FlashLoanAsset;
  borrowAmount: number;
  feeBreakdown: FlashLoanFeeBreakdown;
  atomic: true;
  operations: [FlashLoanOperation, FlashLoanOperation, FlashLoanOperation];
  isValid: boolean;
  warnings: string[];
}

export interface FlashLoanBuildParams {
  loanId?: string | undefined;
  borrower: string;
  poolContractId: string;
  receiverContractId: string;
  asset: FlashLoanAsset;
  amount: number;
  feeBps?: number | undefined;
  gasFeeEstimate?: number | undefined;
  poolLiquidity?: number | undefined;
  expectedReturnAmount?: number | undefined;
  useAction: FlashLoanActionOperation;
}

export interface FlashLoanStateTransition {
  from: FlashLoanStatus | null;
  to: FlashLoanStatus;
  timestamp: number;
  note?: string | undefined;
}

export interface FlashLoanStateRecord {
  loanId: string;
  borrower: string;
  poolContractId: string;
  asset: FlashLoanAsset;
  borrowAmount: number;
  repayAmount: number;
  feeAmount: number;
  status: FlashLoanStatus;
  createdAt: number;
  updatedAt: number;
  txHash?: string | undefined;
  error?: string | undefined;
  transitions: FlashLoanStateTransition[];
}

export interface FlashLoanStats {
  total: number;
  repaid: number;
  reverted: number;
  failed: number;
  active: number;
  totalVolume: number;
  totalFeesPaid: number;
}

export interface FlashLoanExecutionCallbacks {
  simulate?: (
    sequence: FlashLoanSequence,
  ) => Promise<{ ok: boolean; expectedOutput?: number | undefined; reason?: string | undefined }>;
  execute: (
    sequence: FlashLoanSequence,
  ) => Promise<{ txHash: string; actualReturnAmount?: number | undefined }>;
}

export interface FlashLoanExecutionResult {
  sequence: FlashLoanSequence;
  txHash: string;
  netProfit: number;
  state?: FlashLoanStateRecord | undefined;
}

const VALID_TRANSITIONS: Record<FlashLoanStatus, ReadonlySet<FlashLoanStatus>> = {
  pending: new Set(["borrowed", "reverted", "failed"]),
  borrowed: new Set(["executing", "reverted", "failed"]),
  executing: new Set(["repaid", "reverted", "failed"]),
  repaid: new Set(),
  reverted: new Set(),
  failed: new Set(),
};

let loanCounter = 0;

function isPositiveFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Calculate flash loan protocol fee, total repayment, and minimum required proceeds.
 */
export function calculateFlashLoanFee(
  principal: number,
  feeBps = DEFAULT_FLASH_LOAN_FEE_BPS,
  gasFeeEstimate = 0,
): SorokitResult<FlashLoanFeeBreakdown> {
  if (!isPositiveFinite(principal)) {
    return err(SorokitErrorCode.VALIDATION, "principal must be a positive finite number");
  }
  if (!isNonNegativeFinite(feeBps) || feeBps > 10_000) {
    return err(SorokitErrorCode.VALIDATION, "feeBps must be between 0 and 10000");
  }
  if (!isNonNegativeFinite(gasFeeEstimate)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "gasFeeEstimate must be a non-negative finite number",
    );
  }

  const protocolFee = (principal * feeBps) / 10_000;
  const totalRepayment = principal + protocolFee;
  const netRequiredProceeds = totalRepayment + gasFeeEstimate;

  return ok({
    principal,
    feeBps,
    protocolFee,
    gasFeeEstimate,
    totalRepayment,
    netRequiredProceeds,
  });
}

/**
 * Verify that expected proceeds cover the flash loan principal + fee.
 */
export function validateFlashLoanRepayment(
  borrowAmount: number,
  expectedReturnAmount: number,
  feeBps = DEFAULT_FLASH_LOAN_FEE_BPS,
  gasFeeEstimate = 0,
): SorokitResult<{
  sufficient: boolean;
  shortfall: number;
  netProfit: number;
  feeBreakdown: FlashLoanFeeBreakdown;
}> {
  if (!isNonNegativeFinite(expectedReturnAmount)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "expectedReturnAmount must be a non-negative finite number",
    );
  }
  const feeRes = calculateFlashLoanFee(borrowAmount, feeBps, gasFeeEstimate);
  if (feeRes.status === "error") {
    return err(feeRes.error.code, feeRes.error.message);
  }
  const feeBreakdown = feeRes.data;
  const sufficient = expectedReturnAmount >= feeBreakdown.totalRepayment;
  const shortfall = Math.max(0, feeBreakdown.totalRepayment - expectedReturnAmount);
  const netProfit = expectedReturnAmount - feeBreakdown.netRequiredProceeds;

  return ok({
    sufficient,
    shortfall,
    netProfit,
    feeBreakdown,
  });
}

/**
 * Construct an atomic 3-operation flash loan sequence: borrow -> use -> repay.
 */
export function buildFlashLoanSequence(
  params: FlashLoanBuildParams,
): SorokitResult<FlashLoanSequence> {
  if (!params.borrower.trim()) {
    return err(SorokitErrorCode.INVALID_ADDRESS, "borrower address is required");
  }
  if (!params.poolContractId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "poolContractId is required");
  }
  if (!params.receiverContractId.trim()) {
    return err(SorokitErrorCode.VALIDATION, "receiverContractId is required");
  }
  if (!params.asset.code.trim()) {
    return err(SorokitErrorCode.VALIDATION, "asset.code is required");
  }
  if (!params.useAction.contractId.trim() || !params.useAction.method.trim()) {
    return err(
      SorokitErrorCode.VALIDATION,
      "useAction.contractId and useAction.method are required",
    );
  }
  if (!isPositiveFinite(params.amount)) {
    return err(SorokitErrorCode.VALIDATION, "amount must be a positive finite number");
  }
  if (params.poolLiquidity !== undefined) {
    if (!isNonNegativeFinite(params.poolLiquidity)) {
      return err(
        SorokitErrorCode.VALIDATION,
        "poolLiquidity must be a non-negative finite number",
      );
    }
    if (params.amount > params.poolLiquidity) {
      return err(
        SorokitErrorCode.ROUTER_INSUFFICIENT_LIQUIDITY,
        `Requested flash loan (${params.amount}) exceeds pool liquidity (${params.poolLiquidity})`,
      );
    }
  }

  const feeRes = calculateFlashLoanFee(
    params.amount,
    params.feeBps ?? DEFAULT_FLASH_LOAN_FEE_BPS,
    params.gasFeeEstimate ?? 0,
  );
  if (feeRes.status === "error") {
    return err(feeRes.error.code, feeRes.error.message);
  }
  const feeBreakdown = feeRes.data;

  const warnings: string[] = [];
  let isValid = true;
  if (params.expectedReturnAmount !== undefined) {
    const repayCheck = validateFlashLoanRepayment(
      params.amount,
      params.expectedReturnAmount,
      feeBreakdown.feeBps,
      feeBreakdown.gasFeeEstimate,
    );
    if (repayCheck.status === "error") {
      return err(repayCheck.error.code, repayCheck.error.message);
    }
    if (!repayCheck.data.sufficient) {
      isValid = false;
      warnings.push(
        `Expected return (${params.expectedReturnAmount}) is below required repayment (${feeBreakdown.totalRepayment})`,
      );
    } else if (repayCheck.data.netProfit <= 0) {
      warnings.push(
        `Flash loan is not net profitable after gas (${repayCheck.data.netProfit.toFixed(7)})`,
      );
    }
  }

  loanCounter += 1;
  const loanId = params.loanId?.trim() || `fl_${loanCounter}`;
  const operations: [FlashLoanOperation, FlashLoanOperation, FlashLoanOperation] = [
    {
      index: 0,
      phase: "borrow",
      contractId: params.poolContractId,
      method: "flash_borrow",
      asset: { ...params.asset },
      amount: params.amount.toFixed(7),
      args: {
        receiver: params.receiverContractId,
        borrower: params.borrower,
        asset: params.asset.contractId ?? params.asset.code,
        amount: params.amount.toFixed(7),
      },
    },
    {
      index: 1,
      phase: "use",
      contractId: params.useAction.contractId,
      method: params.useAction.method,
      asset: { ...params.asset },
      amount: params.amount.toFixed(7),
      args: { ...(params.useAction.args ?? {}) },
    },
    {
      index: 2,
      phase: "repay",
      contractId: params.poolContractId,
      method: "flash_repay",
      asset: { ...params.asset },
      amount: feeBreakdown.totalRepayment.toFixed(7),
      args: {
        payer: params.receiverContractId,
        asset: params.asset.contractId ?? params.asset.code,
        principal: params.amount.toFixed(7),
        fee: feeBreakdown.protocolFee.toFixed(7),
        totalRepayment: feeBreakdown.totalRepayment.toFixed(7),
      },
    },
  ];

  return ok({
    loanId,
    borrower: params.borrower,
    poolContractId: params.poolContractId,
    receiverContractId: params.receiverContractId,
    asset: { ...params.asset },
    borrowAmount: params.amount,
    feeBreakdown,
    atomic: true,
    operations,
    isValid,
    warnings,
  });
}

function cloneLoanRecord(record: FlashLoanStateRecord): FlashLoanStateRecord {
  return {
    ...record,
    asset: { ...record.asset },
    transitions: record.transitions.map((t) => ({ ...t })),
  };
}

/**
 * Tracks flash loan lifecycle states and transitions across executions.
 */
export class FlashLoanStateTracker {
  private readonly nowFn: () => number;
  private readonly loans = new Map<string, FlashLoanStateRecord>();

  constructor(now?: () => number) {
    this.nowFn = now ?? (() => Date.now());
  }

  createLoan(sequence: FlashLoanSequence): SorokitResult<FlashLoanStateRecord> {
    if (this.loans.has(sequence.loanId)) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Flash loan "${sequence.loanId}" is already tracked`,
      );
    }
    const ts = this.nowFn();
    const record: FlashLoanStateRecord = {
      loanId: sequence.loanId,
      borrower: sequence.borrower,
      poolContractId: sequence.poolContractId,
      asset: { ...sequence.asset },
      borrowAmount: sequence.borrowAmount,
      repayAmount: sequence.feeBreakdown.totalRepayment,
      feeAmount: sequence.feeBreakdown.protocolFee,
      status: "pending",
      createdAt: ts,
      updatedAt: ts,
      transitions: [{ from: null, to: "pending", timestamp: ts }],
    };
    this.loans.set(sequence.loanId, record);
    return ok(cloneLoanRecord(record));
  }

  transitionState(
    loanId: string,
    nextStatus: FlashLoanStatus,
    meta: { txHash?: string | undefined; error?: string | undefined; note?: string | undefined } = {},
  ): SorokitResult<FlashLoanStateRecord> {
    const record = this.loans.get(loanId);
    if (!record) {
      return err(SorokitErrorCode.VALIDATION, `Flash loan "${loanId}" not found`);
    }
    if (!VALID_TRANSITIONS[record.status].has(nextStatus)) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Invalid flash loan transition from "${record.status}" to "${nextStatus}"`,
      );
    }
    const ts = this.nowFn();
    const transition: FlashLoanStateTransition = {
      from: record.status,
      to: nextStatus,
      timestamp: ts,
      ...(meta.note !== undefined ? { note: meta.note } : {}),
    };
    record.status = nextStatus;
    record.updatedAt = ts;
    if (meta.txHash !== undefined) record.txHash = meta.txHash;
    if (meta.error !== undefined) record.error = meta.error;
    record.transitions.push(transition);
    return ok(cloneLoanRecord(record));
  }

  getLoan(loanId: string): FlashLoanStateRecord | undefined {
    const record = this.loans.get(loanId);
    return record ? cloneLoanRecord(record) : undefined;
  }

  listLoans(status?: FlashLoanStatus): FlashLoanStateRecord[] {
    const out: FlashLoanStateRecord[] = [];
    for (const record of this.loans.values()) {
      if (status !== undefined && record.status !== status) continue;
      out.push(cloneLoanRecord(record));
    }
    return out;
  }

  getStats(): FlashLoanStats {
    let repaid = 0;
    let reverted = 0;
    let failed = 0;
    let active = 0;
    let totalVolume = 0;
    let totalFeesPaid = 0;

    for (const r of this.loans.values()) {
      if (r.status === "repaid") {
        repaid += 1;
        totalVolume += r.borrowAmount;
        totalFeesPaid += r.feeAmount;
      } else if (r.status === "reverted") {
        reverted += 1;
      } else if (r.status === "failed") {
        failed += 1;
      } else {
        active += 1;
      }
    }

    return {
      total: this.loans.size,
      repaid,
      reverted,
      failed,
      active,
      totalVolume,
      totalFeesPaid,
    };
  }
}

export function createFlashLoanTracker(now?: () => number): FlashLoanStateTracker {
  return new FlashLoanStateTracker(now);
}

/**
 * Build, validate, optionally simulate, and execute an atomic flash loan sequence.
 */
export async function executeFlashLoan(
  params: FlashLoanBuildParams,
  callbacks: FlashLoanExecutionCallbacks,
  tracker?: FlashLoanStateTracker,
): Promise<SorokitResult<FlashLoanExecutionResult>> {
  const seqRes = buildFlashLoanSequence(params);
  if (seqRes.status === "error") {
    return err(seqRes.error.code, seqRes.error.message, seqRes.error.cause);
  }
  const sequence = seqRes.data;

  if (tracker) {
    const createRes = tracker.createLoan(sequence);
    if (createRes.status === "error") {
      return err(createRes.error.code, createRes.error.message);
    }
  }

  if (!sequence.isValid) {
    const reason = sequence.warnings.join("; ") || "Flash loan sequence failed validation";
    tracker?.transitionState(sequence.loanId, "reverted", { error: reason });
    return err(SorokitErrorCode.TX_BUILD_FAILED, reason);
  }

  tracker?.transitionState(sequence.loanId, "borrowed");
  tracker?.transitionState(sequence.loanId, "executing");

  if (callbacks.simulate) {
    try {
      const sim = await callbacks.simulate(sequence);
      if (!sim.ok) {
        const reason = sim.reason ?? "Flash loan simulation failed";
        tracker?.transitionState(sequence.loanId, "reverted", { error: reason });
        return err(SorokitErrorCode.TX_SIMULATE_FAILED, reason);
      }
      if (
        sim.expectedOutput !== undefined &&
        sim.expectedOutput < sequence.feeBreakdown.totalRepayment
      ) {
        const reason = `Simulated output (${sim.expectedOutput}) is insufficient to repay (${sequence.feeBreakdown.totalRepayment})`;
        tracker?.transitionState(sequence.loanId, "reverted", { error: reason });
        return err(SorokitErrorCode.TX_SIMULATE_FAILED, reason);
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "Simulation error";
      tracker?.transitionState(sequence.loanId, "reverted", { error: reason });
      return err(SorokitErrorCode.TX_SIMULATE_FAILED, reason, cause);
    }
  }

  try {
    const exec = await callbacks.execute(sequence);
    const actualReturn =
      exec.actualReturnAmount ??
      params.expectedReturnAmount ??
      sequence.feeBreakdown.netRequiredProceeds;
    const netProfit = actualReturn - sequence.feeBreakdown.netRequiredProceeds;
    const stateRes = tracker?.transitionState(sequence.loanId, "repaid", {
      txHash: exec.txHash,
    });
    const state =
      stateRes && stateRes.status === "ok" ? stateRes.data : undefined;

    return ok({
      sequence,
      txHash: exec.txHash,
      netProfit,
      ...(state !== undefined ? { state } : {}),
    });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : "Flash loan execution failed";
    tracker?.transitionState(sequence.loanId, "failed", { error: reason });
    return err(SorokitErrorCode.TX_SUBMIT_FAILED, reason, cause);
  }
}
