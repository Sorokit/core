import { beforeEach, describe, expect, it, vi } from "vitest";
import { SorokitErrorCode } from "../shared/response";
import {
  InMemoryWebhookDeliveryStorage,
  WebhookDeliveryTracker,
  clearWebhookDeliveryHistory,
  createWebhookDeliveryTracker,
  getWebhookDelivery,
  getWebhookDeliveryAnalytics,
  queryWebhookDeliveries,
  replayFailedWebhooks,
  replayWebhookDelivery,
  trackWebhookDelivery,
  updateWebhookDelivery,
} from "../transaction/webhookTracking";

describe("Webhook Delivery Tracking and Analytics (#1096)", () => {
  beforeEach(() => {
    clearWebhookDeliveryHistory();
  });

  it("tracks sent, failed, and retrying webhook deliveries", () => {
    const sent = trackWebhookDelivery({
      webhookUrl: "https://merchant.example/webhooks",
      eventType: "payment.completed",
      status: "sent",
      responseCode: 200,
      retries: 0,
      latencyMs: 120,
      payload: { paymentId: "pay_1" },
    });

    const retrying = trackWebhookDelivery({
      webhookUrl: "https://merchant.example/webhooks",
      eventType: "payment.pending",
      status: "retrying",
      responseCode: 503,
      retries: 1,
      failureReason: "HTTP 503: Service Unavailable",
    });

    const failed = trackWebhookDelivery({
      webhookUrl: "https://backup.example/webhooks",
      eventType: "payment.failed",
      status: "failed",
      responseCode: 500,
      retries: 3,
      failureReason: "HTTP 500: Internal Server Error",
      payload: { paymentId: "pay_2" },
    });

    expect(getWebhookDelivery(sent.id)?.status).toBe("sent");
    expect(getWebhookDelivery(retrying.id)?.status).toBe("retrying");
    expect(getWebhookDelivery(failed.id)?.status).toBe("failed");
    expect(getWebhookDelivery(failed.id)?.retries).toBe(3);
  });

  it("updates delivery status from retrying to sent", () => {
    const tracked = trackWebhookDelivery({
      webhookUrl: "https://merchant.example/webhooks",
      eventType: "payment.completed",
      status: "retrying",
      retries: 1,
      failureReason: "Connection reset",
    });

    const updated = updateWebhookDelivery(tracked.id, {
      status: "sent",
      responseCode: 200,
      retries: 2,
      latencyMs: 95,
    });

    expect(updated.status).toBe("ok");
    if (updated.status === "ok") {
      expect(updated.data.status).toBe("sent");
      expect(updated.data.responseCode).toBe(200);
      expect(updated.data.retries).toBe(2);
    }

    const missing = updateWebhookDelivery("non-existent-id", { status: "sent" });
    expect(missing.status).toBe("error");
    if (missing.status === "error") {
      expect(missing.error.code).toBe(SorokitErrorCode.VALIDATION);
    }
  });

  it("queries deliveries by webhookUrl, eventType, status, and pagination", () => {
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.completed",
      status: "sent",
      responseCode: 200,
    });
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.failed",
      status: "failed",
      responseCode: 500,
      failureReason: "Server error",
    });
    trackWebhookDelivery({
      webhookUrl: "https://b.example/hook",
      eventType: "payment.completed",
      status: "failed",
      failureReason: "Timeout",
    });

    expect(queryWebhookDeliveries({ webhookUrl: "https://a.example/hook" })).toHaveLength(2);
    expect(queryWebhookDeliveries({ eventType: "payment.completed" })).toHaveLength(2);
    expect(queryWebhookDeliveries({ status: "failed" })).toHaveLength(2);
    expect(
      queryWebhookDeliveries({
        webhookUrl: "https://a.example/hook",
        status: "failed",
      }),
    ).toHaveLength(1);
    expect(queryWebhookDeliveries({ limit: 1, offset: 1 })).toHaveLength(1);
  });

  it("computes delivery rate, failure reasons, and breakdowns", () => {
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.completed",
      status: "sent",
      responseCode: 200,
      retries: 0,
      latencyMs: 100,
    });
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.completed",
      status: "sent",
      responseCode: 204,
      retries: 1,
      latencyMs: 200,
    });
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.completed",
      status: "failed",
      responseCode: 500,
      retries: 3,
      failureReason: "HTTP 500",
      latencyMs: 300,
    });
    trackWebhookDelivery({
      webhookUrl: "https://b.example/hook",
      eventType: "payment.failed",
      status: "failed",
      retries: 2,
      failureReason: "Timeout",
    });

    const analytics = getWebhookDeliveryAnalytics();
    expect(analytics.totalDeliveries).toBe(4);
    expect(analytics.sentCount).toBe(2);
    expect(analytics.failedCount).toBe(2);
    expect(analytics.retryingCount).toBe(0);
    expect(analytics.deliveryRate).toBe(0.5);
    expect(analytics.failureRate).toBe(0.5);
    expect(analytics.averageRetries).toBe(1.5);
    expect(analytics.averageLatencyMs).toBe(200);
    expect(analytics.failureReasons).toEqual([
      { reason: "HTTP 500", count: 1, percentage: 50 },
      { reason: "Timeout", count: 1, percentage: 50 },
    ]);
    expect(analytics.byEventType["payment.completed"]?.total).toBe(3);
    expect(analytics.byWebhookUrl["https://b.example/hook"]?.failed).toBe(1);
  });

  it("manually replays a failed webhook delivery and records the result", async () => {
    const failed = trackWebhookDelivery({
      webhookUrl: "https://merchant.example/webhooks",
      eventType: "payment.completed",
      status: "failed",
      responseCode: 502,
      retries: 2,
      failureReason: "Bad Gateway",
      payload: { txHash: "abc123" },
    });

    const sender = vi.fn().mockResolvedValue({
      ok: true,
      statusCode: 200,
      latencyMs: 42,
    });

    const replayResult = await replayWebhookDelivery(failed.id, { sender });
    expect(sender).toHaveBeenCalledTimes(1);
    expect(replayResult.status).toBe("ok");
    if (replayResult.status === "ok") {
      expect(replayResult.data.status).toBe("sent");
      expect(replayResult.data.responseCode).toBe(200);
      expect(replayResult.data.retries).toBe(3);
      expect(replayResult.data.replayedFromId).toBe(failed.id);
    }
  });

  it("rejects replaying a non-failed delivery unless allowNonFailed is set", async () => {
    const sent = trackWebhookDelivery({
      webhookUrl: "https://merchant.example/webhooks",
      eventType: "payment.completed",
      status: "sent",
      responseCode: 200,
    });

    const rejected = await replayWebhookDelivery(sent.id);
    expect(rejected.status).toBe("error");
    if (rejected.status === "error") {
      expect(rejected.error.code).toBe(SorokitErrorCode.VALIDATION);
    }

    const allowed = await replayWebhookDelivery(sent.id, {
      allowNonFailed: true,
      sender: async () => ({ ok: true, statusCode: 200 }),
    });
    expect(allowed.status).toBe("ok");
  });

  it("replays all failed deliveries matching a query", async () => {
    trackWebhookDelivery({
      webhookUrl: "https://a.example/hook",
      eventType: "payment.completed",
      status: "failed",
      failureReason: "Timeout",
    });
    trackWebhookDelivery({
      webhookUrl: "https://b.example/hook",
      eventType: "payment.completed",
      status: "failed",
      failureReason: "HTTP 500",
    });

    const sender = vi.fn().mockResolvedValue({ ok: true, statusCode: 200 });
    const res = await replayFailedWebhooks(
      { webhookUrl: "https://a.example/hook" },
      { sender },
    );

    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.data).toHaveLength(1);
      expect(res.data[0]?.webhookUrl).toBe("https://a.example/hook");
      expect(res.data[0]?.status).toBe("sent");
    }
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it("enforces maxRecords capacity in InMemoryWebhookDeliveryStorage", () => {
    const storage = new InMemoryWebhookDeliveryStorage(2);
    const tracker = createWebhookDeliveryTracker({ storage });

    const r1 = tracker.trackDelivery({
      webhookUrl: "https://a.example",
      eventType: "e1",
      status: "sent",
    });
    tracker.trackDelivery({
      webhookUrl: "https://a.example",
      eventType: "e2",
      status: "sent",
    });
    tracker.trackDelivery({
      webhookUrl: "https://a.example",
      eventType: "e3",
      status: "sent",
    });

    expect(tracker).toBeInstanceOf(WebhookDeliveryTracker);
    expect(tracker.getDelivery(r1.id)).toBeUndefined();
    expect(tracker.queryDeliveries()).toHaveLength(2);
  });
});
