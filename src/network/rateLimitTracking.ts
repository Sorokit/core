/**
 * Rate limit quota tracking and proactive backoff.
 *
 * Tracks rate limit quota from response headers (e.g. `RateLimit-Remaining`,
 * `RateLimit-Limit`, `RateLimit-Reset`) per endpoint and triggers a proactive
 * backoff delay when remaining quota falls below a configurable threshold.
 *
 * This module is intentionally independent of `rateLimiter.ts` and
 * `rateLimitTracker.ts` to avoid changing existing behavior.
 */

export interface RateLimitHeaders {
  /** Remaining requests in the current window, if provided. */
  remaining?: number;
  /** Total request limit for the current window, if provided. */
  limit?: number;
  /** Seconds until the window resets, if provided. */
  reset?: number;
}

export interface EndpointQuotaState {
  /** Remaining quota, if known. */
  remaining?: number;
  /** Total quota limit, if known. */
  limit?: number;
  /** Timestamp (ms since epoch) when the quota window resets, if known. */
  resetAt?: number;
  /** Number of requests recorded against this endpoint. */
  requestCount: number;
  /** Timestamp (ms since epoch) of the last recorded response. */
  lastUpdated: number;
}

export interface RateLimitTrackerOptions {
  /**
   * Fraction of the limit at which proactive backoff begins.
   * Defaults to 0.10 (10% remaining).
   */
  threshold?: number;
  /**
   * Base backoff delay in milliseconds applied when quota is below threshold.
   * Defaults to 1000ms.
   */
  baseBackoffMs?: number;
  /**
   * Maximum backoff delay in milliseconds.
   * Defaults to 30000ms.
   */
  maxBackoffMs?: number;
  /**
   * Injectable sleep function for testability.
   * Defaults to a promise-based setTimeout.
   */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Injectable clock for testability.
   * Defaults to Date.now.
   */
  now?: () => number;
}

const DEFAULT_THRESHOLD = 0.1;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse rate limit headers from a fetch Response (or Headers-like object).
 */
