/**
 * Rate-limited batch transaction submission (#1092).
 *
 * Complements `batchSubmitter.ts` (fire-and-forget sequential/parallel
 * submission) with a high-volume-oriented pipeline that:
 *
 * - paces submissions to a configurable rate (~1 TX/sec by default, per the
 *   Horizon rate-limit guidance baked into the issue),
 * - retries retryable failures with exponential backoff,
 * - tracks success/failure per transaction with attempt counts,
 * - reports progress after every attempt and terminal transition,
 * - supports mid-flight cancellation of the remaining batch.
 *
 * The existing `batchSubmitter.submitBatch` remains untouched; this module is
 * the rate-limited/cancellable upgrade path for batch payments and account
 * funding workloads.
 */

import { sleep } from "../shared";
import type { SorokitCache } from "../shared/cache";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { submitTransaction } from "./submitTransaction";
import type { TransactionResult } from "./types";

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Default submission pace. Horizon's lab environment rate limits make
 * ~1 TX/sec the safe default for high-volume batches (#1092 implementation
 * note: "Limit: ~1 TX/sec to avoid rate limits").
 */
export const DEFAULT_BATCH_SUBMISSIONS_PER_SECOND = 1;

/** Retry budget *in addition to* the first attempt (default 2). */
export const DEFAULT_BATCH_MAX_RETRIES = 2;

/** Base delay for the first retry; doubles on every subsequent retry. */
export const DEFAULT_BATCH_RETRY_BACKOFF_MS = 250;

/** Hard ceiling on a single batch, matching MAX_OPERATIONS_PER_TRANSACTION scale. */
export const MAX_BATCH_SUBMIT_SIZE = 1_000;

// ─── Types ────────────────────────────────────────────────────────────────────

/** One transaction to submit. `id` is caller-supplied or auto-generated. */
export interface BatchSubmitItem {
  /** Signed transaction XDR. */
  xdr: string;
  /** Optional caller-assigned identifier used in results and progress events. */
  id?: string;
}

export type BatchSubmitItemStatus =
  | "pending"
  | "submitting"
  | "success"
  | "failed"
  | "cancelled";

/** Terminal/attempt outcome for a single batch item. */
export interface BatchSubmitItemResult {
  /** Caller-supplied id or `batch-<index>`. */
  id: string;
  /** Signed XDR that was submitted. */
  xdr: string;
  status: BatchSubmitItemStatus;
  /** Number of submit attempts made (retries included). */
  attempts: number;
  /** Set once the item reached a terminal outcome. */
  finishedAt?: number;
  /** Populated from TransactionResult.hash on success. */
  hash?: string;
  ledger?: number;
  envelopeXdr?: string;
  resultXdr?: string;
  /** SorokitErrorCode of the last failed attempt, when failed. */
  errorCode?: SorokitErrorCode;
  /** Human-readable error of the last failed attempt, when failed. */
  error?: string;
}

/** Immutable progress snapshot emitted via `onProgress`. */
export interface BatchSubmitProgress {
  /** Total number of items in the batch. */
  total: number;
  /** Items that reached a terminal outcome (success, failed, or cancelled). */
  completed: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  /** Items still pending or being retried. */
  pending: number;
  /** Index of the item most recently processed. */
  currentIndex: number | null;
  /** Id of the item most recently processed. */
  currentId: string | null;
  /** True while the batch is still running. */
  running: boolean;
}

export interface BatchSubmitReport {
  /** True iff every item succeeded and none were cancelled. */
  ok: boolean;
  summary: "all_success" | "all_failed" | "partial_success" | "cancelled";
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  /** Per-item results, in the original batch order. */
  results: BatchSubmitItemResult[];
  /** Wall-clock duration of the run in milliseconds. */
  durationMs: number;
}

export interface BatchSubmitConfig {
  horizonUrl: string;
  networkPassphrase: string;
  /**
   * Submission pace. Values ≤ 0 fall back to the default (1/sec).
   * The inter-submit interval is `1000 / submissionsPerSecond` ms.
   */
  submissionsPerSecond?: number;
  /** Additional retry attempts per item beyond the first (default 2). */
  maxRetries?: number;
  /** Base backoff delay in ms for the first retry (default 250). */
  retryBackoffMs?: number;
  /** Optional cache passed through to `submitTransaction`. */
  cache?: SorokitCache;
  /** Progress callback fired after every attempt and terminal transition. */
  onProgress?: (progress: BatchSubmitProgress) => void;
}

