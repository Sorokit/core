import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import type { SorokitCache } from "../shared/cache";
import { submitTransaction } from "./submitTransaction";
import type { TransactionResult } from "./types";

// ─── Types ─────────────────────────────────────────────────────────────────────

export type BatchTransactionStatusCode = "pending" | "success" | "failed";

export interface BatchTransactionStatus {
  /** The original signed XDR submitted */
  xdr: string;
  status: BatchTransactionStatusCode;
  /** Populated from TransactionResult.hash on success */
  hash?: string;
  /** Populated from SorokitError.message on failure */
  error?: string;
  ledger?: number;
  envelopeXdr?: string;
  resultXdr?: string;
  /** Wall-clock ms when this entry's submission attempt started (#839). */
  submittedAtMs?: number;
  /** Wall-clock ms when the submission attempt reached its outcome (#839). */
  confirmedAtMs?: number;
  /** Number of submit attempts recorded for this entry (#839). */
  attemptCount?: number;
}

export interface BatchSubmissionResult {
  /** true iff all transactions succeeded */
  ok: boolean;
  summary: "all_success" | "all_failed" | "partial_success";
  /** Count of entries with status === "success" */
  succeeded: number;
  /** Count of entries with status === "failed" */
  failed: number;
  transactions: BatchTransactionStatus[];
}

export interface BatchConfig {
  horizonUrl: string;
  networkPassphrase: string;
  /**
   * "sequential" (default) processes XDRs one at a time in order.
   * "parallel" fires all requests concurrently with Promise.allSettled.
   */
  mode?: "sequential" | "parallel";
  /** Optional cache passed through to submitTransaction */
  cache?: SorokitCache;
}

export type RetryStrategy = "none" | "retry_failed" | "retry_all";

export interface RollbackInstruction {
  xdr: string;
  hash?: string;
  reason: string;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

function applyResult(
  entry: BatchTransactionStatus,
  result: SorokitResult<TransactionResult>,
): void {
  entry.attemptCount = (entry.attemptCount ?? 0) + 1;
  entry.confirmedAtMs = Date.now();
  if (result.status === "ok") {
    entry.status = "success";
    entry.hash = result.data.hash;
    if (result.data.ledger !== undefined) entry.ledger = result.data.ledger;
    if (result.data.envelopeXdr !== undefined) entry.envelopeXdr = result.data.envelopeXdr;
    if (result.data.resultXdr !== undefined) entry.resultXdr = result.data.resultXdr;
  } else {
    entry.status = "failed";
    entry.error = result.error.message;
  }
}

function applyRejection(
  entry: BatchTransactionStatus,
  reason: unknown,
): void {
  entry.attemptCount = (entry.attemptCount ?? 0) + 1;
  entry.confirmedAtMs = Date.now();
  entry.status = "failed";
  entry.error =
    reason instanceof Error
      ? (reason as Error).message
      : String(reason);
}

function buildSummary(entries: BatchTransactionStatus[]): BatchSubmissionResult {
  const succeeded = entries.filter((e) => e.status === "success").length;
  const failed = entries.filter((e) => e.status === "failed").length;
  let summary: BatchSubmissionResult["summary"];
  if (failed === 0) {
    summary = "all_success";
  } else if (succeeded === 0) {
    summary = "all_failed";
  } else {
    summary = "partial_success";
  }
  return {
    ok: summary === "all_success",
    summary,
    succeeded,
    failed,
    transactions: entries,
  };
}

// ─── Public functions ──────────────────────────────────────────────────────────

/**
 * Submit a batch of signed transaction XDRs to the Stellar network.
 *
 * By default (mode: "sequential") XDRs are submitted one at a time in order —
 * the safe default for transactions sharing a source account, where sequence
 * numbers must be incremented in order.
 *
 * With mode: "parallel", all XDRs are submitted concurrently via
 * Promise.allSettled — suitable for independent transactions from different
 * source accounts.
 *
 * Failed individual submissions set status: "failed" on the corresponding
 * entry and do not abort the rest of the batch. Every entry — success or
 * failure — records #839 timing metadata (`submittedAtMs`, `confirmedAtMs`,
 * `attemptCount`).
 *
 * @param transactions - Array of signed transaction XDRs to submit.
 * @param config       - Horizon URL, network passphrase, mode, and optional cache.
 * @returns `ok(BatchSubmissionResult)` on completion (even with partial failures),
 *          or `err(TX_SUBMIT_FAILED)` when the input is invalid.
 */
export async function submitBatch(
  transactions: string[],
  config: BatchConfig,
): Promise<SorokitResult<BatchSubmissionResult>> {
  // Input validation
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return err(
      SorokitErrorCode.TX_SUBMIT_FAILED,
      "transactions must be a non-empty array",
    );
  }
  if (!config.horizonUrl) {
    return err(
      SorokitErrorCode.TX_SUBMIT_FAILED,
      "config.horizonUrl must be a non-empty string",
    );
  }
  if (!config.networkPassphrase) {
    return err(
      SorokitErrorCode.TX_SUBMIT_FAILED,
      "config.networkPassphrase must be a non-empty string",
    );
  }

