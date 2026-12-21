/**
 * Real-Time Price Monitoring (#1155)
 *
 * Polls DEX or price-feed providers on a configurable interval, emits
 * price update and change events, evaluates threshold-crossing alerts,
 * and maintains a rolling 1-hour price history per asset.
 */

import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export const DEFAULT_PRICE_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_PRICE_HISTORY_WINDOW_MS = 60 * 60 * 1000; // 1 hour

export type PriceAlertCondition = "above" | "below" | "crosses" | "change_percent";

export interface MonitoredPricePoint {
  asset: string;
  price: number;
  timestamp: number;
  source?: string | undefined;
}

export interface PriceChangeEvent {
  asset: string;
  previousPrice: number;
  currentPrice: number;
  delta: number;
  changePercent: number;
  timestamp: number;
}

export interface AddPriceAlertInput {
  id?: string | undefined;
  asset: string;
  condition: PriceAlertCondition;
  threshold: number;
  oneShot?: boolean | undefined;
}

export interface PriceAlertRule {
  id: string;
  asset: string;
  condition: PriceAlertCondition;
  threshold: number;
  oneShot: boolean;
  triggeredCount: number;
  lastTriggeredAt?: number | undefined;
}

export interface PriceAlertEvent {
  ruleId: string;
  asset: string;
  condition: PriceAlertCondition;
  threshold: number;
  previousPrice?: number | undefined;
  currentPrice: number;
  timestamp: number;
}

export interface PriceHistoryStats {
  asset: string;
  count: number;
  latestPrice: number;
  minPrice: number;
  maxPrice: number;
  averagePrice: number;
  changePercent: number;
  windowStart: number;
  windowEnd: number;
}

export type PriceFetcher = (
  assets: string[],
) => Promise<Record<string, number>> | Record<string, number>;

export interface PriceMonitorConfig {
  assets: string[];
  fetcher: PriceFetcher;
  pollIntervalMs?: number | undefined;
  historyWindowMs?: number | undefined;
  sourceName?: string | undefined;
  now?: (() => number) | undefined;
}

export type PriceUpdateListener = (point: MonitoredPricePoint) => void;
export type PriceChangeListener = (event: PriceChangeEvent) => void;
export type PriceAlertListener = (event: PriceAlertEvent) => void;
export type PriceMonitorErrorListener = (error: Error) => void;

function normalizeSymbol(asset: string): string {
  const trimmed = asset.trim().toUpperCase();
  return trimmed === "NATIVE" ? "XLM" : trimmed;
}

/**
 * Monitors asset prices in real time with rolling history and threshold alerts.
 */
export class PriceMonitor {
  private readonly assets: string[];
  private readonly fetcher: PriceFetcher;
  private readonly pollIntervalMs: number;
  private readonly historyWindowMs: number;
  private readonly sourceName: string | undefined;
  private readonly nowFn: () => number;

  private readonly latest = new Map<string, MonitoredPricePoint>();
  private readonly history = new Map<string, MonitoredPricePoint[]>();
  private readonly alerts = new Map<string, PriceAlertRule>();

  private readonly updateListeners = new Set<PriceUpdateListener>();
  private readonly changeListeners = new Set<PriceChangeListener>();
  private readonly alertListeners = new Set<PriceAlertListener>();
  private readonly errorListeners = new Set<PriceMonitorErrorListener>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private alertSeq = 0;
  private polling = false;

  constructor(config: PriceMonitorConfig) {
    if (!Array.isArray(config.assets) || config.assets.length === 0) {
      throw new Error("PriceMonitor: assets must be a non-empty array");
    }
    if (typeof config.fetcher !== "function") {
      throw new Error("PriceMonitor: fetcher function is required");
    }
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_PRICE_POLL_INTERVAL_MS;
    const historyWindowMs = config.historyWindowMs ?? DEFAULT_PRICE_HISTORY_WINDOW_MS;
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new Error("PriceMonitor: pollIntervalMs must be a positive number");
    }
    if (!Number.isFinite(historyWindowMs) || historyWindowMs <= 0) {
      throw new Error("PriceMonitor: historyWindowMs must be a positive number");
    }

