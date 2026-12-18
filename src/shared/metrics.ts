/**
 * Lightweight in-memory metrics collector for SDK operation latency tracking.
 * All collection is optional — no metrics are recorded unless explicitly called.
 */

export interface MetricEntry {
  /** Name of the operation (e.g. "account.get", "transaction.submit") */
  operation: string;
  /** Wall-clock duration of the operation in milliseconds */
  durationMs: number;
  /** Whether the operation succeeded */
  success: boolean;
  /** Unix epoch ms at which the operation completed */
  timestamp: number;
  /** Optional error type/category when the operation failed */
  errorType?: string;
}

export interface MetricSummary {
  /** Operation name */
  operation: string;
  /** Total number of recorded calls */
  count: number;
  /** Number of successful calls */
  successCount: number;
  /** Number of failed calls */
  failureCount: number;
  /** Minimum recorded duration in ms */
  min: number;
  /** Maximum recorded duration in ms */
  max: number;
  /** Mean duration in ms */
  avg: number;
  /** 50th-percentile (median) duration in ms */
  p50: number;
  /** 95th-percentile duration in ms */
  p95: number;
  /** 99th-percentile duration in ms */
  p99: number;
}

export interface MetricsFilter {
  /** Restrict summary to a single operation name */
  operation?: string;
  /** Include only entries recorded at or after this timestamp (ms epoch) */
  since?: number;
}

/**
 * Maximum number of entries kept in memory. When the bound is reached the
 * oldest entries are discarded, keeping metrics state at a fixed footprint
 * for long-running processes.
 */
export const DEFAULT_MAX_METRIC_ENTRIES = 5000;

class MetricsCollector {
  private readonly entries: MetricEntry[] = [];
  private maxEntries = DEFAULT_MAX_METRIC_ENTRIES;

