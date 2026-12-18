import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { WalletType } from "./types";
import type {
  WalletAdapter,
  WalletCapability,
  WalletCapabilityId,
  WalletCapabilities,
  WalletFeature,
} from "./types";

export const WALLET_CAPABILITY_IDS = {
  accountRead: "account.read",
  accountMulti: "account.multi",
  accountSwitch: "account.switch",
  transactionSign: "transaction.sign",
  transactionSignOffline: "transaction.sign_offline",
  transactionSignMultisig: "transaction.sign_multisig",
  transactionSignBatch: "transaction.sign_batch",
  transactionSignSoroban: "transaction.sign_soroban",
  hardwareSigning: "hardware.signing",
  qrSigning: "qr.signing",
} as const satisfies Record<string, WalletCapabilityId>;

/**
 * High-level capability shorthands accepted by capability probing and negotiation helpers.
 * Applications may query using either these shorthands (e.g. `"offline"`, `"multisig"`,
 * `"batch"`, `"hardware"`) or full {@link WalletCapabilityId} strings.
 */
export type NegotiatedCapability =
  | "offline"
  | "multisig"
  | "batch"
  | "hardware"
  | "soroban"
  | "qr"
  | "multiAccount"
  | "accountSwitch";

export type CapabilityQuery = NegotiatedCapability | WalletCapabilityId;

export interface CapabilityProbeResult {
  walletType: WalletType;
  capability: CapabilityQuery;
  capabilityId: WalletCapabilityId;
  supported: boolean;
  available: boolean;
  source: "adapter" | "fallback";
  description?: string;
}

export interface CapabilityNegotiationResult {
  walletType: WalletType;
  available: boolean;
  satisfied: boolean;
  matched: WalletCapabilityId[];
  missing: WalletCapabilityId[];
  capabilities: WalletCapabilities;
}

export interface CapabilityNegotiationOptions {
  /** Capabilities that MUST be supported by the selected adapter. */
  required: CapabilityQuery[];
  /** Optional capabilities that increase an adapter's ranking when supported. */
  preferred?: CapabilityQuery[];
  /** When true (default), only considers adapters whose `isAvailable()` returns true. */
  requireAvailable?: boolean;
  /** Optional preferred wallet type used as a tie-breaker. */
  preferredWallet?: WalletType;
}

export interface CapabilityNegotiationMatch {
  adapter: WalletAdapter;
  capabilities: WalletCapabilities;
  matchedRequired: WalletCapabilityId[];
  matchedPreferred: WalletCapabilityId[];
  score: number;
}

/**
 * Documented per-adapter capability profile for all built-in Sorokit adapters.
 */
export interface AdapterCapabilityProfile {
  walletType: WalletType;
  description: string;
  supported: Record<NegotiatedCapability, boolean>;
}

const STANDARD_CAPABILITIES = Object.values(WALLET_CAPABILITY_IDS) as WalletCapabilityId[];

const CAPABILITY_SHORTHAND_MAP: Record<NegotiatedCapability, WalletCapabilityId> = {
  offline: WALLET_CAPABILITY_IDS.transactionSignOffline,
  multisig: WALLET_CAPABILITY_IDS.transactionSignMultisig,
  batch: WALLET_CAPABILITY_IDS.transactionSignBatch,
  hardware: WALLET_CAPABILITY_IDS.hardwareSigning,
  soroban: WALLET_CAPABILITY_IDS.transactionSignSoroban,
  qr: WALLET_CAPABILITY_IDS.qrSigning,
  multiAccount: WALLET_CAPABILITY_IDS.accountMulti,
  accountSwitch: WALLET_CAPABILITY_IDS.accountSwitch,
};

const FEATURE_CAPABILITIES: Partial<Record<WalletFeature, WalletCapabilityId[]>> = {
  multisig: [WALLET_CAPABILITY_IDS.transactionSignMultisig],
  offline: [WALLET_CAPABILITY_IDS.transactionSignOffline],
  batch: [WALLET_CAPABILITY_IDS.transactionSignBatch],
  hardware: [WALLET_CAPABILITY_IDS.hardwareSigning],
  ledger: [WALLET_CAPABILITY_IDS.hardwareSigning],
  trezor: [WALLET_CAPABILITY_IDS.hardwareSigning],
  qr: [WALLET_CAPABILITY_IDS.qrSigning],
};

