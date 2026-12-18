import { SorobanRpc, xdr, scValToNative } from "@stellar/stellar-sdk";

/**
 * Soroban Contract Event Filtering and Subscription
 *
 * Provides a unified API for subscribing to Soroban contract events with:
 * - Topic filters (XDR values)
 * - Event type filters
 * - Configurable replay window of past events
 * - Real-time delivery via polling
 * - Clean unsubscribe/cleanup
 */

export type EventTypeFilter = "contract" | "system" | "diagnostic" | "all";

export interface EventFilter {
  /** Contract ID(s) to filter events for. */
  contractIds?: string[];
  /** Topic filters as XDR-encoded ScVal strings (base64). Each inner array is an AND of topics; outer array is OR. */
  topics?: string[][];
  /** Event type filter. Defaults to "contract". */
  type?: EventTypeFilter;
}

export interface ContractEvent {
  /** Unique event identifier (paging token). */
  id: string;
  /** Event type. */
  type: string;
  /** Contract ID that emitted the event (if applicable). */
  contractId?: string;
  /** Topic values as XDR base64 strings. */
  topicXdr: string[];
  /** Topic values decoded to native JS values where possible. */
  topics: unknown[];
  /** Event data value as XDR base64 string. */
  valueXdr: string;
  /** Event data decoded to native JS value where possible. */
  value: unknown;
  /** Ledger sequence number in which the event was emitted. */
  ledger: number;
  /** Ledger close time (ISO string). */
  ledgerClosedAt: string;
  /** Transaction hash that produced the event (if applicable). */
  txHash?: string;
  /** Whether this event was delivered from replay (past events). */
  replayed: boolean;
}

export interface EventSubscriptionOptions {
  /** Soroban RPC server URL. */
  rpcUrl: string;
  /** Event filter. */
  filter: EventFilter;
  /** Callback invoked for each matching event (replayed and real-time). */
  onEvent: (event: ContractEvent) => void | Promise<void>;
  /** Optional error callback. */
  onError?: (error: Error) => void;
  /** Number of past events to replay on subscribe. Defaults to 0 (no replay). */
  replayWindow?: number;
  /** Polling interval in milliseconds for real-time delivery. Defaults to 5000. */
  pollIntervalMs?: number;
  /** Starting ledger for replay. If omitted, uses the latest ledger minus a lookback. */
  startLedger?: number;
  /** Maximum number of ledgers to look back when startLedger is not provided. Defaults to 100. */
  replayLedgerLookback?: number;
  /** Whether to automatically start polling after replay. Defaults to true. */
  autoStart?: boolean;
}