  record(entry: MetricEntry): void {
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  setMaxEntries(max: number): void {
    this.maxEntries = Math.max(1, Math.floor(max));
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  get size(): number {
    return this.entries.length;
  }

  /** Return a filtered copy of raw entries (used for error statistics). */
  getEntries(filter?: MetricsFilter): MetricEntry[] {
    let filtered = this.entries;
    if (filter?.operation !== undefined) {
      filtered = filtered.filter((e) => e.operation === filter.operation);
    }
    if (filter?.since !== undefined) {
      const since = filter.since;
      filtered = filtered.filter((e) => e.timestamp >= since);
    }
    return filtered.slice();
  }

  getMetrics(filter?: MetricsFilter): MetricSummary[] {
    let filtered = this.entries;

    if (filter?.operation !== undefined) {
      filtered = filtered.filter((e) => e.operation === filter.operation);
    }
    if (filter?.since !== undefined) {
      const since = filter.since;
      filtered = filtered.filter((e) => e.timestamp >= since);
    }

    const groups = new Map<string, MetricEntry[]>();
    for (const entry of filtered) {
      const group = groups.get(entry.operation) ?? [];
      group.push(entry);
      groups.set(entry.operation, group);
    }

    return Array.from(groups.entries()).map(([operation, entries]) => {
      const durations = entries.map((e) => e.durationMs).sort((a, b) => a - b);
      const sum = durations.reduce((acc, d) => acc + d, 0);
      const percentile = (p: number): number => {
        const idx = Math.min(
          Math.floor(p * durations.length),
          durations.length - 1,
        );
        return durations[idx] ?? 0;
      };

      return {
        operation,
        count: entries.length,
        successCount: entries.filter((e) => e.success).length,
        failureCount: entries.filter((e) => !e.success).length,
        min: durations[0] ?? 0,
        max: durations[durations.length - 1] ?? 0,
        avg: entries.length > 0 ? sum / entries.length : 0,
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
      };
    });
  }

  clear(): void {
    this.entries.length = 0;
  }
}

/** Module-level singleton. All `recordMetric` / `getMetrics` calls target this. */
export const metricsCollector = new MetricsCollector();

/**
 * Record a completed operation into the global metrics store.
 *
 * @param operation  Human-readable name (e.g. "account.get")
 * @param durationMs Duration measured with `performance.now()` or `Date.now()`
 * @param success    Whether the operation returned a success result
 */
export function recordMetric(
  operation: string,
  durationMs: number,
  success: boolean,
  errorType?: string,
): void {
  metricsCollector.record({
    operation,
    durationMs,
    success,
    timestamp: Date.now(),
    errorType: success ? undefined : errorType ?? "unknown",
  });
}

/**
 * Return aggregated metric summaries from the global store.
 *
 * @param filter  Optional — restrict by operation name and/or start time
 */
export function getMetrics(filter?: MetricsFilter): MetricSummary[] {
  return metricsCollector.getMetrics(filter);
}

/**
 * Remove all recorded entries from the global store.
 * Useful between tests or when resetting a monitoring session.
 */
export function clearMetrics(): void {
  metricsCollector.clear();
  resetCacheStats();
}

/**
 * Wrap an async operation with automatic metric recording.
 * Uses `performance.now()` for high-resolution timing.
 *
 * @param operation  Name to record under
 * @param fn         Async function to time
 */
export async function withMetrics<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let success = true;
  let errorType: string | undefined;
  try {
    const result = await fn();
    return result;
  } catch (e) {
    success = false;
    errorType = e instanceof Error ? e.name || "Error" : typeof e;
    throw e;
  } finally {
    const durationMs = performance.now() - start;
    recordMetric(operation, durationMs, success, errorType);
  }
}

/* ------------------------------------------------------------------ */
/*  Optional performance profiling layer (#397)                       */
/* ------------------------------------------------------------------ */

/**
 * Profiling configuration. Profiling is disabled by default: when disabled,
 * `profileOperation` invokes the wrapped function directly with no timing
 * work at all, so overhead is a single boolean check.
 */
export interface ProfilingConfig {
  /** Master switch for latency collection */
  enabled: boolean;
  /**
   * Bound on retained samples across all operations
   * (default {@link DEFAULT_MAX_METRIC_ENTRIES}); oldest samples are
   * discarded first.
   */
  maxEntries?: number;
}

/** Aggregated performance report returned by {@link getPerformanceMetrics}. */
export interface PerformanceMetricsReport {
  /** Whether profiling is currently enabled */
  enabled: boolean;
  /** Number of raw samples currently retained */
  totalSamples: number;
  /** Per-operation aggregated latency statistics */
  operations: MetricSummary[];
}

let profilingEnabled = false;

/**
 * Enable or disable performance profiling and optionally adjust the retained
 * sample bound.
 *
 * @example
 * configureProfiling({ enabled: true, maxEntries: 1000 });
 */
export function configureProfiling(config: ProfilingConfig): void {
  profilingEnabled = config.enabled;
  if (config.maxEntries !== undefined) {
    metricsCollector.setMaxEntries(config.maxEntries);
  }
}

/** Whether profiling is currently enabled. */
export function isProfilingEnabled(): boolean {
  return profilingEnabled;
}

/**
 * Detect a failed `SorokitResult` so profiled operations that report errors
 * as values (rather than throwing) are still counted as failures.
 */
function isErrorResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    (value as { status: unknown }).status === "error"
  );
}

/**
 * Wrap an SDK operation with optional latency profiling.
 *
 * When profiling is disabled this is a direct call-through. When enabled,
 * the operation's wall-clock latency and outcome (throw or `SorokitResult`
 * error → failure) are recorded under `operation`.
 *
 * @param operation Name to record under (e.g. "account.get")
 * @param fn        The operation to execute
 */
export async function profileOperation<T>(
  operation: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  if (!profilingEnabled) {
    return fn();
  }

  const start = performance.now();
  try {
    const result = await fn();
    recordMetric(operation, performance.now() - start, !isErrorResult(result));
    return result;
  } catch (error) {
    const errorType =
      error instanceof Error ? error.name || "Error" : typeof error;
    recordMetric(operation, performance.now() - start, false, errorType);
    throw error;
  }
}

/**
 * Aggregated latency statistics (p50/p95/p99, min/max/avg, success and
 * failure counts) for every profiled operation.
 */
export function getPerformanceMetrics(): PerformanceMetricsReport {
  return {
    enabled: profilingEnabled,
    totalSamples: metricsCollector.size,
    operations: getMetrics(),
  };
}

/**
 * Export the aggregated performance metrics as a JSON string for external
 * monitoring systems.
 */
export function exportPerformanceMetrics(): string {
  return JSON.stringify(getPerformanceMetrics(), null, 2);
}

/**
 * Export performance metrics in the requested format.
 * Supports "json" (default) and "prometheus".
 */
