/**
 * Lightweight feature-flag system for gradual rollouts and A/B testing.
 *
 * In-memory flag storage with optional per-user overrides and percentage
 * rollouts, plus a hook for pulling flag state from a remote source. Callers
 * own their own `FeatureFlagStore` instance (no module-level singleton), so
 * multiple sorokit client instances don't share flag state by accident.
 */

/** A single flag's configuration. */
export interface FeatureFlagConfig {
  /** Default on/off state when no per-user override or rollout applies. */
  enabled: boolean;
  /**
   * Percentage of users (0-100) who get this flag enabled when there's no
   * explicit per-user override, bucketed deterministically by user id.
   * Omit for a flat on/off flag.
   */
  rolloutPercentage?: number;
  /** Explicit per-user overrides, keyed by user id. Takes priority over rollout. */
  userOverrides?: Record<string, boolean>;
}

export type FeatureFlags = Record<string, FeatureFlagConfig>;

export interface EvaluateFlagOptions {
  /** User/account identifier used for deterministic rollout bucketing and overrides. */
  userId?: string;
}

/**
 * Hash a string into a stable, evenly distributed integer in [0, 100). Used
 * to deterministically bucket a user into a rollout percentage without
 * needing a remote call or random state (same user always lands in the same
 * bucket for a given flag name).
 */
function bucket(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash) % 100;
}

export interface RemoteFlagSource {
  /** Fetch the latest flag configuration from a remote source. */
  fetchFlags(): Promise<FeatureFlags>;
}

export class FeatureFlagStore {
  private flags: FeatureFlags;
  private readonly remoteSource: RemoteFlagSource | undefined;

  constructor(initialFlags: FeatureFlags = {}, remoteSource?: RemoteFlagSource) {
    this.flags = { ...initialFlags };
    this.remoteSource = remoteSource;
  }

  /** Register or replace a flag's configuration. */
  setFlag(name: string, config: FeatureFlagConfig): void {
    this.flags[name] = config;
  }

  /** Remove a flag entirely; `isEnabled` then returns `false` for it. */
  removeFlag(name: string): void {
    delete this.flags[name];
  }

  /** Current configuration for every known flag, as an independent deep copy. */
  getAllFlags(): FeatureFlags {
    const copy: FeatureFlags = {};
    for (const [name, config] of Object.entries(this.flags)) {
      const cloned: FeatureFlagConfig = { enabled: config.enabled };
      if (config.rolloutPercentage !== undefined) cloned.rolloutPercentage = config.rolloutPercentage;
      if (config.userOverrides !== undefined) cloned.userOverrides = { ...config.userOverrides };
      copy[name] = cloned;
    }
    return copy;
  }

  /**
   * Evaluate whether a flag is enabled. Unknown flags are always disabled
   * (fail closed) rather than throwing, so a missing/retired flag name never
   * breaks a caller.
   */
  isEnabled(name: string, options?: EvaluateFlagOptions): boolean {
    const flag = this.flags[name];
    if (!flag) return false;

    const userId = options?.userId;
    if (userId && flag.userOverrides && userId in flag.userOverrides) {
      return flag.userOverrides[userId] as boolean;
    }

    if (typeof flag.rolloutPercentage === "number") {
      if (!userId) return flag.enabled;
      return bucket(`${name}:${userId}`) < flag.rolloutPercentage;
    }

    return flag.enabled;
  }

  /**
   * Pull the latest flag configuration from the configured remote source and
   * replace the in-memory flags with it. No-op (resolves immediately) if no
   * remote source was configured.
   */
  async refreshFromRemote(): Promise<void> {
    if (!this.remoteSource) return;
    this.flags = await this.remoteSource.fetchFlags();
  }
}

/** Convenience factory, mirroring the other `create*` entry points in this SDK. */
export function createFeatureFlagStore(
  initialFlags?: FeatureFlags,
  remoteSource?: RemoteFlagSource
): FeatureFlagStore {
  return new FeatureFlagStore(initialFlags, remoteSource);
}