export interface EventSubscription {
  /** Stop the subscription and clean up resources. */
  unsubscribe: () => void;
  /** Whether the subscription is currently active. */
  isActive: () => boolean;
  /** Manually trigger a poll for new events. */
  poll: () => Promise<void>;
  /** Promise that resolves when the subscription is stopped. */
  stopped: Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_REPLAY_LEDGER_LOOKBACK = 100;
const MAX_EVENTS_PER_PAGE = 100;

/**
 * Decode an XDR base64 ScVal string to a native JS value.
 * Returns the raw string if decoding fails.
 */
export function decodeScVal(xdrBase64: string): unknown {
  try {
    const scVal = xdr.ScVal.fromXDR(xdrBase64, "base64");
    return scValToNative(scVal);
  } catch {
    return xdrBase64;
  }
}

/**
 * Encode a native JS value to an XDR base64 ScVal string.
 * Useful for constructing topic filters.
 */
export function encodeScVal(value: unknown): string {
  const scVal = xdr.ScVal.scvString(String(value));
  return scVal.toXDR("base64").toString("base64");
}

/**
 * Normalize an event type filter to the RPC API's expected value.
 */
function normalizeEventType(type: EventTypeFilter | undefined): string | undefined {
  if (!type || type === "all") {
    return undefined;
  }
  return type;
}

/**
 * Check whether a raw RPC event matches the provided filter.
 * Reuses topic and type matching logic.
 */
export function matchesFilter(
  event: {
    type?: string;
    contractId?: string;
    topic?: string[];
  },
  filter: EventFilter
): boolean {
  // Type filter
  const expectedType = normalizeEventType(filter.type);
  if (expectedType && event.type && event.type !== expectedType) {
    return false;
  }

  // Contract ID filter
  if (filter.contractIds && filter.contractIds.length > 0) {
    if (!event.contractId || !filter.contractIds.includes(event.contractId)) {
      return false;
    }
  }

  // Topic filter: outer array is OR, inner array is AND (positional)
  if (filter.topics && filter.topics.length > 0) {
    const eventTopics = event.topic ?? [];
    const matched = filter.topics.some((topicGroup) => {
      if (topicGroup.length > eventTopics.length) {
        return false;
      }
      return topicGroup.every((expected, idx) => {
        // Wildcard "*" matches any topic at this position
        if (expected === "*") {
          return true;
        }
        return eventTopics[idx] === expected;
      });
    });
    if (!matched) {
      return false;
    }
  }

  return true;
}

/**
 * Convert a raw RPC event into a ContractEvent.
 */
function toContractEvent(
  raw: {
    id?: string;
    type?: string;
    contractId?: string;
    topic?: string[];
    value?: string;
    ledger?: number;
    ledgerClosedAt?: string;
    txHash?: string;
  },
  replayed: boolean
): ContractEvent {
  const topicXdr = raw.topic ?? [];
  return {
    id: raw.id ?? "",
    type: raw.type ?? "contract",
    contractId: raw.contractId,
    topicXdr,
    topics: topicXdr.map(decodeScVal),
    valueXdr: raw.value ?? "",
    value: raw.value ? decodeScVal(raw.value) : undefined,
    ledger: raw.ledger ?? 0,
    ledgerClosedAt: raw.ledgerClosedAt ?? "",
    txHash: raw.txHash,
    replayed,
  };
}

/**
 * Fetch events from the RPC server for a given ledger range and filter.
 */
async function fetchEventsPage(
  server: SorobanRpc.Server,
  params: {
    startLedger?: number;
    cursor?: string;
    filter: EventFilter;
    limit?: number;
  }
): Promise<{ events: any[]; cursor?: string; latestLedger?: number }> {
  const filters: any[] = [];

  const type = normalizeEventType(params.filter.type);
  const contractIds = params.filter.contractIds;
  const topics = params.filter.topics;

  if (contractIds || topics || type) {
    const rpcFilter: any = {};
    if (contractIds && contractIds.length > 0) {
      rpcFilter.contractIds = contractIds;
    }
    if (topics && topics.length > 0) {
      rpcFilter.topics = topics;
    }
    if (type) {
      rpcFilter.type = type;
    }
    filters.push(rpcFilter);
  }

  const request: any = {
    filters,
    limit: params.limit ?? MAX_EVENTS_PER_PAGE,
  };

  if (params.cursor) {
    request.cursor = params.cursor;
  } else if (params.startLedger !== undefined) {
    request.startLedger = params.startLedger;
  }

  const response = await (server as any).getEvents(request);
  return {
    events: response?.events ?? [],
    cursor: response?.cursor,
    latestLedger: response?.latestLedger,
  };
}

/**
 * Create a contract event subscription.
 *
 * Fetches a configurable replay window of past events, then continues
 * real-time delivery via polling. Returns a handle with unsubscribe/cleanup.
 */
export function subscribeToContractEvents(
  options: EventSubscriptionOptions
): EventSubscription {
  const {
    rpcUrl,
    filter,
    onEvent,
    onError,
    replayWindow = 0,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    startLedger,
    replayLedgerLookback = DEFAULT_REPLAY_LEDGER_LOOKBACK,
    autoStart = true,
  } = options;

  const server = new SorobanRpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });

  let active = true;
  let cursor: string | undefined;
  let lastLedger: number | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pollInFlight = false;

  let resolveStopped: () => void;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  const seenIds = new Set<string>();

  const emit = async (rawEvent: any, replayed: boolean) => {
    if (!active) return;
    const event = toContractEvent(rawEvent, replayed);
    if (event.id && seenIds.has(event.id)) {
      return;
    }
    if (event.id) {
      seenIds.add(event.id);
    }
    try {
      await onEvent(event);
    } catch (err) {
      if (onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  const handleError = (err: unknown) => {
    if (onError) {
      onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  /**
   * Replay past events up to the configured window.
   */
  const replay = async () => {
    if (replayWindow <= 0) {
      return;
    }

    try {
      // Determine starting ledger
      let ledgerToStart = startLedger;
      if (ledgerToStart === undefined) {
        const latest = await (server as any).getLatestLedger();
        const latestSeq: number = latest?.sequence ?? 0;
        ledgerToStart = Math.max(1, latestSeq - replayLedgerLookback);
      }

      let collected = 0;
      let pageCursor: string | undefined;
      let pageStartLedger: number | undefined = ledgerToStart;

      while (active && collected < replayWindow) {
        const page = await fetchEventsPage(server, {
          startLedger: pageCursor ? undefined : pageStartLedger,
          cursor: pageCursor,
          filter,
          limit: Math.min(MAX_EVENTS_PER_PAGE, replayWindow - collected),
        });

        if (page.events.length === 0) {
          break;
        }

        for (const raw of page.events) {
          if (!active || collected >= replayWindow) break;
          if (matchesFilter(raw, filter)) {
            await emit(raw, true);
            collected += 1;
          }
        }

        if (page.cursor) {
          pageCursor = page.cursor;
        } else {
          break;
        }

        if (page.latestLedger !== undefined) {
          lastLedger = page.latestLedger;
        }

        // Avoid infinite loop if cursor doesn't advance
        if (page.events.length < MAX_EVENTS_PER_PAGE) {
          break;
        }
      }
    } catch (err) {
      handleError(err);
    }
  };

  /**
   * Poll for new events since the last cursor/ledger.
   */
  const poll = async () => {
    if (!active || pollInFlight) return;
    pollInFlight = true;
    try {
      const page = await fetchEventsPage(server, {
        startLedger: cursor ? undefined : lastLedger,
        cursor,
        filter,
      });

      for (const raw of page.events) {
        if (!active) break;
        if (matchesFilter(raw, filter)) {
          await emit(raw, false);
        }
      }

      if (page.cursor) {
        cursor = page.cursor;
      }
      if (page.latestLedger !== undefined) {
        lastLedger = page.latestLedger;
      }
    } catch (err) {
      handleError(err);
    } finally {
      pollInFlight = false;
    }
  };

  const startPolling = () => {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      void poll();
    }, pollIntervalMs);
  };

  const unsubscribe = () => {
    if (!active) return;
    active = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    resolveStopped();
  };

  const start = async () => {
    await replay();
    if (!active) return;
    // Initialize cursor/ledger for real-time polling
    if (cursor === undefined && lastLedger === undefined) {
      try {
        const latest = await (server as any).getLatestLedger();
        lastLedger = latest?.sequence ?? 1;
      } catch (err) {
        handleError(err);
      }
    }
    if (active) {
      startPolling();
    }
  };

  if (autoStart) {
    void start();
  }

  return {
    unsubscribe,
    isActive: () => active,
    poll,
    stopped,
  };
}

/**
 * Convenience helper: subscribe and return a promise that resolves with
 * the first matching event, then automatically unsubscribes.
 */
export function waitForContractEvent(
  options: EventSubscriptionOptions
): Promise<ContractEvent> {
  return new Promise((resolve, reject) => {
    let subscription: EventSubscription | undefined;
    let settled = false;

    const cleanup = () => {
      if (subscription) {
        subscription.unsubscribe();
      }
    };

    subscription = subscribeToContractEvents({
      ...options,
      onEvent: async (event) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(event);
      },
      onError: (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    });
  });
}