    this.assets = Array.from(new Set(config.assets.map(normalizeSymbol).filter(Boolean)));
    if (this.assets.length === 0) {
      throw new Error("PriceMonitor: at least one valid asset symbol is required");
    }
    this.fetcher = config.fetcher;
    this.pollIntervalMs = pollIntervalMs;
    this.historyWindowMs = historyWindowMs;
    this.sourceName = config.sourceName;
    this.nowFn = config.now ?? (() => Date.now());
  }

  get isRunning(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer !== null) return;
    void this.pollOnce();
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.stop();
    this.updateListeners.clear();
    this.changeListeners.clear();
    this.alertListeners.clear();
    this.errorListeners.clear();
  }

  onPriceUpdate(listener: PriceUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  onPriceChange(listener: PriceChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onAlert(listener: PriceAlertListener): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  onError(listener: PriceMonitorErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  addAlert(input: AddPriceAlertInput): SorokitResult<PriceAlertRule> {
    const asset = normalizeSymbol(input.asset);
    if (!asset) {
      return err(SorokitErrorCode.VALIDATION, "Alert asset symbol is required");
    }
    if (!Number.isFinite(input.threshold) || input.threshold <= 0) {
      return err(SorokitErrorCode.VALIDATION, "Alert threshold must be a positive finite number");
    }

    this.alertSeq += 1;
    const id = input.id?.trim() || `alert_${this.alertSeq}`;
    const rule: PriceAlertRule = {
      id,
      asset,
      condition: input.condition,
      threshold: input.threshold,
      oneShot: input.oneShot ?? false,
      triggeredCount: 0,
    };
    this.alerts.set(id, rule);
    return ok({ ...rule });
  }

  removeAlert(id: string): boolean {
    return this.alerts.delete(id);
  }

  listAlerts(): PriceAlertRule[] {
    return Array.from(this.alerts.values()).map((r) => ({ ...r }));
  }

  getCurrentPrice(asset: string): MonitoredPricePoint | undefined {
    const point = this.latest.get(normalizeSymbol(asset));
    return point ? { ...point } : undefined;
  }

  getAllPrices(): Record<string, MonitoredPricePoint> {
    const result: Record<string, MonitoredPricePoint> = {};
    for (const [asset, point] of this.latest.entries()) {
      result[asset] = { ...point };
    }
    return result;
  }

  getPriceHistory(asset: string, sinceTimestamp?: number): MonitoredPricePoint[] {
    const key = normalizeSymbol(asset);
    this.pruneHistory(key, this.nowFn());
    const entries = this.history.get(key) ?? [];
    return entries
      .filter((entry) => sinceTimestamp === undefined || entry.timestamp >= sinceTimestamp)
      .map((entry) => ({ ...entry }));
  }

  getPriceStats(asset: string): PriceHistoryStats | undefined {
    const entries = this.getPriceHistory(asset);
    if (entries.length === 0) return undefined;

    const first = entries[0]!;
    const last = entries[entries.length - 1]!;
    let minPrice = first.price;
    let maxPrice = first.price;
    let sum = 0;

    for (const entry of entries) {
      if (entry.price < minPrice) minPrice = entry.price;
      if (entry.price > maxPrice) maxPrice = entry.price;
      sum += entry.price;
    }

    const changePercent =
      first.price > 0 ? ((last.price - first.price) / first.price) * 100 : 0;

    return {
      asset: normalizeSymbol(asset),
      count: entries.length,
      latestPrice: last.price,
      minPrice,
      maxPrice,
      averagePrice: sum / entries.length,
      changePercent,
      windowStart: first.timestamp,
      windowEnd: last.timestamp,
    };
  }

  /**
   * Manually push a price point (useful for streaming feeds or deterministic testing).
   */
  recordPrice(asset: string, price: number, timestamp?: number): SorokitResult<MonitoredPricePoint> {
    const normalized = normalizeSymbol(asset);
    if (!normalized) {
      return err(SorokitErrorCode.VALIDATION, "Asset symbol is required");
    }
    if (!Number.isFinite(price) || price <= 0) {
      return err(SorokitErrorCode.VALIDATION, "Price must be a positive finite number");
    }

    const ts = timestamp ?? this.nowFn();
    const prev = this.latest.get(normalized);
    const point: MonitoredPricePoint = {
      asset: normalized,
      price,
      timestamp: ts,
      ...(this.sourceName !== undefined ? { source: this.sourceName } : {}),
    };

    this.latest.set(normalized, point);
    const list = this.history.get(normalized) ?? [];
    list.push(point);
    this.history.set(normalized, list);
    this.pruneHistory(normalized, ts);

    for (const listener of this.updateListeners) {
      listener({ ...point });
    }

    if (prev && prev.price !== price) {
      const delta = price - prev.price;
      const changePercent = (delta / prev.price) * 100;
      const changeEvent: PriceChangeEvent = {
        asset: normalized,
        previousPrice: prev.price,
        currentPrice: price,
        delta,
        changePercent,
        timestamp: ts,
      };
      for (const listener of this.changeListeners) {
        listener(changeEvent);
      }
    }

    this.evaluateAlerts(normalized, prev?.price, price, ts);
    return ok({ ...point });
  }

  async pollOnce(): Promise<SorokitResult<MonitoredPricePoint[]>> {
    if (this.polling) {
      return ok([]);
    }
    this.polling = true;
    try {
      const rawPrices = await this.fetcher([...this.assets]);
      const ts = this.nowFn();
      const recorded: MonitoredPricePoint[] = [];

      for (const [rawAsset, rawPrice] of Object.entries(rawPrices)) {
        const normalized = normalizeSymbol(rawAsset);
        if (!Number.isFinite(rawPrice) || rawPrice <= 0) continue;
        const res = this.recordPrice(normalized, rawPrice, ts);
        if (res.status === "ok") {
          recorded.push(res.data);
        }
      }

      return ok(recorded);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      for (const listener of this.errorListeners) {
        listener(error);
      }
      return err(SorokitErrorCode.SERVICE_UNAVAILABLE, error.message, cause);
    } finally {
      this.polling = false;
    }
  }

  private pruneHistory(asset: string, referenceNow: number): void {
    const entries = this.history.get(asset);
    if (!entries || entries.length === 0) return;
    const cutoff = referenceNow - this.historyWindowMs;
    const filtered = entries.filter((entry) => entry.timestamp >= cutoff);
    this.history.set(asset, filtered);
  }

  private evaluateAlerts(
    asset: string,
    previousPrice: number | undefined,
    currentPrice: number,
    timestamp: number,
  ): void {
    for (const [ruleId, rule] of this.alerts.entries()) {
      if (rule.asset !== asset) continue;

      let triggered = false;
      if (rule.condition === "above") {
        triggered =
          previousPrice === undefined
            ? currentPrice >= rule.threshold
            : previousPrice < rule.threshold && currentPrice >= rule.threshold;
      } else if (rule.condition === "below") {
        triggered =
          previousPrice === undefined
            ? currentPrice <= rule.threshold
            : previousPrice > rule.threshold && currentPrice <= rule.threshold;
      } else if (rule.condition === "crosses") {
        triggered =
          previousPrice !== undefined &&
          ((previousPrice < rule.threshold && currentPrice >= rule.threshold) ||
            (previousPrice > rule.threshold && currentPrice <= rule.threshold));
      } else if (rule.condition === "change_percent") {
        if (previousPrice !== undefined && previousPrice > 0) {
          const pct = Math.abs(((currentPrice - previousPrice) / previousPrice) * 100);
          triggered = pct >= rule.threshold;
        }
      }

      if (!triggered) continue;

      rule.triggeredCount += 1;
      rule.lastTriggeredAt = timestamp;

      const event: PriceAlertEvent = {
        ruleId,
        asset,
        condition: rule.condition,
        threshold: rule.threshold,
        currentPrice,
        timestamp,
        ...(previousPrice !== undefined ? { previousPrice } : {}),
      };

      for (const listener of this.alertListeners) {
        listener(event);
      }

      if (rule.oneShot) {
        this.alerts.delete(ruleId);
      }
    }
  }
}

export function createPriceMonitor(config: PriceMonitorConfig): PriceMonitor {
  return new PriceMonitor(config);
}