const WALLET_FEATURES: Record<WalletType, WalletFeature[]> = {
  [WalletType.FREIGHTER]: ["multisig", "offline"],
  [WalletType.XBULL]: ["multisig", "offline", "batch", "hardware"],
  [WalletType.LOBSTR]: ["multisig", "qr"],
  [WalletType.HANA]: [],
  [WalletType.RABET]: [],
  [WalletType.WALLETCONNECT]: ["multisig", "batch", "qr"],
  [WalletType.ALBEDO]: ["multisig", "offline"],
};

/**
 * Documented capability profiles for every built-in wallet adapter.
 * Queryable before connecting to any wallet.
 */
export const ADAPTER_CAPABILITY_PROFILES: Record<WalletType, AdapterCapabilityProfile> = {
  [WalletType.FREIGHTER]: {
    walletType: WalletType.FREIGHTER,
    description: "SDF browser extension supporting Soroban, multi-sig, and offline XDR signing.",
    supported: {
      offline: true,
      multisig: true,
      batch: false,
      hardware: false,
      soroban: true,
      qr: false,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.XBULL]: {
    walletType: WalletType.XBULL,
    description: "Browser extension and PWA supporting multi-sig, offline, batch, Soroban, and hardware signing.",
    supported: {
      offline: true,
      multisig: true,
      batch: true,
      hardware: true,
      soroban: true,
      qr: false,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.LOBSTR]: {
    walletType: WalletType.LOBSTR,
    description: "Mobile and browser extension wallet supporting multi-sig and QR signing.",
    supported: {
      offline: false,
      multisig: true,
      batch: false,
      hardware: false,
      soroban: false,
      qr: true,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.HANA]: {
    walletType: WalletType.HANA,
    description: "Browser extension wallet supporting standard and Soroban transaction signing.",
    supported: {
      offline: false,
      multisig: false,
      batch: false,
      hardware: false,
      soroban: true,
      qr: false,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.RABET]: {
    walletType: WalletType.RABET,
    description: "Browser extension wallet supporting standard Stellar transaction signing.",
    supported: {
      offline: false,
      multisig: false,
      batch: false,
      hardware: false,
      soroban: false,
      qr: false,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.WALLETCONNECT]: {
    walletType: WalletType.WALLETCONNECT,
    description: "WalletConnect v2 bridge supporting QR pairing, multi-sig, batch, and Soroban signing.",
    supported: {
      offline: false,
      multisig: true,
      batch: true,
      hardware: false,
      soroban: true,
      qr: true,
      multiAccount: false,
      accountSwitch: false,
    },
  },
  [WalletType.ALBEDO]: {
    walletType: WalletType.ALBEDO,
    description: "Web intent wallet supporting multi-sig and offline XDR signing without an extension.",
    supported: {
      offline: true,
      multisig: true,
      batch: false,
      hardware: false,
      soroban: false,
      qr: false,
      multiAccount: false,
      accountSwitch: false,
    },
  },
};

const CAPABILITY_DESCRIPTIONS: Record<string, string> = {
  [WALLET_CAPABILITY_IDS.accountRead]: "Read the currently selected public key.",
  [WALLET_CAPABILITY_IDS.accountMulti]: "List multiple accounts exposed by the wallet.",
  [WALLET_CAPABILITY_IDS.accountSwitch]: "Switch the active wallet account programmatically.",
  [WALLET_CAPABILITY_IDS.transactionSign]: "Sign Stellar transaction XDR.",
  [WALLET_CAPABILITY_IDS.transactionSignOffline]: "Sign Stellar transaction XDR without submitting to the network.",
  [WALLET_CAPABILITY_IDS.transactionSignMultisig]: "Participate in multi-signature transaction flows.",
  [WALLET_CAPABILITY_IDS.transactionSignBatch]: "Sign batches of multiple transactions in a single workflow.",
  [WALLET_CAPABILITY_IDS.transactionSignSoroban]: "Sign Soroban contract invocation transactions.",
  [WALLET_CAPABILITY_IDS.hardwareSigning]: "Use a hardware-backed signing flow.",
  [WALLET_CAPABILITY_IDS.qrSigning]: "Use QR-based signing or handoff flows.",
};

/** Resolve a shorthand (`"offline"`, `"multisig"`, `"batch"`, `"hardware"`, ...) to its canonical capability ID. */
export function resolveCapabilityId(capability: CapabilityQuery): WalletCapabilityId {
  if (capability in CAPABILITY_SHORTHAND_MAP) {
    return CAPABILITY_SHORTHAND_MAP[capability as NegotiatedCapability];
  }
  return capability as WalletCapabilityId;
}

function normalizeCapabilities(
  walletType: WalletType,
  capabilities: WalletCapability[],
): WalletCapabilities {
  const byId = new Map<string, WalletCapability>();

  for (const id of STANDARD_CAPABILITIES) {
    const cap: WalletCapability = {
      id,
      supported: false,
      source: "fallback",
    };
    const desc = CAPABILITY_DESCRIPTIONS[id];
    if (desc !== undefined) cap.description = desc;
    byId.set(id, cap);
  }

  for (const capability of capabilities) {
    const desc = capability.description ?? CAPABILITY_DESCRIPTIONS[capability.id];
    const cap: WalletCapability = {
      id: capability.id,
      supported: capability.supported,
      source: capability.source,
    };
    if (desc !== undefined) cap.description = desc;
    byId.set(capability.id, cap);
  }

  const normalized = Array.from(byId.values());
  return {
    walletType,
    capabilities: normalized,
    supports(capability: string): boolean {
      const targetId = resolveCapabilityId(capability as CapabilityQuery);
      return normalized.some((item) => item.id === targetId && item.supported);
    },
  };
}

/**
 * Build canonical adapter-declared capabilities for a built-in wallet type.
 * Used by built-in adapters in `getCapabilities()` before connection.
 */
export function buildAdapterCapabilities(
  walletType: WalletType,
  overrides?: Partial<Record<WalletCapabilityId, boolean>>,
): WalletCapabilities {
  const profile = ADAPTER_CAPABILITY_PROFILES[walletType];
  const entries: WalletCapability[] = [
    {
      id: WALLET_CAPABILITY_IDS.accountRead,
      supported: true,
      source: "adapter",
    },
    {
      id: WALLET_CAPABILITY_IDS.transactionSign,
      supported: true,
      source: "adapter",
    },
  ];

  for (const [shorthand, capabilityId] of Object.entries(CAPABILITY_SHORTHAND_MAP) as Array<
    [NegotiatedCapability, WalletCapabilityId]
  >) {
    entries.push({
      id: capabilityId,
      supported: profile?.supported[shorthand] ?? false,
      source: "adapter",
    });
  }

  if (overrides) {
    for (const [id, supported] of Object.entries(overrides)) {
      if (supported === undefined) continue;
      entries.push({
        id: id as WalletCapabilityId,
        supported,
        source: "adapter",
      });
    }
  }

  return normalizeCapabilities(walletType, entries);
}

function fallbackCapabilities(adapter: WalletAdapter): WalletCapability[] {
  const supported = new Set<WalletCapabilityId>([
    WALLET_CAPABILITY_IDS.accountRead,
    WALLET_CAPABILITY_IDS.transactionSign,
  ]);

  if (typeof adapter.getAccounts === "function") {
    supported.add(WALLET_CAPABILITY_IDS.accountMulti);
  }

  if (typeof adapter.setActiveAccount === "function") {
    supported.add(WALLET_CAPABILITY_IDS.accountSwitch);
  }

  for (const feature of WALLET_FEATURES[adapter.walletType] ?? []) {
    for (const capability of FEATURE_CAPABILITIES[feature] ?? []) {
      supported.add(capability);
    }
  }

  return Array.from(supported).map((id) => {
    const cap: WalletCapability = {
      id,
      supported: true,
      source: "fallback",
    };
    const desc = CAPABILITY_DESCRIPTIONS[id];
    if (desc !== undefined) cap.description = desc;
    return cap;
  });
}

/**
 * Discover capabilities from a wallet adapter without initiating a connection.
 */
export function getWalletCapabilities(adapter: WalletAdapter): WalletCapabilities {
  const declared = adapter.getCapabilities?.();
  if (declared) {
    return normalizeCapabilities(adapter.walletType, declared.capabilities);
  }

  return normalizeCapabilities(adapter.walletType, fallbackCapabilities(adapter));
}

/** Pre-connection alias for {@link getWalletCapabilities}. */
export function discoverAdapterCapabilities(adapter: WalletAdapter): WalletCapabilities {
  return getWalletCapabilities(adapter);
}

/**
 * Probe whether a specific capability (shorthand or canonical ID) is supported by an adapter
 * before connecting.
 */
export function probeWalletCapability(
  adapter: WalletAdapter,
  capability: CapabilityQuery,
): CapabilityProbeResult {
  const caps = getWalletCapabilities(adapter);
  const capabilityId = resolveCapabilityId(capability);
  const entry = caps.capabilities.find((item) => item.id === capabilityId);
  const result: CapabilityProbeResult = {
    walletType: adapter.walletType,
    capability,
    capabilityId,
    supported: entry?.supported ?? false,
    available: adapter.isAvailable(),
    source: entry?.source ?? "fallback",
  };
  if (entry?.description !== undefined) {
    result.description = entry.description;
  }
  return result;
}

/**
 * Probe a set of required capabilities against a single wallet adapter before connecting.
 */
export function probeWalletCapabilities(
  adapter: WalletAdapter,
  required: CapabilityQuery[],
): CapabilityNegotiationResult {
  const capabilities = getWalletCapabilities(adapter);
  const matched: WalletCapabilityId[] = [];
  const missing: WalletCapabilityId[] = [];

  for (const query of required) {
    const id = resolveCapabilityId(query);
    if (capabilities.supports(id)) {
      if (!matched.includes(id)) matched.push(id);
    } else if (!missing.includes(id)) {
      missing.push(id);
    }
  }

  return {
    walletType: adapter.walletType,
    available: adapter.isAvailable(),
    satisfied: missing.length === 0,
    matched,
    missing,
    capabilities,
  };
}

/**
 * Negotiate and select the best wallet adapter from a candidate list based on
 * required and preferred capabilities — without connecting to any wallet.
 */
export function negotiateWalletAdapter(
  adapters: WalletAdapter[],
  options: CapabilityNegotiationOptions,
): SorokitResult<CapabilityNegotiationMatch> {
  if (adapters.length === 0) {
    return err(
      SorokitErrorCode.WALLET_NOT_FOUND,
      "negotiateWalletAdapter: no wallet adapters were provided.",
    );
  }

  const requireAvailable = options.requireAvailable ?? true;
  const preferredQueries = options.preferred ?? [];

  let bestMatch: CapabilityNegotiationMatch | null = null;

  for (const adapter of adapters) {
    if (requireAvailable && !adapter.isAvailable()) continue;

    const probe = probeWalletCapabilities(adapter, options.required);
    if (!probe.satisfied) continue;

    const matchedPreferred: WalletCapabilityId[] = [];
    for (const pref of preferredQueries) {
      const id = resolveCapabilityId(pref);
      if (probe.capabilities.supports(id) && !matchedPreferred.includes(id)) {
        matchedPreferred.push(id);
      }
    }

    let score = matchedPreferred.length * 10;
    if (options.preferredWallet !== undefined && adapter.walletType === options.preferredWallet) {
      score += 5;
    }
    if (adapter.isAvailable()) {
      score += 1;
    }

    if (!bestMatch || score > bestMatch.score) {
      bestMatch = {
        adapter,
        capabilities: probe.capabilities,
        matchedRequired: probe.matched,
        matchedPreferred,
        score,
      };
    }
  }

  if (!bestMatch) {
    const requiredList = options.required.map(resolveCapabilityId).join(", ");
    return err(
      SorokitErrorCode.WALLET_NOT_FOUND,
      `No ${requireAvailable ? "available " : ""}wallet adapter satisfies required capabilities: [${requiredList}].`,
    );
  }

  return ok(bestMatch);
}

/**
 * Route an operation to the best wallet adapter satisfying the required capabilities.
 */
export async function routeByCapability<T>(
  adapters: WalletAdapter[],
  options: CapabilityNegotiationOptions,
  operation: (
    adapter: WalletAdapter,
    capabilities: WalletCapabilities,
  ) => Promise<SorokitResult<T>>,
): Promise<SorokitResult<T>> {
  const negotiated = negotiateWalletAdapter(adapters, options);
  if (negotiated.status === "error") return negotiated;

  return operation(negotiated.data.adapter, negotiated.data.capabilities);
}

/**
 * Return a summary matrix of documented capabilities for all built-in wallet adapters.
 */
export function getAdapterCapabilityMatrix(): Record<WalletType, Record<NegotiatedCapability, boolean>> {
  const matrix = {} as Record<WalletType, Record<NegotiatedCapability, boolean>>;
  for (const walletType of Object.values(WalletType)) {
    matrix[walletType] = { ...ADAPTER_CAPABILITY_PROFILES[walletType].supported };
  }
  return matrix;
}
