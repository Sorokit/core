import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  MetricsCollector,
  getMetricsCollector,
  resetMetricsCollector,
  recordOperation,
  recordCacheAccess,
  recordError,
  calculatePercentile,
  type MetricOperation,
  type MetricsSnapshot,
} from '../shared/metrics';

describe('metrics', () => {
  beforeEach(() => {
    resetMetricsCollector();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMetricsCollector();
  });

  describe('calculatePercentile', () => {
    it('returns 0 for empty array', () => {
      expect(calculatePercentile([], 50)).toBe(0);
      expect(calculatePercentile([], 95)).toBe(0);
      expect(calculatePercentile([], 99)).toBe(0);
    });

    it('returns the single value for a one-element array', () => {
      expect(calculatePercentile([42], 50)).toBe(42);
      expect(calculatePercentile([42], 95)).toBe(42);
      expect(calculatePercentile([42], 99)).toBe(42);
    });

    it('calculates p50, p95, p99 for sorted input', () => {
      const values = Array.from({ length: 100 }, (_, i) => i + 1);
      expect(calculatePercentile(values, 50)).toBe(50);
      expect(calculatePercentile(values, 95)).toBe(95);
      expect(calculatePercentile(values, 99)).toBe(99);
    });

    it('calculates percentiles for unsorted input', () => {
      const values = [100, 1, 50, 25, 75, 10, 90, 5, 60, 40];
      const p50 = calculatePercentile(values, 50);
      const p95 = calculatePercentile(values, 95);
      const p99 = calculatePercentile(values, 99);
      expect(p50).toBeGreaterThanOrEqual(40);
      expect(p50).toBeLessThanOrEqual(60);
      expect(p95).toBeGreaterThanOrEqual(90);
      expect(p99).toBeGreaterThanOrEqual(95);
    });

    it('handles duplicate values', () => {
      expect(calculatePercentile([5, 5, 5, 5], 50)).toBe(5);
      expect(calculatePercentile([5, 5, 5, 5], 99)).toBe(5);
    });

    it('clamps percentile bounds', () => {
      const values = [1, 2, 3, 4, 5];
      expect(calculatePercentile(values, 0)).toBe(1);
      expect(calculatePercentile(values, 100)).toBe(5);
    });
  });

  describe('MetricsCollector - operation latency', () => {
    it('records latency for key operations', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100);
      collector.recordOperation('sign', 50);
      collector.recordOperation('submit', 200);

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(1);
      expect(snapshot.operations.sign.count).toBe(1);
      expect(snapshot.operations.submit.count).toBe(1);
      expect(snapshot.operations.fetch.avgLatencyMs).toBe(100);
      expect(snapshot.operations.sign.avgLatencyMs).toBe(50);
      expect(snapshot.operations.submit.avgLatencyMs).toBe(200);
    });

    it('calculates latency percentiles p50, p95, p99', () => {
      const collector = new MetricsCollector();
      for (let i = 1; i <= 100; i++) {
        collector.recordOperation('fetch', i);
      }

      const snapshot = collector.getSnapshot();
      const fetchMetrics = snapshot.operations.fetch;
      expect(fetchMetrics.count).toBe(100);
      expect(fetchMetrics.p50LatencyMs).toBe(50);
      expect(fetchMetrics.p95LatencyMs).toBe(95);
      expect(fetchMetrics.p99LatencyMs).toBe(99);
      expect(fetchMetrics.minLatencyMs).toBe(1);
      expect(fetchMetrics.maxLatencyMs).toBe(100);
    });

    it('tracks multiple operations independently', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 10);
      collector.recordOperation('fetch', 20);
      collector.recordOperation('sign', 100);
      collector.recordOperation('sign', 200);

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(2);
      expect(snapshot.operations.fetch.avgLatencyMs).toBe(15);
      expect(snapshot.operations.sign.count).toBe(2);
      expect(snapshot.operations.sign.avgLatencyMs).toBe(150);
    });

    it('records operation errors', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100, { success: true });
      collector.recordOperation('fetch', 200, { success: false, errorType: 'network' });
      collector.recordOperation('fetch', 300, { success: false, errorType: 'timeout' });

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(3);
      expect(snapshot.operations.fetch.errorCount).toBe(2);
      expect(snapshot.operations.fetch.successCount).toBe(1);
      expect(snapshot.operations.fetch.errorRate).toBeCloseTo(2 / 3, 5);
    });

    it('ignores negative or invalid latencies gracefully', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', -5);
      collector.recordOperation('fetch', Number.NaN);

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(0);
    });
  });

  describe('MetricsCollector - cache hit rates', () => {
    it('tracks cache hits and misses', () => {
      const collector = new MetricsCollector();
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('miss');
      collector.recordCacheAccess('miss');
      collector.recordCacheAccess('miss');

      const snapshot = collector.getSnapshot();
      expect(snapshot.cache.hits).toBe(2);
      expect(snapshot.cache.misses).toBe(3);
      expect(snapshot.cache.total).toBe(5);
      expect(snapshot.cache.hitRate).toBeCloseTo(0.4, 5);
    });

    it('reports 0 hit rate when no accesses', () => {
      const collector = new MetricsCollector();
      const snapshot = collector.getSnapshot();
      expect(snapshot.cache.hitRate).toBe(0);
      expect(snapshot.cache.total).toBe(0);
    });

    it('reports 1 hit rate when all hits', () => {
      const collector = new MetricsCollector();
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('hit');
      const snapshot = collector.getSnapshot();
      expect(snapshot.cache.hitRate).toBe(1);
    });

    it('tracks cache access by cache name', () => {
      const collector = new MetricsCollector();
      collector.recordCacheAccess('hit', 'accounts');
      collector.recordCacheAccess('miss', 'accounts');
      collector.recordCacheAccess('hit', 'transactions');

      const snapshot = collector.getSnapshot();
      expect(snapshot.cache.byName.accounts.hits).toBe(1);
      expect(snapshot.cache.byName.accounts.misses).toBe(1);
      expect(snapshot.cache.byName.accounts.hitRate).toBeCloseTo(0.5, 5);
      expect(snapshot.cache.byName.transactions.hits).toBe(1);
      expect(snapshot.cache.byName.transactions.hitRate).toBe(1);
    });
  });

  describe('MetricsCollector - error rates by type', () => {
    it('tracks errors by type', () => {
      const collector = new MetricsCollector();
      collector.recordError('network');
      collector.recordError('network');
      collector.recordError('timeout');
      collector.recordError('validation');

      const snapshot = collector.getSnapshot();
      expect(snapshot.errors.total).toBe(4);
      expect(snapshot.errors.byType.network).toBe(2);
      expect(snapshot.errors.byType.timeout).toBe(1);
      expect(snapshot.errors.byType.validation).toBe(1);
    });

    it('calculates error rate relative to total operations', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 10, { success: true });
      collector.recordOperation('fetch', 10, { success: true });
      collector.recordOperation('fetch', 10, { success: false, errorType: 'network' });
      collector.recordOperation('fetch', 10, { success: false, errorType: 'network' });

      const snapshot = collector.getSnapshot();
      expect(snapshot.errors.total).toBe(2);
      expect(snapshot.errors.byType.network).toBe(2);
      expect(snapshot.errors.errorRate).toBeCloseTo(0.5, 5);
    });

    it('reports zero error rate when no operations', () => {
      const collector = new MetricsCollector();
      const snapshot = collector.getSnapshot();
      expect(snapshot.errors.errorRate).toBe(0);
      expect(snapshot.errors.total).toBe(0);
    });
  });

  describe('MetricsCollector - time-windowed aggregation', () => {
    it('aggregates metrics within the last hour', () => {
      const collector = new MetricsCollector();

      // Record an old operation (2 hours ago)
      vi.setSystemTime(new Date('2024-01-01T10:00:00.000Z'));
      collector.recordOperation('fetch', 1000);

      // Record recent operations (within last hour)
      vi.setSystemTime(new Date('2024-01-01T11:30:00.000Z'));
      collector.recordOperation('fetch', 100);
      collector.recordOperation('fetch', 200);

      vi.setSystemTime(new Date('2024-01-01T12:00:00.000Z'));
      const snapshot = collector.getSnapshot({ windowMs: 60 * 60 * 1000 });

      expect(snapshot.operations.fetch.count).toBe(2);
      expect(snapshot.operations.fetch.avgLatencyMs).toBe(150);
    });

    it('aggregates metrics within the last day', () => {
      const collector = new MetricsCollector();

      // Record an old operation (2 days ago)
      vi.setSystemTime(new Date('2023-12-30T12:00:00.000Z'));
      collector.recordOperation('fetch', 5000);

      // Record operations within last day
      vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      collector.recordOperation('fetch', 100);
      vi.setSystemTime(new Date('2024-01-01T06:00:00.000Z'));
      collector.recordOperation('fetch', 200);

      vi.setSystemTime(new Date('2024-01-01T12:00:00.000Z'));
      const snapshot = collector.getSnapshot({ windowMs: 24 * 60 * 60 * 1000 });

      expect(snapshot.operations.fetch.count).toBe(2);
      expect(snapshot.operations.fetch.avgLatencyMs).toBe(150);
    });

    it('returns all metrics when no window specified', () => {
      const collector = new MetricsCollector();

      vi.setSystemTime(new Date('2023-01-01T00:00:00.000Z'));
      collector.recordOperation('fetch', 1000);

      vi.setSystemTime(new Date('2024-01-01T12:00:00.000Z'));
      collector.recordOperation('fetch', 100);

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(2);
    });

    it('filters cache and error metrics by window', () => {
      const collector = new MetricsCollector();

      vi.setSystemTime(new Date('2024-01-01T10:00:00.000Z'));
      collector.recordCacheAccess('hit');
      collector.recordError('network');

      vi.setSystemTime(new Date('2024-01-01T11:45:00.000Z'));
      collector.recordCacheAccess('miss');
      collector.recordError('timeout');

      vi.setSystemTime(new Date('2024-01-01T12:00:00.000Z'));
      const snapshot = collector.getSnapshot({ windowMs: 60 * 60 * 1000 });

      expect(snapshot.cache.hits).toBe(0);
      expect(snapshot.cache.misses).toBe(1);
      expect(snapshot.errors.byType.network).toBeUndefined();
      expect(snapshot.errors.byType.timeout).toBe(1);
    });
  });

  describe('MetricsCollector - export formats', () => {
    it('exports metrics in JSON format', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100);
      collector.recordOperation('sign', 50);
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('miss');
      collector.recordError('network');

      const json = collector.exportJSON();
      const parsed = JSON.parse(json) as MetricsSnapshot;

      expect(parsed.operations.fetch.count).toBe(1);
      expect(parsed.operations.sign.count).toBe(1);
      expect(parsed.cache.hits).toBe(1);
      expect(parsed.cache.misses).toBe(1);
      expect(parsed.errors.byType.network).toBe(1);
      expect(parsed.timestamp).toBeDefined();
    });

    it('exports metrics in Prometheus format', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100);
      collector.recordOperation('fetch', 200);
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('miss');
      collector.recordError('network');

      const prom = collector.exportPrometheus();

      expect(prom).toContain('# HELP');
      expect(prom).toContain('# TYPE');
      expect(prom).toContain('sdk_operation_latency_ms');
      expect(prom).toContain('sdk_operation_count');
      expect(prom).toContain('sdk_cache_hits');
      expect(prom).toContain('sdk_cache_misses');
      expect(prom).toContain('sdk_cache_hit_rate');
      expect(prom).toContain('sdk_errors_total');
      expect(prom).toContain('operation="fetch"');
      expect(prom).toContain('type="network"');
    });

    it('Prometheus export includes percentile metrics', () => {
      const collector = new MetricsCollector();
      for (let i = 1; i <= 100; i++) {
        collector.recordOperation('fetch', i);
      }

      const prom = collector.exportPrometheus();
      expect(prom).toContain('sdk_operation_latency_p50_ms');
      expect(prom).toContain('sdk_operation_latency_p95_ms');
      expect(prom).toContain('sdk_operation_latency_p99_ms');
      expect(prom).toContain('quantile="0.5"');
      expect(prom).toContain('quantile="0.95"');
      expect(prom).toContain('quantile="0.99"');
    });

    it('Prometheus export is valid line-based format', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100);

      const prom = collector.exportPrometheus();
      const lines = prom.split('\n').filter((l) => l.trim().length > 0);

      for (const line of lines) {
        if (line.startsWith('#')) continue;
        expect(line).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})?\s+[0-9.eE+-]+$/);
      }
    });

    it('exports dashboard-friendly summary', () => {
      const collector = new MetricsCollector();
      collector.recordOperation('fetch', 100);
      collector.recordOperation('fetch', 200);
      collector.recordOperation('sign', 50);
      collector.recordCacheAccess('hit');
      collector.recordCacheAccess('miss');
      collector.recordError('network');

      const summary = collector.getDashboardSummary();

      expect(summary.totalOperations).toBe(3);
      expect(summary.totalErrors).toBe(1);
      expect(summary.overallErrorRate).toBeCloseTo(1 / 3, 5);
      expect(summary.cacheHitRate).toBeCloseTo(0.5, 5);
      expect(summary.operations.fetch).toBeDefined();
      expect(summary.operations.fetch.p95LatencyMs).toBeGreaterThan(0);
    });
  });

  describe('singleton and helper functions', () => {
    it('getMetricsCollector returns a singleton', () => {
      const a = getMetricsCollector();
      const b = getMetricsCollector();
      expect(a).toBe(b);
    });

    it('resetMetricsCollector clears the singleton', () => {
      const a = getMetricsCollector();
      recordOperation('fetch', 100);
      expect(a.getSnapshot().operations.fetch.count).toBe(1);

      resetMetricsCollector();
      const b = getMetricsCollector();
      expect(b).not.toBe(a);
      expect(b.getSnapshot().operations.fetch.count).toBe(0);
    });

    it('recordOperation helper records to singleton', () => {
      recordOperation('fetch', 100);
      recordOperation('sign', 50);
      const snapshot = getMetricsCollector().getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(1);
      expect(snapshot.operations.sign.count).toBe(1);
    });

    it('recordCacheAccess helper records to singleton', () => {
      recordCacheAccess('hit');
      recordCacheAccess('miss');
      const snapshot = getMetricsCollector().getSnapshot();
      expect(snapshot.cache.hits).toBe(1);
      expect(snapshot.cache.misses).toBe(1);
    });

    it('recordError helper records to singleton', () => {
      recordError('network');
      const snapshot = getMetricsCollector().getSnapshot();
      expect(snapshot.errors.byType.network).toBe(1);
    });
  });

  describe('timed operation helper', () => {
    it('measures operation duration automatically', async () => {
      const collector = new MetricsCollector();
      const result = await collector.timeOperation('fetch', async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return 'ok';
      });

      expect(result).toBe('ok');
      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.fetch.count).toBe(1);
      expect(snapshot.operations.fetch.avgLatencyMs).toBeGreaterThanOrEqual(0);
    });

    it('records error when timed operation throws', async () => {
      const collector = new MetricsCollector();
      await expect(
        collector.timeOperation('submit', async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const snapshot = collector.getSnapshot();
      expect(snapshot.operations.submit.count).toBe(1);
      expect(snapshot.operations.submit.errorCount).toBe(1);
    });
  });

  describe('operation types', () => {
    it('supports all key operation types', () => {
      const collector = new MetricsCollector();
      const ops: MetricOperation[] = ['fetch', 'sign', 'submit'];
      for (const op of ops) {
        collector.recordOperation(op, 100);
      }
      const snapshot = collector.getSnapshot();
      for (const op of ops) {
        expect(snapshot.operations[op].count).toBe(1);
      }
    });
  });
});