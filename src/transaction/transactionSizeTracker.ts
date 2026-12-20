/**
 * Transaction size tracking and early-warning utility (#858).
 *
 * `TransactionBuilder.addOperation()` has no visibility into how large the
 * resulting transaction envelope is getting until the caller actually calls
 * `.build().toXDR()` and submits it, at which point an oversized transaction
 * is rejected by Horizon/the network with no earlier warning. This module
 * tracks operation count and estimated XDR byte size as operations are
 * added, so callers can be warned before they finish building.
 *
 * Thresholds used here:
 *   - `MAX_OPERATIONS` (100): Stellar's protocol-level hard limit on
 *     operations per transaction. Exceeding it always fails at submission.
 *   - `RECOMMENDED_MAX_OPERATIONS` (50): a conservative soft limit, well
 *     below the hard cap, left as headroom for fee-bump/signature overhead
 *     and to keep individual transactions easy to reason about.
 *   - `XDR_WARNING_BYTES` (50 * 1024): soft warning threshold for estimated
 *     envelope size. Warn early so there is room for signatures/fee-bump.
 *   - `MAX_XDR_BYTES` (100 * 1024): SDK hard-limit budget for a transaction
 *     envelope (~100 KB; network hard limit is ~104,000 bytes).
 *
 * Size warnings include actual/estimated size, limit, % of budget, and
 * optimization tips (reduce ops, use hash memo, clean data entries, split tx).
 */

export const MAX_OPERATIONS = 100;
export const RECOMMENDED_MAX_OPERATIONS = 50;
/** Stellar transaction envelope hard-limit budget (~100 KB; network rejects near ~104,000 bytes). */
export const MAX_XDR_BYTES = 100 * 1024;
/** Warn before the hard limit to leave room for signatures and fee-bump envelopes. */
export const XDR_WARNING_BYTES = 50 * 1024;
/** @deprecated Use `XDR_WARNING_BYTES`. Kept for backward compatibility. */
export const RECOMMENDED_MAX_BYTES = XDR_WARNING_BYTES;

/** Rough per-operation XDR overhead used for estimation before a real build. */
const BASE_OPERATION_BYTES = 36;
/** Rough fixed overhead for the transaction envelope itself (source account, seq num, fee, memo header, signature slots). */
const BASE_ENVELOPE_BYTES = 96;

export type TransactionSizeWarningCode =
  | "OPERATION_COUNT_EXCEEDS_LIMIT"
  | "OPERATION_COUNT_ABOVE_RECOMMENDED"
  | "ESTIMATED_SIZE_ABOVE_RECOMMENDED"
  | "ESTIMATED_SIZE_EXCEEDS_LIMIT";

export interface TransactionSizeWarning {
  code: TransactionSizeWarningCode;
  message: string;
  /** Verbosity level used when emitting the warning. */
  level: "warn" | "debug";
  /** Actual/estimated size in bytes (present for size warnings). */
  actualBytes?: number;
  /** Configured limit/budget in bytes (present for size warnings). */
  limitBytes?: number;
  /** Percentage of the budget used (present for size warnings). */
  percentOfBudget?: number;
}

export interface TransactionSizeSnapshot {
  operationCount: number;
  /** Rough estimated XDR byte size of the envelope at this point. Not exact — a real `.build().toXDR()` is authoritative. */
  estimatedBytes: number;
  warnings: TransactionSizeWarning[];
}

export interface TransactionSizeTrackerOptions {
  /** Operation count above which a soft warning is emitted. @default RECOMMENDED_MAX_OPERATIONS */
  recommendedMaxOperations?: number;
  /** Estimated byte size above which a soft warning is emitted. @default XDR_WARNING_BYTES */
  recommendedMaxBytes?: number;
  /** Hard XDR byte budget used for percentage/limit warnings. @default MAX_XDR_BYTES */
  maxBytes?: number;
  /**
   * Verbosity for size warnings. `warn` logs via logger.warn, `debug` via logger.debug (falls back to warn).
   * @default "warn"
   */
  sizeWarningLevel?: "warn" | "debug";
  /** Optional custom logger to receive warnings as they're emitted. Defaults to console. */
  logger?: {
    warn: (message: string, ...args: unknown[]) => void;
    debug?: (message: string, ...args: unknown[]) => void;
  };
}

/**
 * Rough per-operation byte estimate based on the number of top-level keys in
 * its params payload. This is intentionally conservative (an underestimate
 * for operations with deeply nested or large array params) — it exists to
 * give an early, directional warning, not to replace a real `toXDR()` size.
 */
function estimateOperationBytes(params: Record<string, unknown> | undefined): number {
  if (!params) return BASE_OPERATION_BYTES;
  let total = BASE_OPERATION_BYTES;
  for (const value of Object.values(params)) {
    if (typeof value === "string") total += value.length;
    else if (value instanceof Uint8Array || Buffer.isBuffer(value)) total += value.length;
    else total += 8;
  }
  return total;
}

