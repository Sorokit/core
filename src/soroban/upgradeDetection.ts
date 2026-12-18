import { createHash } from "node:crypto";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import type { SorokitCache } from "../shared/cache";
import { toMessage } from "../shared";
import { fetchContractWasm, invalidateContractCache } from "./contractMetadata";
import { parseVersionFromMeta } from "./contractVersion";

const HASH_CACHE_PREFIX = "sorokit:contract-code-hash:";
const VERSION_CACHE_PREFIX = "sorokit:contract-upgrade-version:";
const DEFAULT_UPGRADE_POLL_INTERVAL_MS = 30_000;
const MAX_TIMELINE_ENTRIES = 200;

export interface UpgradeEvent {
  contractId: string;
  previousCodeHash: string | null;
  currentCodeHash: string;
  upgraded: boolean;
  detectedAt: string;
  /** Version string extracted from the previous WASM metadata, when available. */
  previousVersion?: string | null;
  /** Version string extracted from the current WASM metadata, when available. */
  currentVersion?: string | null;
}

export interface UpgradeTimelineEntry {
  contractId: string;
  codeHash: string;
  previousCodeHash: string | null;
  version: string | null;
  previousVersion: string | null;
  detectedAt: string;
  isUpgrade: boolean;
}

export type UpgradeEventCallback = (event: UpgradeEvent) => void;

export interface ContractUpgradeDetectionOptions {
  cache?: SorokitCache;
  onUpgrade?: UpgradeEventCallback;
  /** Optional custom WASM fetcher (defaults to `fetchContractWasm`). */
  fetchWasm?: (
    rpcUrl: string,
    contractId: string,
  ) => Promise<SorokitResult<Uint8Array>>;
  /** Optional custom version extractor (defaults to `parseVersionFromMeta`). */
  extractVersion?: (wasm: Uint8Array) => string | null;
}

export interface ContractUpgradeMonitorOptions
  extends ContractUpgradeDetectionOptions {
  /** Polling interval in milliseconds (default: 30000). */
  pollIntervalMs?: number;
  /** Optional AbortSignal to stop polling automatically. */
  signal?: AbortSignal;
  /** Optional callback invoked when a polling check fails. */
  onError?: (error: SorokitResult<UpgradeEvent>) => void;
  /** Whether to start polling immediately upon creation (default: false). */
  autoStart?: boolean;
}

const upgradeTimelines = new Map<string, UpgradeTimelineEntry[]>();
const observedHashes = new Map<string, string>();
const observedVersions = new Map<string, string | null>();

function hashWasm(wasm: Uint8Array): string {
  return createHash("sha256").update(wasm).digest("hex");
}

function hashKey(contractId: string): string {
  return `${HASH_CACHE_PREFIX}${contractId}`;
}

function versionKey(contractId: string): string {
  return `${VERSION_CACHE_PREFIX}${contractId}`;
}

function safeExtractVersion(
  wasm: Uint8Array,
  extractor?: (bytes: Uint8Array) => string | null,
): string | null {
  try {
    return extractor ? extractor(wasm) : parseVersionFromMeta(wasm);
  } catch {
    return null;
  }
}

function recordTimelineEntry(entry: UpgradeTimelineEntry): void {
  const existing = upgradeTimelines.get(entry.contractId) ?? [];
  const last = existing[existing.length - 1];
  // Only append when this is the first observation or an actual code hash change.
  if (last && last.codeHash === entry.codeHash) {
    return;
  }
  const next = [...existing, entry];
  if (next.length > MAX_TIMELINE_ENTRIES) {
    next.splice(0, next.length - MAX_TIMELINE_ENTRIES);
  }
  upgradeTimelines.set(entry.contractId, next);
}

/**
 * Return the recorded upgrade timeline for a contract (oldest first).
 */
export function getContractUpgradeHistory(
  contractId: string,
): UpgradeTimelineEntry[] {
  return (upgradeTimelines.get(contractId) ?? []).map((entry) => ({ ...entry }));
}

/**
 * Clear recorded upgrade history and in-memory hash/version tracking.
 */
