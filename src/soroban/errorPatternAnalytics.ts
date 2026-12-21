/**
 * Soroban error pattern analytics (#1116).
 *
 * `rpcErrorMapper.ts` already classifies every Soroban RPC failure into a
 * `SorokitErrorCode` and attaches recovery guidance — but nothing recorded
 * *how often* each failure mode actually happened, which is what the
 * acceptance criterion "error pattern analytics available" asks for. This
 * is a small in-memory, bounded tracker: `mapSorobanRpcError` records every
 * classified error here automatically, and `getErrorPatternStats` exposes
 * counts by code, the most frequent pattern, and a recent-samples window
 * for diagnostics (e.g. surfacing "insufficient fee errors spiked in the
 * last hour" in a dashboard or log).
 */

import type { SorokitError } from "../shared/response";
import { SorokitErrorCode } from "../shared/response";

/** How many recent error samples to retain for inspection. */
const MAX_RECENT_SAMPLES = 100;

export interface ErrorPatternSample {
  code: SorokitErrorCode;
  message: string;
  recordedAt: number;
}

export interface ErrorPatternStats {
  /** Total classified errors recorded since the last reset. */
  totalCount: number;
  /** Count of occurrences per error code. */
  countsByCode: Partial<Record<SorokitErrorCode, number>>;
  /** The error code with the highest count, or null if nothing recorded yet. */
  mostFrequentCode: SorokitErrorCode | null;
  /** The most recent samples, oldest first, capped at MAX_RECENT_SAMPLES. */
  recentSamples: ErrorPatternSample[];
}

let totalCount = 0;
const countsByCode = new Map<SorokitErrorCode, number>();
const recentSamples: ErrorPatternSample[] = [];

/**
 * Record a classified Soroban error for pattern diagnostics. Called
 * automatically by `mapSorobanRpcError` — callers of that function don't
 * need to do anything extra to benefit from this.
 */
export function recordSorobanError(error: Pick<SorokitError, "code" | "message">): void {
  totalCount += 1;
  countsByCode.set(error.code, (countsByCode.get(error.code) ?? 0) + 1);

  recentSamples.push({ code: error.code, message: error.message, recordedAt: Date.now() });
  if (recentSamples.length > MAX_RECENT_SAMPLES) {
    recentSamples.splice(0, recentSamples.length - MAX_RECENT_SAMPLES);
  }
}

/** Return a snapshot of accumulated error pattern statistics. */
export function getErrorPatternStats(): ErrorPatternStats {
  let mostFrequentCode: SorokitErrorCode | null = null;
  let highestCount = 0;
  for (const [code, count] of countsByCode) {
    if (count > highestCount) {
      highestCount = count;
      mostFrequentCode = code;
    }
  }

  return {
    totalCount,
    countsByCode: Object.fromEntries(countsByCode) as Partial<Record<SorokitErrorCode, number>>,
    mostFrequentCode,
    recentSamples: [...recentSamples],
  };
}

/** Clear all accumulated error pattern analytics (tests, or an explicit reset). */
export function resetErrorPatternAnalytics(): void {
  totalCount = 0;
  countsByCode.clear();
  recentSamples.length = 0;
}
