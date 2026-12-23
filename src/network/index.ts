export { AdaptiveRateLimiter, adaptiveRateLimiter, parseRetryAfter } from "./adaptiveRateLimiter";
export type { AdaptiveRateLimiterOptions, RateLimitState, RateLimitedResponse } from "./adaptiveRateLimiter";
export { RateLimitTracker, createRateLimitTracker } from "./rateLimitTracker";
export type { RateLimitUsage, RateLimitTrackerOptions } from "./rateLimitTracker";
export { executeWithTimeout } from "./timeoutHandler";
export { executeWithRetry, isTransientError } from "./retryLogic";
export type { RetryAttemptInfo, RetryOptions } from "./retryLogic";
export { resolveNetwork } from "./resolveNetwork";
export type { NetworkOverrides } from "./resolveNetwork";
export * from "./fallback";

// ─── Request batching (#611) ────────────────────────────────────────────────
export { createRequestBatcher } from "./requestBatching";
export type {
  RequestBatcher,
  RequestBatcherConfig,
  RequestBatcherStats,
  BatchFetcher,
} from "./requestBatching";

// ─── Circuit breaker (#186) ────────────────────────────────────────────────────
export { CircuitBreaker, CircuitBreakerRegistry, CircuitOpenError } from "./circuitBreaker";
export type {
  CircuitBreakerConfig,
  CircuitBreakerMetrics,
  CircuitState,
  CircuitStateChangeEvent,
} from "./circuitBreaker";
export type { NetworkType, NetworkConfig } from "./types";
export { NETWORK_DEFAULTS } from "./config";

// Keep getNetwork and setNetwork as thin wrappers for backward compat
// within the codebase — they delegate to resolveNetwork
export { getNetwork } from "./getNetwork";
export { setNetwork } from "./setNetwork";

export { NetworkSwitcher } from "./networkSwitcher";
export type { CustomNetwork, NetworkOption, NetworkInfo, NetworkStatus, NetworkSwitchListener, NetworkStatusListener, NetworkSwitchUnsubscribe, NetworkSwitcherConfig } from "./networkSwitcher";

import { ok } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type NetworkHealthStatus = "healthy" | "degraded" | "down";

export interface NetworkEndpointHealth {
  /** Per-endpoint status: down = unreachable/timed out, degraded = slow or non-OK, healthy otherwise. */
  status?: NetworkHealthStatus;
  reachable: boolean;
  latencyMs: number | null;
  httpStatus?: number;
  error?: string;
}

export interface NetworkHealthReport {
  status: NetworkHealthStatus;
  horizon: NetworkEndpointHealth;
  rpc: NetworkEndpointHealth;
  issues: string[];
  recommendations: string[];
}

export interface CheckNetworkHealthOptions {
  /** Per-endpoint timeout in milliseconds. Default: 5000. */
  timeoutMs?: number;
  /** Timeout applied independently to each endpoint; overrides timeoutMs. Default: 5000. */
  endpointTimeoutMs?: number;
  /** Horizon-only timeout; overrides endpointTimeoutMs. */
  horizonTimeoutMs?: number;
  /** Soroban RPC-only timeout; overrides endpointTimeoutMs. */
  rpcTimeoutMs?: number;
  /** Override fetch implementation — useful for tests. */
  fetchFn?: typeof fetch;
  /** Latency threshold in ms above which an endpoint is considered slow. Default: 1500. */
  slowLatencyMs?: number;
}

