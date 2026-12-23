import type { AccountInfo, AssetBalance } from "./types";
import { streamAccount, type AccountStreamConfig } from "./streamAccount";

export interface BalanceChangeNotification {
  publicKey: string;
  assetCode: string;
  assetIssuer: string | null;
  assetType: AssetBalance["assetType"];
  oldBalance: string | null;
  newBalance: string | null;
  /** Exact decimal difference (new balance minus old balance). */
  delta: string;
  detectedAt: Date;
}

export interface BalanceThresholdNotification extends BalanceChangeNotification {
  threshold: string | number;
}

export interface BalanceThresholdRule {
  assetCode: string;
  /** Omit to match any issuer; pass null for the native asset. */
  assetIssuer?: string | null;
  /** Emit when the balance crosses from at/above this value to below it. */
  below: string | number;
}

export type BalanceChangeListener = (notification: BalanceChangeNotification) => void;
export type BalanceThresholdListener = (notification: BalanceThresholdNotification) => void;

export interface BalanceNotificationMonitorOptions {
  stream?: AccountStreamConfig;
  signal?: AbortSignal;
  now?: () => Date;
  onListenerError?: (cause: unknown) => void;
}

function decimalParts(value: string): { coefficient: bigint; scale: number } | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const fraction = match[3] ?? "";
  const sign = match[1] === "-" ? -1n : 1n;
  return { coefficient: sign * BigInt(`${match[2]}${fraction}`), scale: fraction.length };
}

function decimalDifference(next: string, previous: string): string {
  const a = decimalParts(next);
  const b = decimalParts(previous);
  if (!a || !b) return (Number(next) - Number(previous)).toString();
  const scale = Math.max(a.scale, b.scale);
  const left = a.coefficient * 10n ** BigInt(scale - a.scale);
  const right = b.coefficient * 10n ** BigInt(scale - b.scale);
  const value = left - right;
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  if (scale === 0) return `${negative ? "-" : ""}${digits}`;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function balanceKey(balance: AssetBalance): string {
  return `${balance.assetCode}:${balance.assetIssuer ?? ""}`;
}

/** Compare two account snapshots and return add, change, and removal events. */
export function getBalanceChanges(
  publicKey: string,
  previous: AccountInfo | null,
  current: AccountInfo,
  now: () => Date = () => new Date(),
): BalanceChangeNotification[] {
  const oldBalances = new Map((previous?.balances ?? []).map((balance) => [balanceKey(balance), balance]));
  const newBalances = new Map(current.balances.map((balance) => [balanceKey(balance), balance]));
  const detectedAt = now();
  const changes: BalanceChangeNotification[] = [];

  for (const [key, next] of newBalances) {
    const old = oldBalances.get(key);
    if (old && old.balance === next.balance) continue;
    changes.push({
      publicKey,
      assetCode: next.assetCode,
      assetIssuer: next.assetIssuer,
      assetType: next.assetType,
      oldBalance: old?.balance ?? null,
      newBalance: next.balance,
      delta: old ? decimalDifference(next.balance, old.balance) : next.balance,
      detectedAt,
    });
  }

  for (const [key, old] of oldBalances) {
    if (newBalances.has(key)) continue;
    changes.push({
      publicKey,
      assetCode: old.assetCode,
      assetIssuer: old.assetIssuer,
      assetType: old.assetType,
      oldBalance: old.balance,
      newBalance: null,
      delta: decimalDifference("0", old.balance),
      detectedAt,
    });
  }
  return changes;
}

/**
 * Poll account streaming once per configured interval and fan balance changes
 * out to any number of listeners. Stop the monitor with `stop()` or the
 * optional signal supplied in the monitor options.
 */
export class BalanceNotificationMonitor {
  private readonly listeners = new Set<BalanceChangeListener>();
  private readonly thresholdListeners = new Set<{
    rule: BalanceThresholdRule;
    listener: BalanceThresholdListener;
  }>();
  private controller: AbortController | undefined;
  private runPromise: Promise<void> | undefined;
  private latest: AccountInfo | undefined;

  constructor(
    private readonly horizonUrl: string,
    private readonly publicKey: string,
    private readonly options: BalanceNotificationMonitorOptions = {},
  ) {}

  subscribe(listener: BalanceChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeBelowThreshold(
    rule: BalanceThresholdRule,
    listener: BalanceThresholdListener,
  ): () => void {
    this.thresholdListeners.add({ rule, listener });
    return () => {
      for (const entry of this.thresholdListeners) {
        if (entry.rule === rule && entry.listener === listener) {
          this.thresholdListeners.delete(entry);
          break;
        }
      }
    };
  }

  getLatestAccount(): AccountInfo | undefined {
    return this.latest;
  }

  start(): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const abortFromCaller = () => this.controller?.abort();
    this.options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (this.options.signal?.aborted) this.controller.abort();
    this.runPromise = this.run(signal).finally(() => {
      this.options.signal?.removeEventListener("abort", abortFromCaller);
      this.controller = undefined;
      this.runPromise = undefined;
    });
    return this.runPromise;
  }

  stop(): void {
    this.controller?.abort();
  }

  private async run(signal: AbortSignal): Promise<void> {
    for await (const result of streamAccount(
      this.horizonUrl,
      this.publicKey,
      this.options.stream,
      signal,
    )) {
      if (signal.aborted || result.status !== "ok") continue;
      const account = result.data;
      const changes = getBalanceChanges(
        this.publicKey,
        this.latest ?? null,
        account,
        this.options.now,
      );
      this.latest = account;
      for (const change of changes) this.dispatch(change);
    }
  }

  private dispatch(change: BalanceChangeNotification): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (cause) {
        this.options.onListenerError?.(cause);
      }
    }

    for (const { rule, listener } of this.thresholdListeners) {
      if (rule.assetCode !== change.assetCode) continue;
      if (rule.assetIssuer !== undefined && rule.assetIssuer !== change.assetIssuer) continue;
      if (change.newBalance === null) continue;
      const threshold = Number(rule.below);
      const previous = change.oldBalance === null ? null : Number(change.oldBalance);
      const next = Number(change.newBalance);
      if (!Number.isFinite(threshold) || !Number.isFinite(next)) continue;
      if (next >= threshold || (previous !== null && (!Number.isFinite(previous) || previous < threshold))) continue;
      try {
        listener({ ...change, threshold: rule.below });
      } catch (cause) {
        this.options.onListenerError?.(cause);
      }
    }
  }
}

export function createBalanceNotificationMonitor(
  horizonUrl: string,
  publicKey: string,
  options?: BalanceNotificationMonitorOptions,
): BalanceNotificationMonitor {
  return new BalanceNotificationMonitor(horizonUrl, publicKey, options);
}