export function exportMetrics(format: "json" | "prometheus" = "json"): string {
  return format === "prometheus"
    ? exportPrometheusMetrics()
    : exportPerformanceMetrics();
}

/**
 * Clear all recorded samples (does not change the enabled state).
 */
export function resetPerformanceMetrics(): void {
  metricsCollector.clear();
  resetCacheStats();
}

/** A monotonic event counter suitable for cache hits, retries, and errors. */
export class Counter {
  private countValue = 0;

  constructor(public readonly name: string, initialValue = 0) {
    this.countValue = Number.isFinite(initialValue) ? Math.max(0, initialValue) : 0;
  }

  increment(amount = 1): number {
    if (!Number.isFinite(amount)) return this.countValue;
    this.countValue += amount;
    return this.countValue;
  }

  get value(): number {
    return this.countValue;
  }

  reset(): void {
    this.countValue = 0;
  }
}

/** Timer for measuring one operation; stop() records its duration globally. */
export class Timer {
  private readonly startedAt = performance.now();
  private stopped = false;

  constructor(public readonly operation: string) {}

  stop(success = true, errorType?: string): number {
    if (this.stopped) return 0;
    this.stopped = true;
    const durationMs = performance.now() - this.startedAt;
    recordOperationMetric(this.operation, durationMs, success, errorType);
    return durationMs;
  }
}

export function createCounter(name: string, initialValue?: number): Counter {
  return new Counter(name, initialValue);
}

export function startTimer(operation: string): Timer {
  return new Timer(operation);
}

/* ------------------------------------------------------------------ */
/*  Performance metrics collection & export (#1101)                   */
/* ------------------------------------------------------------------ */

/** Canonical operation names for the key SDK boundaries. */
export const OPERATION_FETCH = "fetch";
export const OPERATION_SIGN = "sign";
export const OPERATION_SUBMIT = "submit";

/** Time window identifiers supported by windowed aggregation. */
export type TimeWindow = "hour" | "day";

const WINDOW_MS: Record<TimeWindow, number> = {
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
};

/** Cache hit/miss counters. */
export interface CacheStats {
  hits: number;
  misses: number;
  /** Hit rate in the range [0, 1]; 0 when no lookups have occurred. */
  hitRate: number;
}

/** Error counts grouped by error type. */
export interface ErrorStats {
  total: number;
  /** Overall error rate in the range [0, 1]. */
  errorRate: number;
  byType: Record<string, number>;
}

/** Dashboard-friendly summary of collected performance metrics. */
export interface DashboardSummary {
  generatedAt: number;
  window: TimeWindow | "all";
  totalOperations: number;
  totalSuccess: number;
  totalFailures: number;
  errorRate: number;
  cache: CacheStats;
  errors: ErrorStats;
  operations: MetricSummary[];
}

let cacheHits = 0;
let cacheMisses = 0;

/** Record a cache hit. */
export function recordCacheHit(count = 1): void {
  if (Number.isFinite(count) && count > 0) cacheHits += count;
}

/** Record a cache miss. */
export function recordCacheMiss(count = 1): void {
  if (Number.isFinite(count) && count > 0) cacheMisses += count;
}

/** Return current cache hit/miss statistics. */
export function getCacheStats(): CacheStats {
  const total = cacheHits + cacheMisses;
  return {
    hits: cacheHits,
    misses: cacheMisses,
    hitRate: total > 0 ? cacheHits / total : 0,
  };
}

/** Reset cache hit/miss counters. */
export function resetCacheStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

/**
 * Record a completed operation including an optional error type.
 * Extends {@link recordMetric} with error categorization.
 */
export function recordOperationMetric(
  operation: string,
  durationMs: number,
  success: boolean,
  errorType?: string,
): void {
  metricsCollector.record({
    operation,
    durationMs,
    success,
    timestamp: Date.now(),
    errorType: success ? undefined : errorType ?? "unknown",
  });
}

/**
 * Wrap an async operation and record its metric with error-type capture.
 * Uses `performance.now()` for high-resolution timing.
 */
export async function withOperationMetrics<T>(
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  try {
    const result = await fn();
    recordOperationMetric(operation, performance.now() - start, true);
    return result;
  } catch (error) {
    const errorType =
      error instanceof Error ? error.name || "Error" : typeof error;
    recordOperationMetric(operation, performance.now() - start, false, errorType);
    throw error;
  }
}