  const entries: BatchTransactionStatus[] = transactions.map((xdr) => ({
    xdr,
    status: "pending",
  }));

  if (config.mode === "parallel") {
    // Submit all concurrently and collect results. Timing is stamped on each
    // entry independently so parallel ordering never affects metadata (#839).
    const settled = await Promise.all(
      entries.map(async (entry): Promise<void> => {
        entry.submittedAtMs = Date.now();
        try {
          const result = await submitTransaction(
            config.horizonUrl,
            config.networkPassphrase,
            entry.xdr,
            config.cache,
          );
          applyResult(entry, result);
        } catch (reason) {
          applyRejection(entry, reason);
        }
      }),
    );
    void settled;
  } else {
    // Sequential (default): submit one at a time in order
    for (const entry of entries) {
      entry.submittedAtMs = Date.now();
      const result = await submitTransaction(
        config.horizonUrl,
        config.networkPassphrase,
        entry.xdr,
        config.cache,
      );
      applyResult(entry, result);
    }
  }

  return ok(buildSummary(entries));
}

/**
 * Whether every transaction in the batch succeeded.
 * Stellar does not natively support atomic multi-transaction batches,
 * so "atomic" here means "all or nothing from the caller's perspective".
 * Wrapped in a SorokitResult so callers can branch on status uniformly.
 */
export function wasAtomicExecuted(
  result: BatchSubmissionResult,
): SorokitResult<boolean> {
  return ok(result.summary === "all_success");
}

/**
 * Recommend a retry strategy based on the submission outcome.
 * - "none"         — all succeeded; nothing to retry.
 * - "retry_failed" — partial success; only failed entries should be retried.
 * - "retry_all"    — all failed; re-submit the entire batch.
 * Returned as `ok({ strategy })` for SorokitResult-consistent handling.
 */
export function suggestRetryStrategy(
  result: BatchSubmissionResult,
): SorokitResult<{ strategy: RetryStrategy }> {
  if (result.summary === "all_success") return ok({ strategy: "none" });
  if (result.summary === "all_failed") return ok({ strategy: "retry_all" });
  return ok({ strategy: "retry_failed" });
}

/**
 * One RollbackInstruction per *successful* transaction in the batch when at
 * least one transaction failed (partial failure scenario). If all
 * transactions succeeded or all failed, returns an empty array (nothing to
 * roll back in either clean case). Wrapped in a SorokitResult.
 */
export function generateRollbackInstructions(
  result: BatchSubmissionResult,
): SorokitResult<RollbackInstruction[]> {
  if (result.summary !== "partial_success") return ok([]);
  return ok(
    result.transactions
      .filter((tx) => tx.status === "success")
      .map((tx) => {
        const instruction: RollbackInstruction = {
          xdr: tx.xdr,
          reason:
            "Transaction succeeded but batch partially failed — manual reversal may be required.",
        };
        if (tx.hash !== undefined) instruction.hash = tx.hash;
        return instruction;
      }),
  );
}
