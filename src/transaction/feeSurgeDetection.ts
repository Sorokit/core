import { createHorizonServer } from "../shared/serverFactory";
import { calculateMedian, SURGE_MULTIPLIER } from "./feeSurge";

export interface FeeSample {
  fee: number | string;
  transactionHash?: string;
}

export interface FeeSurgeEvent {
  fee: number;
  medianFee: number;
  multiplier: number;
  /** Fee observations used as the baseline, followed by the surging fee. */
  feeHistory: number[];
  recommendedFee: number;
  detectedAt: Date;
  transactionHash?: string;
}

export interface FeeStatistics {
  sampleCount: number;
  medianFee: number;
  averageFee: number;
  minFee: number | null;
  maxFee: number | null;
  lastFee: number | null;
  surgeCount: number;
  lastSurge: FeeSurgeEvent | null;
}

export interface FeeSurgeDetectorOptions {
  /** Number of recent observations retained; default 10. */
  windowSize?: number;
  /** Surge multiplier applied to the rolling median; default 2. */
  multiplier?: number;
  /** Interval between Horizon polls; default 5000 ms. */
  pollIntervalMs?: number;
  /** Injectable source used by tests or custom Horizon-compatible providers. */
  loadFees?: (horizonUrl: string, limit: number) => Promise<FeeSample[]>;
  onSurge?: (event: FeeSurgeEvent) => void;
  onError?: (cause: unknown) => void;
  now?: () => Date;
}

export type FeeSurgeListener = (event: FeeSurgeEvent) => void;

const DEFAULT_WINDOW_SIZE = 10;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_SEEN_TRANSACTIONS = 2_000;

function parseFee(fee: number | string): number {
  const value = typeof fee === "number" ? fee : Number(fee);
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("Fee must be a finite non-negative number of stroops.");
  }
  return value;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Tracks recent network transaction fees and notifies listeners when a fee is
 * strictly greater than the configured multiple of the rolling median.
 */
export class FeeSurgeDetector {
  private readonly fees: number[] = [];
  private readonly listeners = new Set<FeeSurgeListener>();
  private readonly seenTransactions = new Set<string>();
  private surgeCount = 0;
  private lastSurge: FeeSurgeEvent | null = null;
  private controller: AbortController | undefined;
  private runPromise: Promise<void> | undefined;

  private readonly windowSize: number;
  private readonly multiplier: number;
  private readonly pollIntervalMs: number;

  constructor(private readonly options: FeeSurgeDetectorOptions = {}) {
    this.windowSize = Math.max(1, Math.floor(options.windowSize ?? DEFAULT_WINDOW_SIZE));
    this.multiplier = options.multiplier ?? SURGE_MULTIPLIER;
    this.pollIntervalMs = Math.max(1, Math.floor(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    if (!Number.isFinite(this.multiplier) || this.multiplier <= 0) {
      throw new RangeError("multiplier must be a positive finite number.");
    }
  }

  subscribe(listener: FeeSurgeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Add one fee sample and return the event if it crosses the surge threshold. */
  recordFee(fee: number | string, transactionHash?: string): FeeSurgeEvent | null {
    const currentFee = parseFee(fee);
    const baseline = [...this.fees];
    const medianFee = baseline.length > 0 ? calculateMedian(baseline) : 0;
    const event = medianFee > 0 && currentFee > medianFee * this.multiplier
      ? {
          fee: currentFee,
          medianFee,
          multiplier: this.multiplier,
          feeHistory: [...baseline, currentFee],
          recommendedFee: Math.ceil(Math.max(currentFee, medianFee * this.multiplier)),
          detectedAt: this.options.now?.() ?? new Date(),
          ...(transactionHash ? { transactionHash } : {}),
        }
      : null;

    this.fees.push(currentFee);
    if (this.fees.length > this.windowSize) this.fees.splice(0, this.fees.length - this.windowSize);
    if (event) {
      this.surgeCount++;
      this.lastSurge = event;
      const callbacks = [
        ...(this.options.onSurge ? [this.options.onSurge] : []),
        ...this.listeners,
      ];
      for (const callback of callbacks) {
        try {
          callback(event);
        } catch (cause) {
          try {
            this.options.onError?.(cause);
          } catch {
            // Observability callbacks must not interrupt fee monitoring.
          }
        }
      }
    }
    return event;
  }

  getStatistics(): FeeStatistics {
    const sampleCount = this.fees.length;
    const total = this.fees.reduce((sum, fee) => sum + fee, 0);
    return {
      sampleCount,
      medianFee: sampleCount > 0 ? calculateMedian(this.fees) : 0,
      averageFee: sampleCount > 0 ? total / sampleCount : 0,
      minFee: sampleCount > 0 ? Math.min(...this.fees) : null,
      maxFee: sampleCount > 0 ? Math.max(...this.fees) : null,
      lastFee: this.fees.at(-1) ?? null,
      surgeCount: this.surgeCount,
      lastSurge: this.lastSurge,
    };
  }

  getFeeHistory(): number[] {
    return [...this.fees];
  }

  /** Fetch recent Horizon transaction fees once and record each unseen transaction. */
  async pollOnce(horizonUrl: string): Promise<number> {
    const samples = this.options.loadFees
      ? await this.options.loadFees(horizonUrl, this.windowSize)
      : await this.loadHorizonFees(horizonUrl);
    let added = 0;
    for (const sample of [...samples].reverse()) {
      const id = sample.transactionHash;
      if (id && this.seenTransactions.has(id)) continue;
      if (id) {
        this.seenTransactions.add(id);
        if (this.seenTransactions.size > MAX_SEEN_TRANSACTIONS) {
          const oldest = this.seenTransactions.values().next().value as string | undefined;
          if (oldest) this.seenTransactions.delete(oldest);
        }
      }
      this.recordFee(sample.fee, id);
      added++;
    }
    return added;
  }

  /** Poll Horizon until aborted. The promise resolves when polling stops. */
  start(horizonUrl: string, signal?: AbortSignal): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.controller = new AbortController();
    const controller = this.controller;
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (signal?.aborted) controller.abort();

    this.runPromise = this.runPolling(horizonUrl, controller.signal).finally(() => {
      signal?.removeEventListener("abort", abortFromCaller);
      this.controller = undefined;
      this.runPromise = undefined;
    });
    return this.runPromise;
  }

  stop(): void {
    this.controller?.abort();
  }

  private async runPolling(horizonUrl: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.pollOnce(horizonUrl);
      } catch (cause) {
        this.options.onError?.(cause);
      }
      if (!signal.aborted) await delay(this.pollIntervalMs, signal);
    }
  }

  private async loadHorizonFees(horizonUrl: string): Promise<FeeSample[]> {
    const page = await createHorizonServer(horizonUrl)
      .transactions()
      .order("desc")
      .limit(this.windowSize)
      .call();
    return page.records.map((record) => ({
      fee: String(record.fee_charged),
      ...(typeof record.hash === "string" ? { transactionHash: record.hash } : {}),
    }));
  }
}

export function createFeeSurgeDetector(options?: FeeSurgeDetectorOptions): FeeSurgeDetector {
  return new FeeSurgeDetector(options);
}
