/**
 * Peer dependency version compatibility checking (#1131).
 *
 * The SDK pins specific `@stellar/stellar-sdk` (and other peer) version
 * requirements in `package.json`. When a consumer's installed version drifts
 * from what's expected, failures can surface far from the actual cause. This
 * module detects the installed version and warns early, with an actionable
 * message, instead of letting a mismatch fail silently deep in SDK internals.
 */

export interface PeerDependencyRequirement {
  /** npm package name, e.g. "@stellar/stellar-sdk". */
  name: string;
  /** Minimum supported version (major.minor.patch), inclusive. */
  minVersion: string;
  /** Maximum supported version (major.minor.patch), inclusive. Omit for "any newer". */
  maxVersion?: string;
}

export interface PeerDependencyCheckResult {
  name: string;
  installedVersion: string | null;
  minVersion: string;
  maxVersion?: string | undefined;
  isCompatible: boolean;
  warning?: string;
}

/** Known peer dependencies and the version ranges this SDK version supports. */
export const PEER_DEPENDENCY_REQUIREMENTS: Record<string, PeerDependencyRequirement> = {
  "@stellar/stellar-sdk": {
    name: "@stellar/stellar-sdk",
    minVersion: "13.3.0",
    maxVersion: "13.999.999",
  },
  "@creit.tech/stellar-wallets-kit": {
    name: "@creit.tech/stellar-wallets-kit",
    minVersion: "1.0.0",
  },
  "@walletconnect/sign-client": { name: "@walletconnect/sign-client", minVersion: "2.0.0" },
};

/**
 * Compare two "major.minor.patch"-style version strings.
 * Returns 1 if v1 > v2, -1 if v1 < v2, 0 if equal. Missing/non-numeric segments count as 0.
 */
export function compareVersions(v1: string, v2: string): number {
  const clean = (v: string) => v.replace(/^[^0-9]*/, "").split(/[-+]/)[0] ?? "";
  const parts1 = clean(v1)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const parts2 = clean(v2)
    .split(".")
    .map((n) => parseInt(n, 10) || 0);

  const maxLen = Math.max(parts1.length, parts2.length);
  for (let i = 0; i < maxLen; i++) {
    const p1 = parts1[i] ?? 0;
    const p2 = parts2[i] ?? 0;
    if (p1 > p2) return 1;
    if (p1 < p2) return -1;
  }
  return 0;
}

/**
 * Attempt to detect the installed version of a peer dependency by resolving its
 * `package.json` via `require`. Returns `null` (not an error) when the package
 * isn't installed — most peer deps are optional, and the caller decides what
 * "not installed" means for them.
 */
export function detectInstalledVersion(packageName: string): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require(`${packageName}/package.json`);
    return typeof pkg?.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/**
 * Check a single peer dependency's installed version against its supported range.
 * An undetectable version (package not installed, or resolution fails in this
 * environment) is reported as compatible with a warning, matching the SDK's existing
 * "assume compatible, warn, don't block" convention (see `wallet/versionCheck.ts`).
 */
export function checkPeerDependencyVersion(
  requirement: PeerDependencyRequirement,
  installedVersion?: string | null,
): PeerDependencyCheckResult {
  const detected =
    installedVersion !== undefined ? installedVersion : detectInstalledVersion(requirement.name);

  if (!detected) {
    return {
      name: requirement.name,
      installedVersion: null,
      minVersion: requirement.minVersion,
      maxVersion: requirement.maxVersion,
      isCompatible: true,
      warning: `Could not detect installed version of ${requirement.name}. Assuming compatible.`,
    };
  }

  const belowMin = compareVersions(detected, requirement.minVersion) < 0;
  const aboveMax =
    requirement.maxVersion !== undefined && compareVersions(detected, requirement.maxVersion) > 0;
  const isCompatible = !belowMin && !aboveMax;

  let warning: string | undefined;
  if (belowMin) {
    warning = `${requirement.name}@${detected} is below the minimum supported version ${requirement.minVersion}. Please upgrade ${requirement.name} to ${requirement.minVersion} or later.`;
  } else if (aboveMax) {
    warning = `${requirement.name}@${detected} is newer than the maximum version this SDK version was tested against (${requirement.maxVersion}). Compatibility issues may occur; consider pinning a supported range.`;
  }

  return {
    name: requirement.name,
    installedVersion: detected,
    minVersion: requirement.minVersion,
    maxVersion: requirement.maxVersion,
    isCompatible,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Check all known peer dependencies (or an explicit subset) and return one
 * result per dependency. Intended to be run once on client creation.
 */
export function checkAllPeerDependencies(
  requirements: Record<string, PeerDependencyRequirement> = PEER_DEPENDENCY_REQUIREMENTS,
): PeerDependencyCheckResult[] {
  return Object.values(requirements).map((req) => checkPeerDependencyVersion(req));
}
