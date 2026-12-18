/**
 * Webhook delivery tracking, analytics, and manual replay (#1096).
 *
 * Tracks every webhook delivery lifecycle state (`sent`, `failed`, `retrying`),
 * supports querying by webhook URL, event type, and status, computes delivery
 * analytics (delivery rate, failure reasons, retry/latency stats), and enables
 * manual replay of failed deliveries.
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type WebhookDeliveryStatus = "sent" | "failed" | "retrying";

export interface WebhookDeliveryRecord {
  /** Unique identifier for this delivery record. */
  id: string;
  /** Target webhook endpoint URL. */
  webhookUrl: string;
  /** Event type associated with the webhook (e.g. `payment.completed`, `tx_confirmed`). */
  eventType: string;
  /** Current delivery status. */
  status: WebhookDeliveryStatus;
  /** ISO-8601 timestamp when the delivery was first recorded. */
  timestamp: string;
  /** ISO-8601 timestamp of the most recent status update. */
  updatedAt: string;
  /** HTTP response status code, when a response was received. */
  responseCode?: number;
  /** Number of retry attempts performed for this delivery. */
  retries: number;
  /** Human-readable failure reason, when status is `failed` or `retrying`. */
  failureReason?: string;
  /** Delivery latency in milliseconds, when measured. */
  latencyMs?: number;
  /** Original webhook payload, retained to support manual replay. */
  payload?: unknown;
  /** Custom HTTP headers sent with the webhook, retained for replay. */
  headers?: Record<string, string>;
  /** Original delivery ID when this record was created by a manual replay. */
  replayedFromId?: string;
}

export interface RecordWebhookDeliveryInput {
  id?: string;
  webhookUrl: string;
  eventType: string;
  status: WebhookDeliveryStatus;
  timestamp?: string;
  responseCode?: number;
  retries?: number;
  failureReason?: string;
  latencyMs?: number;
  payload?: unknown;
  headers?: Record<string, string>;
  replayedFromId?: string;
}

export interface UpdateWebhookDeliveryInput {
  status?: WebhookDeliveryStatus;
  responseCode?: number;
  retries?: number;
  failureReason?: string;
  latencyMs?: number;
}

export interface WebhookDeliveryQuery {
  webhookUrl?: string;
  eventType?: string;
  status?: WebhookDeliveryStatus;
  fromTimestamp?: string;
  toTimestamp?: string;
  limit?: number;
  offset?: number;
}

export interface WebhookFailureReasonStat {
  reason: string;
  count: number;
  percentage: number;
}

export interface WebhookBreakdownStat {
  total: number;
  sent: number;
  failed: number;
  retrying: number;
  deliveryRate: number;
}

export interface WebhookDeliveryAnalytics {
  totalDeliveries: number;
  sentCount: number;
  failedCount: number;
  retryingCount: number;
  /** Ratio of `sentCount / totalDeliveries` in [0, 1] (0 when no deliveries). */
  deliveryRate: number;
  /** Ratio of `failedCount / totalDeliveries` in [0, 1] (0 when no deliveries). */
  failureRate: number;
  averageRetries: number;
  averageLatencyMs: number | null;
  /** Failure reasons sorted by descending occurrence count. */
  failureReasons: WebhookFailureReasonStat[];
  byEventType: Record<string, WebhookBreakdownStat>;
  byWebhookUrl: Record<string, WebhookBreakdownStat>;
}

/**
 * Pluggable persistence interface for webhook delivery history.
 * Applications can supply a database-backed implementation or use the default
 * {@link InMemoryWebhookDeliveryStorage}.
 */
export interface WebhookDeliveryStorage {
  save(record: WebhookDeliveryRecord): void;
  get(id: string): WebhookDeliveryRecord | undefined;
  getAll(): WebhookDeliveryRecord[];
  clear(): void;
}

export interface WebhookReplayResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  latencyMs?: number;
}

export type WebhookReplaySender = (
  record: WebhookDeliveryRecord,
) => Promise<WebhookReplayResult>;

export interface WebhookReplayOptions {
  /** Custom sender function used to deliver the replayed webhook. Defaults to `fetch`. */
  sender?: WebhookReplaySender;
  /** Timeout in milliseconds when using the default `fetch` sender (default: 10000). */
  timeoutMs?: number;
  /** Allow replaying records whose status is not `failed` (default: false). */
  allowNonFailed?: boolean;
}

export interface WebhookDeliveryTrackerOptions {
  storage?: WebhookDeliveryStorage;
  /** Maximum records retained by the default in-memory storage (default: 10000). */
  maxRecords?: number;
  /** Clock provider for deterministic testing. */
  now?: () => Date;
}

const DEFAULT_MAX_RECORDS = 10_000;
const DEFAULT_REPLAY_TIMEOUT_MS = 10_000;

