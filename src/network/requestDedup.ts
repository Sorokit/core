/**
 * Opt-in coalescing of concurrent identical reads within one client instance
 * (#1075).
 *
 * While a request is in flight, every identical call (same module method,
 * endpoint and parameters — e.g. account, contract, path) receives the same
 * promise, so one network call serves all callers with the same response or
 * error. Entries are removed as soon as the request settles, so this is never
 * a cache: the next call after settlement always hits the network.
 */

/** Client modules whose reads can be deduplicated. */
export type DedupModule = "account" | "transaction" | "soroban";

/**
 * Deduplication settings.
 *
 * `enabled` is the default for every module; `modules` overrides it per
 * module. Omitted modules follow `enabled`, which itself defaults to `false`.
 *
 * ```ts
 * // Everything except Soroban reads:
 * createSorokitClient({ dedupe: { enabled: true, modules: { soroban: false } } });
 * // Only account reads:
 * createSorokitClient({ dedupe: { modules: { account: true } } });
 * ```
 */
export interface DedupConfig {
  enabled?: boolean;
  modules?: Partial<Record<DedupModule, boolean>>;
}

/** Counters describing how a client deduplicator has been used. */
export interface RequestDedupStats {
  /** Requests currently in flight. */
  inFlight: number;
  /** Underlying requests actually executed while deduplication was enabled. */
  executed: number;
  /** Calls that joined an already in-flight request instead of executing. */
  deduplicated: number;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, stableValue(record[key])]));
  }
  return value;
}

/**
 * The module a key belongs to, taken from its first part
 * (`"account.get"` → `"account"`). Returns undefined for unknown shapes.
 */
export function moduleOfKey(keyParts: unknown[]): string | undefined {
  const head = keyParts[0];
  if (typeof head !== "string") return undefined;
  const dot = head.indexOf(".");
  return dot === -1 ? head : head.slice(0, dot);
}

/** Whether deduplication applies to `module` under `config`. */
export function isDedupEnabledFor(config: DedupConfig | undefined, module: string | undefined): boolean {
  const override = module !== undefined ? config?.modules?.[module as DedupModule] : undefined;
  if (typeof override === "boolean") return override;
  return config?.enabled === true;
}

export function createRequestDeduplicator(config?: DedupConfig) {
  const inFlight = new Map<string, Promise<unknown>>();
  let executed = 0;
  let deduplicated = 0;

  function deduplicate<T>(
    keyParts: unknown[],
    fetcher: (signal?: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    if (!isDedupEnabledFor(config, moduleOfKey(keyParts))) return fetcher(callerSignal);
    const key = JSON.stringify(stableValue(keyParts));
    const existing = inFlight.get(key);
    if (existing) {
      deduplicated += 1;
      return existing as Promise<T>;
    }
    executed += 1;
    // A caller's timeout must not cancel a request shared by other callers.
    // Each client caller already enforces its own deadline with runWithTimeout.
    const pending: Promise<T> = Promise.resolve()
      .then(() => fetcher())
      .finally(() => {
        // Remove only our own entry, whether the request resolved or rejected.
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
    inFlight.set(key, pending);
    return pending;
  }

  /** Usage counters for this client's deduplicator. */
  function stats(): RequestDedupStats {
    return { inFlight: inFlight.size, executed, deduplicated };
  }

  return { deduplicate, stats };
}
