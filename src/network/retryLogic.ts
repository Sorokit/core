/**
 * Retry with exponential backoff and jitter (#1128).
 *
 * `./retryPolicy` builds a `{maxAttempts, delayMs, shouldRetry}` strategy
 * object but never executes anything — callers (e.g.
 * `../transaction/transactionQueue`) own their own retry loop. This module
 * adds the actual executor: `executeWithRetry` runs an async operation,
 * classifies failures as transient (timeout/network/5xx) or not, and
 * retries transient failures with exponential backoff capped at a maximum
 * delay, with optional jitter to avoid a thundering herd.
 *
 * ```ts
 * const result = await executeWithRetry(() => fetchSomething());
 * // result.status === "ok" | "error"
 * ```
 */

import { SorokitErrorCode, err, ok } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export interface RetryOptions {
  /** Maximum retry attempts after the initial try. Default: 3. */
  maxRetries?: number;
  /** Delay before the first retry, in ms. Default: 100. */
  initialBackoffMs?: number;
  /** Upper bound on backoff delay, in ms. Default: 10000. */
  maxBackoffMs?: number;
  /** Multiplier applied to the backoff delay after each attempt. Default: 2. */
  backoffMultiplier?: number;
  /** Add up to +/-50% random jitter to each computed delay. Default: true. */
  jitter?: boolean;
  /** Decide whether a given failure should be retried. Defaults to {@link isTransientError}. */
  isRetryable?: (error: unknown) => boolean;
  /** Injectable sleep, for deterministic tests. */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface RetryAttemptInfo {
  attempt: number;
  delayMs: number;
  error: unknown;
}

interface HttpLikeError {
  status?: unknown;
  code?: unknown;
  name?: unknown;
}

/** Transient failures: network errors, timeouts, and HTTP 5xx/429 responses. */
export function isTransientError(error: unknown): boolean {
  const payload = error as HttpLikeError | null;
  const status = typeof payload?.status === "number" ? payload.status : undefined;
  if (status !== undefined) {
    return status === 429 || (status >= 500 && status < 600);
  }
  const name = typeof payload?.name === "string" ? payload.name : undefined;
  if (name === "AbortError" || name === "TimeoutError") return true;

  const code = typeof payload?.code === "string" ? payload.code : undefined;
  if (code && ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code)) {
    return true;
  }

  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return /timeout|timed out|network error|econnreset|econnrefused/.test(message);
}

function computeBackoffDelay(
  attempt: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  backoffMultiplier: number,
  jitter: boolean,
): number {
  const raw = initialBackoffMs * backoffMultiplier ** (attempt - 1);
  const capped = Math.min(raw, maxBackoffMs);
  if (!jitter) return capped;
  // +/-50% jitter, still bounded by maxBackoffMs.
  const jittered = capped * (0.5 + Math.random());
  return Math.min(jittered, maxBackoffMs);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Execute `operation`, retrying transient failures with exponential backoff.
 * Never throws: a non-retryable failure, or exhausting all retries, resolves
 * to a `status: "error"` result instead.
 */
export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {},
): Promise<SorokitResult<T>> {
  const maxRetries = options.maxRetries ?? 3;
  const initialBackoffMs = options.initialBackoffMs ?? 100;
  const maxBackoffMs = options.maxBackoffMs ?? 10_000;
  const backoffMultiplier = options.backoffMultiplier ?? 2;
  const jitter = options.jitter ?? true;
  const isRetryable = options.isRetryable ?? isTransientError;
  const sleep = options.sleepFn ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const data = await operation();
      return ok(data);
    } catch (cause) {
      lastError = cause;
      const hasRetriesLeft = attempt < maxRetries;
      if (!hasRetriesLeft || !isRetryable(cause)) break;

      const delayMs = computeBackoffDelay(attempt + 1, initialBackoffMs, maxBackoffMs, backoffMultiplier, jitter);
      await sleep(delayMs);
    }
  }

  const message = lastError instanceof Error ? lastError.message : String(lastError);
  return err(SorokitErrorCode.NETWORK_ERROR, `Operation failed after retries: ${message}`, lastError);
}