export interface BatchSubmitHandle {
  /** Resolves with the final report once every item reached a terminal state. */
  result: Promise<SorokitResult<BatchSubmitReport>>;
  /** Snapshot of live progress at any time. */
  readonly progress: BatchSubmitProgress;
  /** "running" until the batch drains or is cancelled. */
  readonly status: "running" | "completed" | "cancelled";
  /**
   * Request cancellation. Remaining unstarted (and not-yet-terminal) items
   * are marked "cancelled"; the in-flight attempt finishes normally.
   * Returns true when this call actually flipped the flag.
   */
  cancel(): boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Error codes worth retrying for batch submissions. */
const RETRYABLE_SUBMIT_CODES: ReadonlySet<SorokitErrorCode> = new Set([
  SorokitErrorCode.RATE_LIMITED,
  SorokitErrorCode.NETWORK_ERROR,
  SorokitErrorCode.OPERATION_TIMEOUT,
  SorokitErrorCode.SERVICE_UNAVAILABLE,
]);

/** Extract an HTTP status code from an unknown error cause, if present. */
function httpStatusOf(cause: unknown): number | undefined {
  if (cause === null || typeof cause !== "object") return undefined;
  const record = cause as Record<string, any>;
  const status = record.response?.status ?? record.status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Decide whether a failed submit outcome is transient and worth retrying.
 *
 * Considers the mapped SorokitErrorCode, the structured recovery guidance,
 * the underlying HTTP status (429/503/504), and the human-readable message —
 * Horizon mappers are not guaranteed to normalise 429s onto RATE_LIMITED.
 */
export function isRetryableSubmitFailure(failure: {
  code?: SorokitErrorCode;
  message?: string;
  cause?: unknown;
  recovery?: { retryable?: boolean };
}): boolean {
  if (failure.code !== undefined && RETRYABLE_SUBMIT_CODES.has(failure.code)) {
    return true;
  }
  if (failure.recovery?.retryable === true) return true;
  const status = httpStatusOf(failure.cause);
  if (status === 429 || status === 503 || status === 504) return true;
  const message = failure.message?.toLowerCase() ?? "";
  return /rate limit|429|timeout|timed out|temporarily unavailable|network/.test(message);
}

/** Whether a failed submit error code is transient and worth retrying. */
export function isRetryableSubmitError(code: SorokitErrorCode | undefined): boolean {
  return code !== undefined && RETRYABLE_SUBMIT_CODES.has(code);
}

/**
 * Exponential backoff for batch retries: `retryBackoffMs * 2^(attempt - 1)`,
 * where `attempt` is 1 for the *first* retry.
 */
export function computeBatchRetryDelay(attempt: number, baseMs = DEFAULT_BATCH_RETRY_BACKOFF_MS): number {
  const exponent = Math.max(0, Math.floor(attempt) - 1);
  return baseMs * 2 ** exponent;
}

/** Resolve the enforced interval between submit calls (ms). */
export function resolveBatchSubmitIntervalMs(
  submissionsPerSecond?: number,
): number {
  const rate =
    submissionsPerSecond !== undefined &&
    Number.isFinite(submissionsPerSecond) &&
    submissionsPerSecond > 0
      ? submissionsPerSecond
      : DEFAULT_BATCH_SUBMISSIONS_PER_SECOND;
  // Clamp to at most one submit per millisecond.
  return Math.max(1, Math.round(1_000 / rate));
}

function emptyProgress(total: number): BatchSubmitProgress {
  return {
    total,
    completed: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    pending: total,
    currentIndex: null,
    currentId: null,
    running: true,
  };
}

function summarise(report: Omit<BatchSubmitReport, "ok" | "summary">): Pick<BatchSubmitReport, "ok" | "summary"> {
  if (report.cancelled > 0) {
    return { ok: false, summary: "cancelled" };
  }
  if (report.failed === 0) return { ok: true, summary: "all_success" };
  if (report.succeeded === 0) return { ok: false, summary: "all_failed" };
  return { ok: false, summary: "partial_success" };
}

// ─── Core submission loop ─────────────────────────────────────────────────────

/**
 * Submit a batch of signed transactions with pacing, retries, progress
 * reporting, and cancellation support.
 *
 * Every item is submitted through the existing `submitTransaction` primitive,
 * so network-passphrase validation, replay protection, circuit breaking, and
 * Horizon error mapping all keep working unchanged. This layer adds only the
 * orchestration: rate limiting (~1 TX/sec default), retryable-error retries
 * with exponential backoff, per-item result tracking, progress callbacks, and
 * mid-flight cancellation.
 *
 * @param items  - Signed XDRs (with optional caller ids) to submit in order.
 * @param config - Endpoint, passphrase, pacing/retry knobs, progress callback.
 * @returns A handle exposing the result promise, live progress, and cancel().
 *
 * @example
 * ```ts
 * const handle = submitBatchWithRateLimit(xdrs, {
 *   horizonUrl, networkPassphrase,
 *   submissionsPerSecond: 1,
 *   onProgress: (p) => console.log(`${p.completed}/${p.total}`),
 * });
 * // later, if needed:
 * handle.cancel();
 * const report = (await handle.result).data;
 * ```
 */
export function submitBatchWithRateLimit(
  items: BatchSubmitItem[],
  config: BatchSubmitConfig,
): BatchSubmitHandle {
  const results: BatchSubmitItemResult[] = (items ?? []).map((item, index) => ({
    id: item?.id ?? `batch-${index}`,
    xdr: item?.xdr ?? "",
    status: "pending" as BatchSubmitItemStatus,
    attempts: 0,
  }));

  const progress: BatchSubmitProgress = emptyProgress(results.length);

  let cancelled = false;
  let lastSubmitAt = 0;

  const intervalMs = resolveBatchSubmitIntervalMs(config.submissionsPerSecond);
  const maxRetries =
    config.maxRetries !== undefined && Number.isFinite(config.maxRetries) && config.maxRetries >= 0
      ? Math.floor(config.maxRetries)
      : DEFAULT_BATCH_MAX_RETRIES;
  const backoffBaseMs =
    config.retryBackoffMs !== undefined && Number.isFinite(config.retryBackoffMs) && config.retryBackoffMs >= 0
      ? config.retryBackoffMs
      : DEFAULT_BATCH_RETRY_BACKOFF_MS;

  const emit = (): void => {
    config.onProgress?.({ ...progress });
  };

  const pace = async (): Promise<void> => {
    const wait = intervalMs - (Date.now() - lastSubmitAt);
    if (wait > 0) await sleep(wait);
    lastSubmitAt = Date.now();
  };

  const startedAt = Date.now();

  const result = (async (): Promise<SorokitResult<BatchSubmitReport>> => {
    // ── Input validation ───────────────────────────────────────────────────
    if (!Array.isArray(items) || items.length === 0) {
      progress.running = false;
      return err(
        SorokitErrorCode.VALIDATION,
        "submitBatchWithRateLimit: items must be a non-empty array of signed XDRs.",
      );
    }
    if (results.length > MAX_BATCH_SUBMIT_SIZE) {
      progress.running = false;
      return err(
        SorokitErrorCode.VALIDATION,
        `submitBatchWithRateLimit: batch of ${results.length} exceeds the maximum of ${MAX_BATCH_SUBMIT_SIZE}. Split the batch.`,
      );
    }
    for (const item of items) {
      if (typeof item?.xdr !== "string" || item.xdr.length === 0) {
        progress.running = false;
        return err(
          SorokitErrorCode.VALIDATION,
          "submitBatchWithRateLimit: every item requires a non-empty signed XDR string.",
        );
      }
    }
    if (!config.horizonUrl) {
      progress.running = false;
      return err(
        SorokitErrorCode.INVALID_CONFIG,
        "submitBatchWithRateLimit: config.horizonUrl must be a non-empty string.",
      );
    }
    if (!config.networkPassphrase) {
      progress.running = false;
      return err(
        SorokitErrorCode.INVALID_CONFIG,
        "submitBatchWithRateLimit: config.networkPassphrase must be a non-empty string.",
      );
    }

    // ── Submission loop ───────────────────────────────────────────────────
    for (let index = 0; index < results.length; index += 1) {
      const entry = results[index]!;

      if (cancelled) {
        entry.status = "cancelled";
        entry.finishedAt = Date.now();
        progress.cancelled += 1;
        progress.completed += 1;
        progress.pending -= 1;
        progress.currentIndex = index;
        progress.currentId = entry.id;
        emit();
        continue;
      }

      progress.currentIndex = index;
      progress.currentId = entry.id;
      entry.status = "submitting";
      emit();

      // Attempts: 1 initial try plus up to `maxRetries` retries.
      const attemptBudget = maxRetries + 1;
      for (let attempt = 1; attempt <= attemptBudget; attempt += 1) {
        if (cancelled) break;

        await pace();
        entry.attempts += 1;
        const submitted = await submitTransaction(
          config.horizonUrl,
          config.networkPassphrase,
          entry.xdr,
          config.cache,
        );

        if (submitted.status === "ok") {
          const tx: TransactionResult = submitted.data;
          entry.status = "success";
          entry.hash = tx.hash;
          if (tx.ledger !== undefined) entry.ledger = tx.ledger;
          if (tx.envelopeXdr !== undefined) entry.envelopeXdr = tx.envelopeXdr;
          if (tx.resultXdr !== undefined) entry.resultXdr = tx.resultXdr;
          entry.finishedAt = Date.now();
          progress.succeeded += 1;
          progress.completed += 1;
          progress.pending -= 1;
          emit();
          break;
        }

        entry.errorCode = submitted.error.code;
        entry.error = submitted.error.message;

        const willRetry =
          attempt < attemptBudget &&
          !cancelled &&
          isRetryableSubmitFailure({
            code: submitted.error.code,
            message: submitted.error.message,
            cause: submitted.error.cause,
            ...(submitted.error.recovery !== undefined
              ? { recovery: submitted.error.recovery as { retryable?: boolean } }
              : {}),
          });

        if (willRetry) {
          await sleep(computeBatchRetryDelay(attempt, backoffBaseMs));
          continue;
        }

        entry.status = "failed";
        entry.finishedAt = Date.now();
        progress.failed += 1;
        progress.completed += 1;
        progress.pending -= 1;
        emit();
        break;
      }

      // Retry budget exhausted or cancelled mid-retry without a terminal state.
      if (entry.status === "submitting") {
        if (cancelled) {
          entry.status = "cancelled";
          progress.cancelled += 1;
        } else {
          entry.status = "failed";
          progress.failed += 1;
        }
        entry.finishedAt = Date.now();
        progress.completed += 1;
        progress.pending -= 1;
        emit();
      }
    }

    progress.running = false;
    emit();
    const partial: Omit<BatchSubmitReport, "ok" | "summary"> = {
      total: results.length,
      succeeded: progress.succeeded,
      failed: progress.failed,
      cancelled: progress.cancelled,
      results,
      durationMs: Date.now() - startedAt,
    };
    return ok({ ...partial, ...summarise(partial) } as BatchSubmitReport);
  })();

  const handle: BatchSubmitHandle = {
    result,
    get progress() {
      return { ...progress };
    },
    get status() {
      if (progress.running) return "running";
      return cancelled ? "cancelled" : "completed";
    },
    cancel() {
      if (cancelled || !progress.running) return false;
      cancelled = true;
      return true;
    },
  };

  return handle;
}

// ─── Convenience wrapper ───────────────────────────────────────────────────────

/**
 * Fire a rate-limited batch submission and await its final report.
 * Same behaviour as {@link submitBatchWithRateLimit}; resolves directly with
 * the `SorokitResult` instead of returning a handle.
 */
export async function submitTransactionBatch(
  items: BatchSubmitItem[],
  config: BatchSubmitConfig,
): Promise<SorokitResult<BatchSubmitReport>> {
  return submitBatchWithRateLimit(items, config).result;
}

// ─── Reusable runner ──────────────────────────────────────────────────────────

/**
 * A reusable batch runner that remembers endpoint/pacing configuration across
 * multiple `submit()` calls (e.g. funding waves during onboarding).
 */
export class BatchSubmitRunner {
  private readonly _config: BatchSubmitConfig;

  constructor(config: BatchSubmitConfig) {
    this._config = { ...config };
  }

  /** Submit a batch using the runner's configuration. */
  submit(items: BatchSubmitItem[]): BatchSubmitHandle {
    return submitBatchWithRateLimit(items, this._config);
  }

  /** Await-only variant of {@link submit}. */
  async submitAndAwait(items: BatchSubmitItem[]): Promise<SorokitResult<BatchSubmitReport>> {
    return this.submit(items).result;
  }
}

/** Factory for {@link BatchSubmitRunner}. */
export function createBatchSubmitRunner(config: BatchSubmitConfig): BatchSubmitRunner {
  return new BatchSubmitRunner(config);
}