let idSequence = 0;

function generateDeliveryId(now: Date): string {
  idSequence += 1;
  return `whd_${now.getTime().toString(36)}_${idSequence.toString(36)}`;
}

/**
 * Bounded in-memory storage for webhook delivery records.
 */
export class InMemoryWebhookDeliveryStorage implements WebhookDeliveryStorage {
  private readonly records = new Map<string, WebhookDeliveryRecord>();
  private readonly maxRecords: number;

  constructor(maxRecords: number = DEFAULT_MAX_RECORDS) {
    this.maxRecords = maxRecords > 0 ? maxRecords : DEFAULT_MAX_RECORDS;
  }

  save(record: WebhookDeliveryRecord): void {
    if (!this.records.has(record.id) && this.records.size >= this.maxRecords) {
      const oldestKey = this.records.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        this.records.delete(oldestKey);
      }
    }
    this.records.set(record.id, { ...record });
  }

  get(id: string): WebhookDeliveryRecord | undefined {
    const existing = this.records.get(id);
    return existing ? { ...existing } : undefined;
  }

  getAll(): WebhookDeliveryRecord[] {
    return Array.from(this.records.values(), (record) => ({ ...record }));
  }

  clear(): void {
    this.records.clear();
  }
}

async function defaultReplaySender(
  record: WebhookDeliveryRecord,
  timeoutMs: number,
): Promise<WebhookReplayResult> {
  const start = Date.now();
  try {
    const response = await fetch(record.webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Sorokit-Event": record.eventType,
        "X-Sorokit-Replay": "true",
        "X-Sorokit-Original-Delivery-Id": record.id,
        ...(record.headers ?? {}),
      },
      body: JSON.stringify(record.payload ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const latencyMs = Date.now() - start;
    if (!response.ok) {
      return {
        ok: false,
        statusCode: response.status,
        error: `HTTP ${response.status}: ${response.statusText}`,
        latencyMs,
      };
    }

    return {
      ok: true,
      statusCode: response.status,
      latencyMs,
    };
  } catch (cause) {
    return {
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
      latencyMs: Date.now() - start,
    };
  }
}

function buildBreakdown(records: WebhookDeliveryRecord[]): WebhookBreakdownStat {
  let sent = 0;
  let failed = 0;
  let retrying = 0;

  for (const record of records) {
    if (record.status === "sent") sent += 1;
    else if (record.status === "failed") failed += 1;
    else retrying += 1;
  }

  const total = records.length;
  return {
    total,
    sent,
    failed,
    retrying,
    deliveryRate: total > 0 ? sent / total : 0,
  };
}

/**
 * Tracks webhook deliveries, computes analytics, and supports manual replay.
 */
export class WebhookDeliveryTracker {
  private readonly storage: WebhookDeliveryStorage;
  private readonly now: () => Date;

  constructor(options: WebhookDeliveryTrackerOptions = {}) {
    this.storage =
      options.storage ?? new InMemoryWebhookDeliveryStorage(options.maxRecords);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Record a webhook delivery attempt or final state.
   */
  trackDelivery(input: RecordWebhookDeliveryInput): WebhookDeliveryRecord {
    const currentTime = this.now();
    const isoNow = currentTime.toISOString();
    const timestamp = input.timestamp ?? isoNow;
    const id = input.id ?? generateDeliveryId(currentTime);

    const record: WebhookDeliveryRecord = {
      id,
      webhookUrl: input.webhookUrl,
      eventType: input.eventType,
      status: input.status,
      timestamp,
      updatedAt: isoNow,
      retries: input.retries ?? 0,
      ...(input.responseCode !== undefined
        ? { responseCode: input.responseCode }
        : {}),
      ...(input.failureReason !== undefined
        ? { failureReason: input.failureReason }
        : {}),
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(input.headers !== undefined ? { headers: { ...input.headers } } : {}),
      ...(input.replayedFromId !== undefined
        ? { replayedFromId: input.replayedFromId }
        : {}),
    };

    this.storage.save(record);
    return { ...record };
  }

  /**
   * Update an existing tracked delivery (e.g., transitioning from `retrying` to `sent` or `failed`).
   */
  updateDelivery(
    id: string,
    patch: UpdateWebhookDeliveryInput,
  ): SorokitResult<WebhookDeliveryRecord> {
    const existing = this.storage.get(id);
    if (!existing) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Webhook delivery not found: ${id}`,
      );
    }

    const updated: WebhookDeliveryRecord = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.responseCode !== undefined
        ? { responseCode: patch.responseCode }
        : {}),
      ...(patch.retries !== undefined ? { retries: patch.retries } : {}),
      ...(patch.failureReason !== undefined
        ? { failureReason: patch.failureReason }
        : {}),
      ...(patch.latencyMs !== undefined ? { latencyMs: patch.latencyMs } : {}),
      updatedAt: this.now().toISOString(),
    };

    this.storage.save(updated);
    return ok({ ...updated });
  }

  /**
   * Retrieve a single delivery record by ID.
   */
  getDelivery(id: string): WebhookDeliveryRecord | undefined {
    return this.storage.get(id);
  }

  /**
   * Query delivery history filtered by webhook URL, event type, status, and time window.
   */
  queryDeliveries(query: WebhookDeliveryQuery = {}): WebhookDeliveryRecord[] {
    let results = this.storage.getAll();

    if (query.webhookUrl !== undefined) {
      results = results.filter((r) => r.webhookUrl === query.webhookUrl);
    }
    if (query.eventType !== undefined) {
      results = results.filter((r) => r.eventType === query.eventType);
    }
    if (query.status !== undefined) {
      results = results.filter((r) => r.status === query.status);
    }
    if (query.fromTimestamp !== undefined) {
      const fromMs = Date.parse(query.fromTimestamp);
      if (!Number.isNaN(fromMs)) {
        results = results.filter((r) => Date.parse(r.timestamp) >= fromMs);
      }
    }
    if (query.toTimestamp !== undefined) {
      const toMs = Date.parse(query.toTimestamp);
      if (!Number.isNaN(toMs)) {
        results = results.filter((r) => Date.parse(r.timestamp) <= toMs);
      }
    }

    const offset = query.offset !== undefined && query.offset > 0 ? query.offset : 0;
    if (query.limit !== undefined && query.limit >= 0) {
      return results.slice(offset, offset + query.limit);
    }
    return offset > 0 ? results.slice(offset) : results;
  }

  /**
   * Compute delivery analytics and failure statistics across matching deliveries.
   */
  getAnalytics(query: WebhookDeliveryQuery = {}): WebhookDeliveryAnalytics {
    const records = this.queryDeliveries({
      ...(query.webhookUrl !== undefined ? { webhookUrl: query.webhookUrl } : {}),
      ...(query.eventType !== undefined ? { eventType: query.eventType } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.fromTimestamp !== undefined
        ? { fromTimestamp: query.fromTimestamp }
        : {}),
      ...(query.toTimestamp !== undefined
        ? { toTimestamp: query.toTimestamp }
        : {}),
    });

    const totalDeliveries = records.length;
    let sentCount = 0;
    let failedCount = 0;
    let retryingCount = 0;
    let totalRetries = 0;
    let latencySum = 0;
    let latencyCount = 0;

    const reasonCounts = new Map<string, number>();
    const eventGroups = new Map<string, WebhookDeliveryRecord[]>();
    const urlGroups = new Map<string, WebhookDeliveryRecord[]>();

    for (const record of records) {
      if (record.status === "sent") {
        sentCount += 1;
      } else if (record.status === "failed") {
        failedCount += 1;
        const reason =
          record.failureReason ??
          (record.responseCode !== undefined
            ? `HTTP ${record.responseCode}`
            : "Unknown failure");
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      } else {
        retryingCount += 1;
      }

      totalRetries += record.retries;
      if (record.latencyMs !== undefined && Number.isFinite(record.latencyMs)) {
        latencySum += record.latencyMs;
        latencyCount += 1;
      }

      const eventList = eventGroups.get(record.eventType) ?? [];
      eventList.push(record);
      eventGroups.set(record.eventType, eventList);

      const urlList = urlGroups.get(record.webhookUrl) ?? [];
      urlList.push(record);
      urlGroups.set(record.webhookUrl, urlList);
    }

    const failureReasons: WebhookFailureReasonStat[] = Array.from(
      reasonCounts.entries(),
    )
      .map(([reason, count]) => ({
        reason,
        count,
        percentage: failedCount > 0 ? (count / failedCount) * 100 : 0,
      }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

    const byEventType: Record<string, WebhookBreakdownStat> = {};
    for (const [eventType, group] of eventGroups.entries()) {
      byEventType[eventType] = buildBreakdown(group);
    }

    const byWebhookUrl: Record<string, WebhookBreakdownStat> = {};
    for (const [url, group] of urlGroups.entries()) {
      byWebhookUrl[url] = buildBreakdown(group);
    }

    return {
      totalDeliveries,
      sentCount,
      failedCount,
      retryingCount,
      deliveryRate: totalDeliveries > 0 ? sentCount / totalDeliveries : 0,
      failureRate: totalDeliveries > 0 ? failedCount / totalDeliveries : 0,
      averageRetries: totalDeliveries > 0 ? totalRetries / totalDeliveries : 0,
      averageLatencyMs: latencyCount > 0 ? latencySum / latencyCount : null,
      failureReasons,
      byEventType,
      byWebhookUrl,
    };
  }

  /**
   * Manually replay a failed webhook delivery and track the replay outcome.
   */
  async replayDelivery(
    id: string,
    options: WebhookReplayOptions = {},
  ): Promise<SorokitResult<WebhookDeliveryRecord>> {
    const original = this.storage.get(id);
    if (!original) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Webhook delivery not found: ${id}`,
      );
    }

    if (!options.allowNonFailed && original.status !== "failed") {
      return err(
        SorokitErrorCode.VALIDATION,
        `Cannot replay webhook delivery ${id} with status "${original.status}". Only failed deliveries can be replayed unless allowNonFailed is true.`,
      );
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
    const sender: WebhookReplaySender =
      options.sender ?? ((rec) => defaultReplaySender(rec, timeoutMs));

    const replayOutcome = await sender(original);

    const replayedRecord = this.trackDelivery({
      webhookUrl: original.webhookUrl,
      eventType: original.eventType,
      status: replayOutcome.ok ? "sent" : "failed",
      retries: original.retries + 1,
      replayedFromId: original.id,
      ...(replayOutcome.statusCode !== undefined
        ? { responseCode: replayOutcome.statusCode }
        : {}),
      ...(!replayOutcome.ok
        ? { failureReason: replayOutcome.error ?? "Replay delivery failed" }
        : {}),
      ...(replayOutcome.latencyMs !== undefined
        ? { latencyMs: replayOutcome.latencyMs }
        : {}),
      ...(original.payload !== undefined ? { payload: original.payload } : {}),
      ...(original.headers !== undefined ? { headers: original.headers } : {}),
    });

    if (!replayOutcome.ok) {
      return err(
        SorokitErrorCode.NETWORK_ERROR,
        `Webhook replay failed for ${original.webhookUrl}: ${replayedRecord.failureReason ?? "Unknown error"}`,
        replayedRecord,
      );
    }

    return ok(replayedRecord);
  }

  /**
   * Manually replay all failed deliveries matching the given filter.
   */
  async replayFailedDeliveries(
    query: Omit<WebhookDeliveryQuery, "status"> = {},
    options: WebhookReplayOptions = {},
  ): Promise<SorokitResult<WebhookDeliveryRecord[]>> {
    const failedDeliveries = this.queryDeliveries({
      ...query,
      status: "failed",
    });

    const replayed: WebhookDeliveryRecord[] = [];
    for (const delivery of failedDeliveries) {
      const result = await this.replayDelivery(delivery.id, options);
      if (result.status === "ok") {
        replayed.push(result.data);
      } else if (
        result.error.cause &&
        typeof result.error.cause === "object" &&
        "id" in result.error.cause
      ) {
        replayed.push(result.error.cause as WebhookDeliveryRecord);
      }
    }

    return ok(replayed);
  }

  /**
   * Clear all tracked delivery records.
   */
  clearHistory(): void {
    this.storage.clear();
  }
}

export function createWebhookDeliveryTracker(
  options?: WebhookDeliveryTrackerOptions,
): WebhookDeliveryTracker {
  return new WebhookDeliveryTracker(options);
}

// ─── Default global tracker helpers ──────────────────────────────────────────

const defaultWebhookTracker = new WebhookDeliveryTracker();

export function trackWebhookDelivery(
  input: RecordWebhookDeliveryInput,
): WebhookDeliveryRecord {
  return defaultWebhookTracker.trackDelivery(input);
}

export function updateWebhookDelivery(
  id: string,
  patch: UpdateWebhookDeliveryInput,
): SorokitResult<WebhookDeliveryRecord> {
  return defaultWebhookTracker.updateDelivery(id, patch);
}

export function getWebhookDelivery(
  id: string,
): WebhookDeliveryRecord | undefined {
  return defaultWebhookTracker.getDelivery(id);
}

export function queryWebhookDeliveries(
  query?: WebhookDeliveryQuery,
): WebhookDeliveryRecord[] {
  return defaultWebhookTracker.queryDeliveries(query);
}

export function getWebhookDeliveryAnalytics(
  query?: WebhookDeliveryQuery,
): WebhookDeliveryAnalytics {
  return defaultWebhookTracker.getAnalytics(query);
}

export function replayWebhookDelivery(
  id: string,
  options?: WebhookReplayOptions,
): Promise<SorokitResult<WebhookDeliveryRecord>> {
  return defaultWebhookTracker.replayDelivery(id, options);
}

export function replayFailedWebhooks(
  query?: Omit<WebhookDeliveryQuery, "status">,
  options?: WebhookReplayOptions,
): Promise<SorokitResult<WebhookDeliveryRecord[]>> {
  return defaultWebhookTracker.replayFailedDeliveries(query, options);
}

export function clearWebhookDeliveryHistory(): void {
  defaultWebhookTracker.clearHistory();
}