export function parseRateLimitHeaders(
  response: Pick<Response, 'headers'> | Headers | Record<string, string | undefined>
): RateLimitHeaders {
  const getHeader = (name: string): string | null => {
    if (!response) return null;
    if (typeof (response as Headers).get === 'function') {
      return (response as Headers).get(name);
    }
    if ('headers' in response && response.headers) {
      const headers = response.headers as Headers;
      if (typeof headers.get === 'function') {
        return headers.get(name);
      }
      const record = headers as unknown as Record<string, string | undefined>;
      const key = Object.keys(record).find(
        (k) => k.toLowerCase() === name.toLowerCase()
      );
      return key ? record[key] ?? null : null;
    }
    const record = response as Record<string, string | undefined>;
    const key = Object.keys(record).find(
      (k) => k.toLowerCase() === name.toLowerCase()
    );
    return key ? record[key] ?? null : null;
  };

  const parseNumber = (value: string | null): number | undefined => {
    if (value === null || value === undefined) return undefined;
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const remaining = parseNumber(getHeader('RateLimit-Remaining'));
  const limit = parseNumber(getHeader('RateLimit-Limit'));
  const reset = parseNumber(getHeader('RateLimit-Reset'));

  const result: RateLimitHeaders = {};
  if (remaining !== undefined) result.remaining = remaining;
  if (limit !== undefined) result.limit = limit;
  if (reset !== undefined) result.reset = reset;
  return result;
}

/**
 * Tracks rate limit quota per endpoint and computes proactive backoff delays.
 */
export class RateLimitTracker {
  private readonly states = new Map<string, EndpointQuotaState>();
  private readonly threshold: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: RateLimitTrackerOptions = {}) {
    this.threshold = options.threshold ?? DEFAULT_THRESHOLD;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Get the current quota state for an endpoint.
   */
  getState(endpoint: string): EndpointQuotaState | undefined {
    return this.states.get(endpoint);
  }

  /**
   * Record a request against an endpoint, decrementing known remaining quota.
   * Should be called before or when a request is issued.
   */
  recordRequest(endpoint: string): EndpointQuotaState {
    const existing = this.states.get(endpoint);
    const now = this.now();
    const state: EndpointQuotaState = existing
      ? { ...existing }
      : { requestCount: 0, lastUpdated: now };

    state.requestCount += 1;
    state.lastUpdated = now;
    if (state.remaining !== undefined) {
      state.remaining = Math.max(0, state.remaining - 1);
    }

    this.states.set(endpoint, state);
    return state;
  }

  /**
   * Record a response for an endpoint, updating quota from rate limit headers.
   */
  recordResponse(
    endpoint: string,
    response: Pick<Response, 'headers'> | Headers | Record<string, string | undefined>
  ): EndpointQuotaState {
    const headers = parseRateLimitHeaders(response);
    const existing = this.states.get(endpoint);
    const now = this.now();
    const state: EndpointQuotaState = existing
      ? { ...existing }
      : { requestCount: 0, lastUpdated: now };

    if (headers.remaining !== undefined) {
      state.remaining = Math.max(0, headers.remaining);
    }
    if (headers.limit !== undefined) {
      state.limit = Math.max(0, headers.limit);
    }
    if (headers.reset !== undefined) {
      state.resetAt = now + headers.reset * 1000;
    }
    state.lastUpdated = now;

    this.states.set(endpoint, state);
    return state;
  }

  /**
   * Determine whether a request to the endpoint should back off.
   */
  shouldBackOff(endpoint: string, threshold?: number): boolean {
    const state = this.states.get(endpoint);
    if (!state || state.remaining === undefined) return false;

    const effectiveThreshold = threshold ?? this.threshold;
    const limit = state.limit ?? state.remaining;
    if (limit <= 0) return state.remaining <= 0;

    const ratio = state.remaining / limit;
    return ratio < effectiveThreshold;
  }

  /**
   * Compute the backoff delay in milliseconds for an endpoint.
   * Returns 0 when no backoff is needed.
   */
  getBackoffDelay(endpoint: string, threshold?: number): number {
    if (!this.shouldBackOff(endpoint, threshold)) return 0;

    const state = this.states.get(endpoint);
    if (!state || state.remaining === undefined) return 0;

    const limit = state.limit ?? state.remaining;
    if (limit <= 0) {
      return Math.min(this.maxBackoffMs, this.baseBackoffMs);
    }

    const effectiveThreshold = threshold ?? this.threshold;
    const ratio = state.remaining / limit;

    // Scale delay: the closer to zero remaining, the longer the delay.
    const severity = effectiveThreshold > 0
      ? Math.min(1, Math.max(0, 1 - ratio / effectiveThreshold))
      : 1;

    const delay = this.baseBackoffMs * (1 + severity);
    return Math.min(this.maxBackoffMs, Math.round(delay));
  }

  /**
   * Apply proactive backoff for an endpoint if quota is below threshold.
   * Returns the delay applied (0 if no backoff was needed).
   */
  async backoffIfNeeded(endpoint: string, threshold?: number): Promise<number> {
    const delay = this.getBackoffDelay(endpoint, threshold);
    if (delay > 0) {
      await this.sleep(delay);
    }
    return delay;
  }

  /**
   * Reset quota state for a specific endpoint.
   */
  reset(endpoint: string): void {
    this.states.delete(endpoint);
  }

  /**
   * Reset quota state for all endpoints.
   */
  resetAll(): void {
    this.states.clear();
  }
}

/**
 * Factory for creating a RateLimitTracker.
 */
export function createRateLimitTracker(
  options?: RateLimitTrackerOptions
): RateLimitTracker {
  return new RateLimitTracker(options);
}

export default RateLimitTracker;