interface EndpointProbe {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

async function pingEndpoint(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  probe: EndpointProbe = {},
): Promise<NetworkEndpointHealth> {
  const start = Date.now();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: probe.method ?? "GET",
      ...(probe.headers ? { headers: probe.headers } : {}),
      ...(probe.body !== undefined ? { body: probe.body } : {}),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;
    return {
      reachable: res.ok,
      latencyMs,
      httpStatus: res.status,
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (cause) {
    const latencyMs = Date.now() - start;
    const message = cause instanceof Error ? cause.message : String(cause);
    return {
      reachable: false,
      latencyMs,
      error: message,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Diagnose Horizon + Soroban RPC connectivity and report latency, status,
 * and recommendations. Never throws — always returns a SorokitResult.
 */
export async function checkNetworkHealth(
  horizonUrl: string,
  rpcUrl: string,
  options?: CheckNetworkHealthOptions,
): Promise<SorokitResult<NetworkHealthReport>> {
  const fetchFn =
    options?.fetchFn ?? (typeof fetch !== "undefined" ? fetch : undefined);
  const baseTimeoutMs = options?.endpointTimeoutMs ?? options?.timeoutMs ?? 5000;
  const horizonTimeoutMs = options?.horizonTimeoutMs ?? baseTimeoutMs;
  const rpcTimeoutMs = options?.rpcTimeoutMs ?? baseTimeoutMs;
  const slowLatencyMs = options?.slowLatencyMs ?? 1500;

  if (!fetchFn) {
    return ok({
      status: "down" as NetworkHealthStatus,
      horizon: { reachable: false, latencyMs: null, error: "no fetch implementation" },
      rpc: { reachable: false, latencyMs: null, error: "no fetch implementation" },
      issues: ["No fetch implementation available."],
      recommendations: ["Provide options.fetchFn when running outside a browser."],
    });
  }

  const horizonPingUrl = `${horizonUrl.replace(/\/$/, "")}/ledgers?limit=1`;
  // The Soroban RPC root does not answer bare GET requests (providers return
  // 404/405), so probe the standard JSON-RPC `getHealth` method instead.
  const rpcPingUrl = rpcUrl.replace(/\/$/, "");
  const rpcHealthProbe: EndpointProbe = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth", params: [] }),
  };
  const [horizon, rpc] = await Promise.all([
    pingEndpoint(horizonPingUrl, fetchFn, horizonTimeoutMs),
    pingEndpoint(rpcPingUrl, fetchFn, rpcTimeoutMs, rpcHealthProbe),
  ]);

  const endpointStatus = (e: NetworkEndpointHealth): NetworkHealthStatus =>
    !e.reachable ? "down" : e.latencyMs !== null && e.latencyMs > slowLatencyMs ? "degraded" : "healthy";
  horizon.status = endpointStatus(horizon);
  rpc.status = endpointStatus(rpc);

  const issues: string[] = [];
  const recommendations: string[] = [];

  if (!horizon.reachable) {
    issues.push(`Horizon endpoint unreachable: ${horizon.error ?? "unknown"}`);
    recommendations.push("Check Horizon URL and internet connectivity.");
  } else if (horizon.latencyMs !== null && horizon.latencyMs > slowLatencyMs) {
    issues.push(`Horizon latency is high (${horizon.latencyMs}ms).`);
    recommendations.push("Consider using a geographically closer Horizon node.");
  }

  if (!rpc.reachable) {
    issues.push(`Soroban RPC unreachable: ${rpc.error ?? "unknown"}`);
    recommendations.push("Check RPC URL and node health.");
  } else if (rpc.latencyMs !== null && rpc.latencyMs > slowLatencyMs) {
    issues.push(`Soroban RPC latency is high (${rpc.latencyMs}ms).`);
    recommendations.push("Consider switching to a faster RPC provider.");
  }

  let status: NetworkHealthStatus;
  if (!horizon.reachable && !rpc.reachable) {
    status = "down";
  } else if (!horizon.reachable || !rpc.reachable || issues.length > 0) {
    status = "degraded";
  } else {
    status = "healthy";
  }

  return ok({ status, horizon, rpc, issues, recommendations });
}

export { CongestionMonitor, createCongestionMonitor } from "./congestionMonitor";
export { ConnectionPool, createConnectionPool } from "./connectionPool";
export type { ConnectionPoolConfig, ConnectionPoolStats } from "./connectionPool";
export { createConcurrencyLimiter } from "./concurrencyLimiter";
export type { ConcurrencyLimiter } from "./concurrencyLimiter";
export type {
  CongestionSample,
  CongestionMonitorOptions,
  CongestionLevel,
  CongestionSnapshot,
} from "./congestionMonitor";

export {
  EndpointPool,
  configureEndpointFailover,
  getEndpointPool,
  createFailoverFetch,
  validateEndpointList,
} from "./endpointFailover";
export type {
  EndpointHealth,
  EndpointFailoverOptions,
  EndpointHealthCheckResult,
} from "./endpointFailover";

export * from './customEndpoints.js';

// ─── Custom Endpoint Registry and Load Balancing (#672) ───────────────────────
export {
  EndpointRegistry,
  createEndpointRegistry,
} from "./endpointRegistry";
export type {
  EndpointType,
  Endpoint,
  EndpointHealthResult,
  EndpointRegistryConfig,
} from "./endpointRegistry";

// ─── Horizon SSE Real-time Streaming (#929) ───────────────────────────────────
export {
  streamAccountUpdates,
  streamPayments,
} from "./streaming";
export type {
  HorizonAccountUpdateEvent,
  HorizonPaymentStreamEvent,
  HorizonSSEStreamOptions,
  HorizonSSESubscription,
  EventSourceLike,
  EventSourceFactory,
} from "./streaming";

// ─── Connection Pooling & Adaptive Rate Limiter (#930) ────────────────────────
export {
  HorizonRateLimiter,
  createHorizonRateLimiter,
} from "./rateLimiter";
export type {
  HorizonRateLimiterConfig,
  EndpointRateLimitMetrics,
  RateLimiterQueueStats,
  RateLimitResponseMeta,
} from "./rateLimiter";

// ─── Request deduplication (#971) ─────────────────────────────────────────────
export {
  RequestDeduplicator,
  createDeduplicator,
  buildRequestKey,
} from "./deduplication";
export type { DeduplicationStats } from "./deduplication";
