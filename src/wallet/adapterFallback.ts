import type { WalletAdapter, WalletAdapterOptions } from './types';

/**
 * Result of a single adapter connection attempt.
 */
export interface AdapterAttemptResult {
  /** Identifier of the adapter that was attempted. */
  adapterId: string;
  /** Whether the connection attempt succeeded. */
  success: boolean;
  /** Error thrown by the adapter, if the attempt failed. */
  error?: Error;
}

/**
 * Aggregated result of a fallback connection attempt.
 */
export interface FallbackConnectionResult {
  /** The adapter that successfully connected, if any. */
  adapter: WalletAdapter | null;
  /** Ordered list of attempts made, in the order they were tried. */
  attempts: AdapterAttemptResult[];
  /** Error from the last failed attempt, if all attempts failed. */
  error?: Error;
}

/**
 * Options for configuring fallback connection behavior.
 */
export interface FallbackOptions {
  /**
   * Optional user-supplied priority overrides. Adapter ids listed here are
   * tried before all other adapters, in the order provided.
   */
  priority?: string[];
  /**
   * When true (default), adapters whose wallets are detected as installed are
   * ordered ahead of those that are not installed.
   */
  autoOrderByAvailability?: boolean;
  /**
   * Optional callback invoked after each failed attempt.
   */
  onAttemptFailed?: (result: AdapterAttemptResult) => void;
  /**
   * Optional callback invoked when an adapter connects successfully.
   */
  onConnected?: (adapter: WalletAdapter) => void;
}

/**
 * Returns the identifier used to reference an adapter in priority lists.
 */
export function getAdapterId(adapter: WalletAdapter): string {
  return adapter.id ?? adapter.name;
}

/**
 * Detects whether an adapter's wallet is installed in the current environment.
 * Adapters may implement `isInstalled`; otherwise we fall back to `isAvailable`
 * or assume the wallet is not installed.
 */
export function isAdapterInstalled(adapter: WalletAdapter): boolean {
  try {
    if (typeof adapter.isInstalled === 'function') {
      return Boolean(adapter.isInstalled());
    }
    if (typeof adapter.isAvailable === 'function') {
      return Boolean(adapter.isAvailable());
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Orders adapters by priority:
 * 1. User-supplied priority overrides (in the order given).
 * 2. Installed wallets ahead of non-installed wallets (when auto-ordering).
 * 3. Original order as a stable tiebreaker.
 */
export function orderAdapters(
  adapters: WalletAdapter[],
  options: FallbackOptions = {},
): WalletAdapter[] {
  const { priority = [], autoOrderByAvailability = true } = options;

  const priorityIndex = new Map<string, number>();
  priority.forEach((id, index) => {
    if (!priorityIndex.has(id)) {
      priorityIndex.set(id, index);
    }
  });

  const indexed = adapters.map((adapter, index) => ({
    adapter,
    index,
    priority: priorityIndex.has(getAdapterId(adapter))
      ? (priorityIndex.get(getAdapterId(adapter)) as number)
      : Number.POSITIVE_INFINITY,
    installed: autoOrderByAvailability ? isAdapterInstalled(adapter) : false,
  }));

  indexed.sort((a, b) => {
    // User priority overrides always win.
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    // Then installed wallets ahead of non-installed.
    if (a.installed !== b.installed) {
      return a.installed ? -1 : 1;
    }
    // Stable tiebreaker: original order.
    return a.index - b.index;
  });

  return indexed.map((entry) => entry.adapter);
}

/**
 * Attempts to connect a single adapter, normalizing thrown errors.
 */
async function tryConnect(
  adapter: WalletAdapter,
  connectOptions?: WalletAdapterOptions,
): Promise<AdapterAttemptResult> {
  const adapterId = getAdapterId(adapter);
  try {
    await adapter.connect(connectOptions);
    return { adapterId, success: true };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    return { adapterId, success: false, error };
  }
}

/**
 * Connects to the first available adapter in priority order, falling back to
 * the next adapter on failure.
 *
 * @param adapters Priority-ordered candidate adapters.
 * @param options Fallback configuration (priority overrides, auto-ordering).
 * @param connectOptions Options forwarded to each adapter's `connect`.
 */
export async function connectWithFallback(
  adapters: WalletAdapter[],
  options: FallbackOptions = {},
  connectOptions?: WalletAdapterOptions,
): Promise<FallbackConnectionResult> {
  const ordered = orderAdapters(adapters, options);
  const attempts: AdapterAttemptResult[] = [];

  for (const adapter of ordered) {
    const result = await tryConnect(adapter, connectOptions);
    attempts.push(result);

    if (result.success) {
      options.onConnected?.(adapter);
      return { adapter, attempts };
    }

    options.onAttemptFailed?.(result);
  }

  const lastError = attempts.length > 0 ? attempts[attempts.length - 1].error : undefined;
  return {
    adapter: null,
    attempts,
    error: lastError ?? new Error('No wallet adapters available to connect'),
  };
}

/**
 * Convenience helper that returns the connected adapter or throws if all
 * adapters fail.
 */
export async function connectWithFallbackOrThrow(
  adapters: WalletAdapter[],
  options: FallbackOptions = {},
  connectOptions?: WalletAdapterOptions,
): Promise<WalletAdapter> {
  const result = await connectWithFallback(adapters, options, connectOptions);
  if (!result.adapter) {
    throw result.error ?? new Error('Failed to connect to any wallet adapter');
  }
  return result.adapter;
}

/**
 * Creates a reusable fallback connector bound to a set of adapters and options.
 */
export function createFallbackConnector(
  adapters: WalletAdapter[],
  options: FallbackOptions = {},
) {
  return {
    /** Returns the adapters in their resolved priority order. */
    getOrderedAdapters: () => orderAdapters(adapters, options),
    /** Connects using the fallback chain. */
    connect: (connectOptions?: WalletAdapterOptions) =>
      connectWithFallback(adapters, options, connectOptions),
    /** Connects using the fallback chain, throwing on total failure. */
    connectOrThrow: (connectOptions?: WalletAdapterOptions) =>
      connectWithFallbackOrThrow(adapters, options, connectOptions),
  };
}