/** Compute the `since` timestamp for a given time window. */
export function windowStart(window: TimeWindow, now = Date.now()): number {
  return now - WINDOW_MS[window];
}

/**
 * Return aggregated metric summaries restricted to a time window
 * (e.g. the last hour or last day).
 */
export function getMetricsForWindow(
  window: TimeWindow,
  filter?: Omit<MetricsFilter, "since">,
): MetricSummary[] {
  return getMetrics({ ...filter, since: windowStart(window) });
}

/** Compute error statistics (overall rate and breakdown by type). */
export function getErrorStats(filter?: MetricsFilter): ErrorStats {
  const entries = metricsCollector.getEntries(filter);
  const byType: Record<string, number> = {};
  let failures = 0;
  for (const entry of entries) {
    if (!entry.success) {
      failures += 1;
      const type = entry.errorType ?? "unknown";
      byType[type] = (byType[type] ?? 0) + 1;
    }
  }
  return {
    total: failures,
    errorRate: entries.length > 0 ? failures / entries.length : 0,
    byType,
  };
}

/**
 * Build a dashboard-friendly summary of collected metrics, optionally
 * restricted to a time window.
 */
export function getDashboardSummary(window: TimeWindow | "all" = "all"): DashboardSummary {
  const filter: MetricsFilter | undefined =
    window === "all" ? undefined : { since: windowStart(window) };
  const operations = getMetrics(filter);
  const totalOperations = operations.reduce((acc, o) => acc + o.count, 0);
  const totalSuccess = operations.reduce((acc, o) => acc + o.successCount, 0);
  const totalFailures = operations.reduce((acc, o) => acc + o.failureCount, 0);
  return {
    generatedAt: Date.now(),
    window,
    totalOperations,
    totalSuccess,
    totalFailures,
    errorRate: totalOperations > 0 ? totalFailures / totalOperations : 0,
    cache: getCacheStats(),
    errors: getErrorStats(filter),
    operations,
  };
}

/** Escape a Prometheus label value. */
function escapePromLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/**
 * Export collected metrics in Prometheus text exposition format.
 */
export function exportPrometheusMetrics(window: TimeWindow | "all" = "all"): string {
  const summary = getDashboardSummary(window);
  const lines: string[] = [];

  lines.push("# HELP sdk_operation_duration_ms Operation latency in milliseconds");
  lines.push("# TYPE sdk_operation_duration_ms summary");
  for (const op of summary.operations) {
    const label = `operation="${escapePromLabel(op.operation)}"`;
    lines.push(`sdk_operation_duration_ms{${label},quantile="0.5"} ${op.p50}`);
    lines.push(`sdk_operation_duration_ms{${label},quantile="0.95"} ${op.p95}`);
    lines.push(`sdk_operation_duration_ms{${label},quantile="0.99"} ${op.p99}`);
    lines.push(`sdk_operation_duration_ms_sum{${label}} ${op.avg * op.count}`);
    lines.push(`sdk_operation_duration_ms_count{${label}} ${op.count}`);
  }

  lines.push("# HELP sdk_operation_errors_total Total failed operations by type");
  lines.push("# TYPE sdk_operation_errors_total counter");
  for (const [type, count] of Object.entries(summary.errors.byType)) {
    lines.push(
      `sdk_operation_errors_total{type="${escapePromLabel(type)}"} ${count}`,
    );
  }

  lines.push("# HELP sdk_cache_hits_total Total cache hits");
  lines.push("# TYPE sdk_cache_hits_total counter");
  lines.push(`sdk_cache_hits_total ${summary.cache.hits}`);
  lines.push("# HELP sdk_cache_misses_total Total cache misses");
  lines.push("# TYPE sdk_cache_misses_total counter");
  lines.push(`sdk_cache_misses_total ${summary.cache.misses}`);
  lines.push("# HELP sdk_cache_hit_rate Cache hit rate in [0,1]");
  lines.push("# TYPE sdk_cache_hit_rate gauge");
  lines.push(`sdk_cache_hit_rate ${summary.cache.hitRate}`);

  return lines.join("\n") + "\n";
}

/**
 * Export a dashboard-friendly summary as a JSON string.
 */
export function exportDashboardJson(window: TimeWindow | "all" = "all"): string {
  return JSON.stringify(getDashboardSummary(window), null, 2);
}