export function clearContractUpgradeHistory(contractId?: string): void {
  if (contractId !== undefined) {
    upgradeTimelines.delete(contractId);
    observedHashes.delete(contractId);
    observedVersions.delete(contractId);
    return;
  }
  upgradeTimelines.clear();
  observedHashes.clear();
  observedVersions.clear();
}

function invalidateContractCaches(contractId: string, cache?: SorokitCache): void {
  invalidateContractCache(contractId, cache);
  cache?.invalidate(`sorokit:contract-schema:${contractId}`);
  cache?.invalidateByPrefix?.(`sorokit:contract-read:${contractId}:`);
  cache?.invalidateByPrefix?.(`sorokit:contract-state:${contractId}`);
  cache?.invalidateByPrefix?.(`sorokit:contract-metadata:${contractId}`);
}

/** Fetch the deployed Wasm hash, extract version metadata, track timeline, and invalidate caches on change. */
export async function detectContractUpgrade(
  rpcUrl: string,
  contractId: string,
  options: ContractUpgradeDetectionOptions = {},
): Promise<SorokitResult<UpgradeEvent>> {
  try {
    const fetcher = options.fetchWasm ?? fetchContractWasm;
    const wasm = await fetcher(rpcUrl, contractId);
    if (wasm.status === "error") return wasm;

    const currentCodeHash = hashWasm(wasm.data);
    const currentVersion = safeExtractVersion(wasm.data, options.extractVersion);

    const previousCacheValue = options.cache?.get(hashKey(contractId));
    const previousCodeHash =
      typeof previousCacheValue === "string"
        ? previousCacheValue
        : options.cache
          ? null
          : (observedHashes.get(contractId) ?? null);

    const previousVersionCacheValue = options.cache?.get(versionKey(contractId));
    const previousVersion =
      typeof previousVersionCacheValue === "string" ||
      previousVersionCacheValue === null
        ? previousVersionCacheValue
        : options.cache
          ? null
          : (observedVersions.get(contractId) ?? null);

    const upgraded =
      previousCodeHash !== null && previousCodeHash !== currentCodeHash;
    const detectedAt = new Date().toISOString();

    const event: UpgradeEvent = {
      contractId,
      previousCodeHash,
      currentCodeHash,
      upgraded,
      detectedAt,
      previousVersion,
      currentVersion,
    };

    recordTimelineEntry({
      contractId,
      codeHash: currentCodeHash,
      previousCodeHash,
      version: currentVersion,
      previousVersion,
      detectedAt,
      isUpgrade: upgraded,
    });

    if (upgraded) {
      invalidateContractCaches(contractId, options.cache);
      options.onUpgrade?.(event);
    }

    if (options.cache) {
      options.cache.set(hashKey(contractId), currentCodeHash);
      options.cache.set(versionKey(contractId), currentVersion);
    } else {
      observedHashes.set(contractId, currentCodeHash);
      observedVersions.set(contractId, currentVersion);
    }

    return ok(event);
  } catch (cause) {
    return err(
      SorokitErrorCode.CONTRACT_READ_FAILED,
      `Failed to detect contract upgrade: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Periodically polls a Soroban contract's deployed WASM hash to detect upgrades,
 * fire registered callbacks with version info, and maintain an upgrade timeline.
 */
export class ContractUpgradeMonitor {
  private readonly rpcUrl: string;
  private readonly contractId: string;
  private readonly pollIntervalMs: number;
  private readonly options: ContractUpgradeMonitorOptions;
  private readonly listeners = new Set<UpgradeEventCallback>();
  private readonly timeline: UpgradeTimelineEntry[] = [];
  private currentCodeHash: string | null = null;
  private currentVersion: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;

  constructor(
    rpcUrl: string,
    contractId: string,
    options: ContractUpgradeMonitorOptions = {},
  ) {
    this.rpcUrl = rpcUrl;
    this.contractId = contractId;
    this.options = options;
    this.pollIntervalMs =
      options.pollIntervalMs !== undefined && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : DEFAULT_UPGRADE_POLL_INTERVAL_MS;

    if (options.onUpgrade) {
      this.listeners.add(options.onUpgrade);
    }

    if (options.signal) {
      if (options.signal.aborted) {
        this.stop();
      } else {
        options.signal.addEventListener("abort", () => this.stop(), {
          once: true,
        });
      }
    }

    if (options.autoStart) {
      this.start();
    }
  }

  /**
   * Register a callback to be invoked whenever a contract upgrade is detected.
   * Returns an unsubscribe function.
   */
  onUpgrade(callback: UpgradeEventCallback): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  /**
   * Perform an immediate WASM hash check against the RPC endpoint.
   */
  async checkNow(): Promise<SorokitResult<UpgradeEvent>> {
    if (this.checking) {
      return err(
        SorokitErrorCode.CONTRACT_READ_FAILED,
        "Upgrade check already in progress",
      );
    }
    this.checking = true;
    try {
      const fetcher = this.options.fetchWasm ?? fetchContractWasm;
      const wasm = await fetcher(this.rpcUrl, this.contractId);
      if (wasm.status === "error") {
        this.options.onError?.(wasm);
        return wasm;
      }

      const nextHash = hashWasm(wasm.data);
      const nextVersion = safeExtractVersion(
        wasm.data,
        this.options.extractVersion,
      );
      const previousCodeHash = this.currentCodeHash;
      const previousVersion = this.currentVersion;
      const upgraded =
        previousCodeHash !== null && previousCodeHash !== nextHash;
      const detectedAt = new Date().toISOString();

      const event: UpgradeEvent = {
        contractId: this.contractId,
        previousCodeHash,
        currentCodeHash: nextHash,
        upgraded,
        detectedAt,
        previousVersion,
        currentVersion: nextVersion,
      };

      if (previousCodeHash === null || upgraded) {
        const entry: UpgradeTimelineEntry = {
          contractId: this.contractId,
          codeHash: nextHash,
          previousCodeHash,
          version: nextVersion,
          previousVersion,
          detectedAt,
          isUpgrade: upgraded,
        };
        this.timeline.push(entry);
        if (this.timeline.length > MAX_TIMELINE_ENTRIES) {
          this.timeline.shift();
        }
        recordTimelineEntry(entry);
      }

      this.currentCodeHash = nextHash;
      this.currentVersion = nextVersion;

      if (upgraded) {
        invalidateContractCaches(this.contractId, this.options.cache);
        for (const listener of this.listeners) {
          listener(event);
        }
      }

      this.options.cache?.set(hashKey(this.contractId), nextHash);
      this.options.cache?.set(versionKey(this.contractId), nextVersion);

      return ok(event);
    } catch (cause) {
      const failure = err<UpgradeEvent>(
        SorokitErrorCode.CONTRACT_READ_FAILED,
        `Failed to poll contract upgrade: ${toMessage(cause)}`,
        cause,
      );
      this.options.onError?.(failure);
      return failure;
    } finally {
      this.checking = false;
    }
  }

  /**
   * Start periodic polling for contract upgrades.
   */
  start(): void {
    if (this.timer !== null || this.options.signal?.aborted) return;
    this.timer = setInterval(() => {
      void this.checkNow();
    }, this.pollIntervalMs);
    if (typeof this.timer === "object" && "unref" in this.timer && typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  /**
   * Stop periodic polling.
   */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  getCurrentCodeHash(): string | null {
    return this.currentCodeHash;
  }

  getCurrentVersion(): string | null {
    return this.currentVersion;
  }

  /**
   * Return the chronological upgrade timeline observed by this monitor.
   */
  getTimeline(): UpgradeTimelineEntry[] {
    return this.timeline.map((entry) => ({ ...entry }));
  }
}

/**
 * Create a {@link ContractUpgradeMonitor} for automatic polling-based upgrade detection.
 */
export function monitorContractUpgrades(
  rpcUrl: string,
  contractId: string,
  options: ContractUpgradeMonitorOptions = {},
): ContractUpgradeMonitor {
  return new ContractUpgradeMonitor(rpcUrl, contractId, options);
}