/**
 * Tracks operation count and estimated size as operations are added to a
 * transaction, and emits a warning (via the configured logger, defaulting
 * to `console.warn`) the first time a threshold is crossed.
 *
 * @example
 * const tracker = new TransactionSizeTracker();
 * for (const op of plannedOperations) {
 *   tracker.addOperation(op.type, op.params);
 * }
 * if (tracker.snapshot().warnings.length > 0) {
 *   // surface to the caller before calling builder.build()
 * }
 */
function formatPercent(actual: number, limit: number): number {
  if (limit <= 0) return 100;
  return Math.round((actual / limit) * 1000) / 10;
}

function sizeOptimizationTips(operationCount: number, hasTextMemoHint: boolean, lastOperationType?: string): string {
  const tips = [
    "reduce operations (batch or split into multiple transactions)",
    "use a hash memo instead of a long text memo when possible",
    "remove unused/old data entries and extra signers",
  ];
  if (operationCount > RECOMMENDED_MAX_OPERATIONS) {
    tips.unshift("split the transaction into smaller batches (fewer operations per tx)");
  }
  if (hasTextMemoHint) {
    tips[1] = "use a hash memo instead of a text memo (saves up to 28 bytes of memo payload)";
  }
  if (lastOperationType === "manageData") {
    tips.push("manageData values are stored on-chain; keep values small or remove stale entries");
  }
  if (lastOperationType === "pathPaymentStrictSend" || lastOperationType === "pathPaymentStrictReceive") {
    tips.push("path payments with many hops increase XDR size; use shorter paths or direct payments");
  }
  if (lastOperationType === "setOptions") {
    tips.push("setOptions payloads grow with signers/homeDomain; only include required changes");
  }
  return `Optimization tips: ${tips.join("; ")}.`;
}

export class TransactionSizeTracker {
  private operationCount = 0;
  private estimatedBytes: number;
  private readonly recommendedMaxOperations: number;
  private readonly recommendedMaxBytes: number;
  private readonly maxBytes: number;
  private readonly sizeWarningLevel: "warn" | "debug";
  private readonly logger: {
    warn: (message: string, ...args: unknown[]) => void;
    debug?: (message: string, ...args: unknown[]) => void;
  };
  private readonly warnedCodes = new Set<TransactionSizeWarning["code"]>();
  private sawTextMemo = false;

  constructor(options: TransactionSizeTrackerOptions = {}) {
    this.recommendedMaxOperations = options.recommendedMaxOperations ?? RECOMMENDED_MAX_OPERATIONS;
    this.recommendedMaxBytes = options.recommendedMaxBytes ?? XDR_WARNING_BYTES;
    this.maxBytes = options.maxBytes ?? MAX_XDR_BYTES;
    this.sizeWarningLevel = options.sizeWarningLevel ?? "warn";
    this.logger = options.logger ?? {
      warn: (message: string, ...args: unknown[]) => {
        if (typeof console !== "undefined" && typeof console.warn === "function") {
          console.warn(message, ...args);
        }
      },
      debug: (message: string, ...args: unknown[]) => {
        if (typeof console !== "undefined" && typeof console.debug === "function") {
          console.debug(message, ...args);
        }
      },
    };
    this.estimatedBytes = BASE_ENVELOPE_BYTES;
  }

  /** Record that an operation was added, re-evaluating thresholds and warning on first crossing. */
  addOperation(type: string, params?: Record<string, unknown>): TransactionSizeSnapshot {
    this.operationCount += 1;
    this.estimatedBytes += estimateOperationBytes(params);
    if (type === "setMemo" && params && params.type === "text") this.sawTextMemo = true;
    return this.evaluate(type);
  }

  /**
   * Record a memo choice so size warnings can suggest hash memos when text memos are used.
   * Call this when setting a text memo (no-op for other memo types).
   */
  noteMemo(type: "text" | "id" | "hash" | "return" | "none"): void {
    if (type === "text") this.sawTextMemo = true;
  }

  /** Current snapshot without recording a new operation. */
  snapshot(): TransactionSizeSnapshot {
    return {
      operationCount: this.operationCount,
      estimatedBytes: this.estimatedBytes,
      warnings: [],
    };
  }

  /** Reset the tracker to track a fresh transaction. */
  reset(): void {
    this.operationCount = 0;
    this.estimatedBytes = BASE_ENVELOPE_BYTES;
    this.warnedCodes.clear();
    this.sawTextMemo = false;
  }

  private evaluate(lastOperationType: string): TransactionSizeSnapshot {
    const warnings: TransactionSizeWarning[] = [];

    if (this.operationCount > MAX_OPERATIONS) {
      warnings.push(this.emitOnce(
        "OPERATION_COUNT_EXCEEDS_LIMIT",
        "warn",
        `Transaction has ${this.operationCount} operations, exceeding the protocol limit of ${MAX_OPERATIONS}. ` +
          `This transaction will be rejected at submission. ${sizeOptimizationTips(this.operationCount, this.sawTextMemo)}`,
      ));
    } else if (this.operationCount > this.recommendedMaxOperations) {
      warnings.push(this.emitOnce(
        "OPERATION_COUNT_ABOVE_RECOMMENDED",
        "warn",
        `Transaction has ${this.operationCount} operations (recommended max ${this.recommendedMaxOperations}, protocol max ${MAX_OPERATIONS}) ` +
          `after adding "${lastOperationType}". ${Math.round((this.operationCount / MAX_OPERATIONS) * 100)}% of operation budget used. ` +
          `Consider splitting into multiple transactions.`,
      ));
    }

    const percentOfBudget = formatPercent(this.estimatedBytes, this.maxBytes);
    const sizeContext =
      `actual/estimated size ${this.estimatedBytes} bytes, limit ${this.maxBytes} bytes (${percentOfBudget}% of budget; warning threshold ${this.recommendedMaxBytes} bytes).`;

    if (this.estimatedBytes > this.maxBytes) {
      warnings.push(this.emitOnce(
        "ESTIMATED_SIZE_EXCEEDS_LIMIT",
        this.sizeWarningLevel,
        `Transaction XDR envelope is likely oversized after adding "${lastOperationType}": ${sizeContext} ` +
          `Stellar network hard limit is ~104,000 bytes; this transaction may be rejected. ` +
          `${sizeOptimizationTips(this.operationCount, this.sawTextMemo, lastOperationType)}`,
        { actualBytes: this.estimatedBytes, limitBytes: this.maxBytes, percentOfBudget },
      ));
    } else if (this.estimatedBytes > this.recommendedMaxBytes) {
      warnings.push(this.emitOnce(
        "ESTIMATED_SIZE_ABOVE_RECOMMENDED",
        this.sizeWarningLevel,
        `Transaction XDR envelope is large after adding "${lastOperationType}": ${sizeContext} ` +
          `${sizeOptimizationTips(this.operationCount, this.sawTextMemo, lastOperationType)}`,
        { actualBytes: this.estimatedBytes, limitBytes: this.maxBytes, percentOfBudget },
      ));
    }

    return {
      operationCount: this.operationCount,
      estimatedBytes: this.estimatedBytes,
      warnings,
    };
  }

  /** Emit a warning via the logger the first time this code is seen; return it every time regardless so `snapshot()`/`addOperation()` stay queryable. */
  private emitOnce(
    code: TransactionSizeWarning["code"],
    level: "warn" | "debug",
    message: string,
    size?: { actualBytes: number; limitBytes: number; percentOfBudget: number },
  ): TransactionSizeWarning {
    if (!this.warnedCodes.has(code)) {
      this.warnedCodes.add(code);
      const line = `[sorokit] TransactionSizeTracker: ${message}`;
      if (level === "debug" && typeof this.logger.debug === "function") {
        this.logger.debug(line);
      } else {
        this.logger.warn(line);
      }
    }
    return { code, message, level, ...size };
  }
}

export function createTransactionSizeTracker(options?: TransactionSizeTrackerOptions): TransactionSizeTracker {
  return new TransactionSizeTracker(options);
}

export interface XdrSizeAssessment {
  actualBytes: number;
  limitBytes: number;
  warningBytes: number;
  percentOfBudget: number;
  overWarning: boolean;
  overLimit: boolean;
  message: string;
}

/**
 * Assess a real transaction XDR size (base64 string length in bytes) against
 * Stellar/network limits. Use this when you have a built XDR and want an
 * actionable warning with actual size, limit, and optimization tips.
 */
export function assessTransactionXdrSize(
  xdr: string,
  options?: { limitBytes?: number; warningBytes?: number; operationCount?: number; hasTextMemo?: boolean },
): XdrSizeAssessment {
  const actualBytes = Buffer.byteLength(xdr, "utf8");
  const limitBytes = options?.limitBytes ?? MAX_XDR_BYTES;
  const warningBytes = options?.warningBytes ?? XDR_WARNING_BYTES;
  const percentOfBudget = formatPercent(actualBytes, limitBytes);
  const overLimit = actualBytes > limitBytes;
  const overWarning = actualBytes > warningBytes;
  const opCount = options?.operationCount ?? 0;
  const tips = sizeOptimizationTips(opCount, options?.hasTextMemo === true);
  const base = `Transaction XDR size: ${actualBytes} bytes (actual), limit ${limitBytes} bytes, ${percentOfBudget}% of budget (warning threshold ${warningBytes} bytes).`;
  const message = overLimit
    ? `${base} Exceeds size budget; Stellar network hard limit is ~104,000 bytes and submission may fail. ${tips}`
    : overWarning
      ? `${base} Approaching limit. ${tips}`
      : `${base} Within budget.`;

  return { actualBytes, limitBytes, warningBytes, percentOfBudget, overWarning, overLimit, message };
}
