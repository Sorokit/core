/**
 * Upfront configuration validation with detailed error reporting and config
 * file parsing (JSON / TOML) (#1097).
 *
 * Collects every invalid field in a single pass, reporting the field path,
 * reason, and actionable fix suggestion (including typo suggestions for
 * network names and log levels).
 */

import { readFile } from "node:fs/promises";
import { parse as parseToml } from "smol-toml";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import type { NetworkType } from "../network/config";
import type { SorokitClientConfig } from "./createSorokitClient";

export const VALID_NETWORKS: readonly NetworkType[] = [
  "mainnet",
  "testnet",
  "futurenet",
];

export const VALID_LOG_LEVELS = [
  "off",
  "debug",
  "info",
  "warn",
  "error",
] as const;

export type ConfigFileFormat = "json" | "toml";

export interface ConfigValidationError {
  /** Dot-separated field path (e.g. `"network"`, `"horizonUrl"`, `"sorobanPoll.maxAttempts"`). */
  field: string;
  /** Human-readable explanation of why the field is invalid. */
  reason: string;
  /** Concrete fix suggestion for the user. */
  suggestion: string;
  /** The invalid value provided, when present. */
  value?: unknown;
}

export interface ConfigValidationReport {
  valid: boolean;
  errors: ConfigValidationError[];
  /** Formatted multi-line summary listing all detected problems. */
  summary: string;
}

const NETWORK_ALIASES: Record<string, NetworkType> = {
  main: "mainnet",
  pubnet: "mainnet",
  public: "mainnet",
  prod: "mainnet",
  production: "mainnet",
  live: "mainnet",
  test: "testnet",
  "testnet-public": "testnet",
  staging: "testnet",
  dev: "testnet",
  future: "futurenet",
  futurnet: "futurenet",
  preview: "futurenet",
};

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    Array<number>(n + 1).fill(0),
  );

  for (let i = 0; i <= m; i++) {
    dp[i]![0] = i;
  }
  for (let j = 0; j <= n; j++) {
    dp[0]![j] = j;
  }

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }

  return dp[m]![n]!;
}

/**
 * Suggest the closest valid Stellar network name for a typo or common alias.
 */
export function suggestNetworkFix(input: string): NetworkType | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;

  if (normalized in NETWORK_ALIASES) {
    return NETWORK_ALIASES[normalized];
  }

  let bestMatch: NetworkType | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of VALID_NETWORKS) {
    const distance = levenshteinDistance(normalized, candidate);
    if (distance < bestDistance && distance <= 3) {
      bestDistance = distance;
      bestMatch = candidate;
    }
  }

  return bestMatch;
}

function suggestClosestFromList(
  input: string,
  candidates: readonly string[],
): string | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;

  let bestMatch: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const distance = levenshteinDistance(normalized, candidate);
    if (distance < bestDistance && distance <= 2) {
      bestDistance = candidate.length;
      bestDistance = distance;
      bestMatch = candidate;
    }
  }

  return bestMatch;
}

function validateHttpUrl(
  field: string,
  value: unknown,
  exampleUrl: string,
): ConfigValidationError | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return {
      field,
      reason: `Invalid ${field}: expected a non-empty HTTP(S) URL string`,
      suggestion: `Provide a valid URL such as "${exampleUrl}".`,
      value,
    };
  }

  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        field,
        reason: `Invalid ${field}: unsupported protocol "${parsed.protocol}"`,
        suggestion: `Use "https://" or "http://", for example "${exampleUrl}".`,
        value,
      };
    }
    return null;
  } catch {
    const looksMissingProtocol =
      !trimmed.includes("://") && /^[a-z0-9.-]+\.[a-z]{2,}/i.test(trimmed);
    return {
      field,
      reason: `Invalid ${field}: "${trimmed}" is not a valid URL`,
      suggestion: looksMissingProtocol
        ? `Add a protocol prefix, e.g. "https://${trimmed}".`
        : `Provide a well-formed URL such as "${exampleUrl}".`,
      value,
    };
  }
}

/**
 * Format a list of configuration validation errors into a single human-readable message.
 */
export function formatConfigValidationErrors(
  errors: ConfigValidationError[],
): string {
  if (errors.length === 0) return "Configuration is valid.";

  const header = `Invalid SorokitClientConfig (${errors.length} ${errors.length === 1 ? "error" : "errors"}):`;
  const lines = errors.map(
    (e, index) =>
      `${index + 1}. [${e.field}] ${e.reason}. Fix: ${e.suggestion}`,
  );
  return `${header}\n${lines.join("\n")}`;
}

/**
 * Validate a {@link SorokitClientConfig} object upfront and return a structured
 * report detailing every invalid field along with fix suggestions.
 */
export function validateSorokitConfig(config: unknown): ConfigValidationReport {
  const errors: ConfigValidationError[] = [];

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    errors.push({
      field: "config",
      reason: "Configuration must be a non-null object",
      suggestion: 'Pass a configuration object, e.g. { network: "testnet" }.',
      value: config,
    });
    return {
      valid: false,
      errors,
      summary: formatConfigValidationErrors(errors),
    };
  }

  const cfg = config as Record<string, unknown>;

  // 1. network (required)
  if (cfg["network"] === undefined || cfg["network"] === null || cfg["network"] === "") {
    errors.push({
      field: "network",
      reason: `Missing required config: network. Must be one of: ${VALID_NETWORKS.join(", ")}`,
      suggestion: 'Set network to "testnet", "mainnet", or "futurenet".',
      value: cfg["network"],
    });
  } else if (
    typeof cfg["network"] !== "string" ||
    !(VALID_NETWORKS as readonly string[]).includes(cfg["network"])
  ) {
    const rawNetwork = String(cfg["network"]);
    const suggested =
      typeof cfg["network"] === "string"
        ? suggestNetworkFix(cfg["network"])
        : undefined;
    errors.push({
      field: "network",
      reason: `Invalid network type: "${rawNetwork}". Must be one of: ${VALID_NETWORKS.join(", ")}`,
      suggestion: suggested
        ? `Did you mean "${suggested}"? Use one of: ${VALID_NETWORKS.join(", ")}.`
        : `Set network to one of: ${VALID_NETWORKS.join(", ")}.`,
      value: cfg["network"],
    });
  }

  // 2. horizonUrl
  if (cfg["horizonUrl"] !== undefined) {
    const issue = validateHttpUrl(
      "horizonUrl",
      cfg["horizonUrl"],
      "https://horizon-testnet.stellar.org",
    );
    if (issue) errors.push(issue);
  }

  // 3. rpcUrl
  if (cfg["rpcUrl"] !== undefined) {
    const issue = validateHttpUrl(
      "rpcUrl",
      cfg["rpcUrl"],
      "https://soroban-testnet.stellar.org",
    );
    if (issue) errors.push(issue);
  }

  // 4. networkPassphrase
  if (cfg["networkPassphrase"] !== undefined) {
    if (
      typeof cfg["networkPassphrase"] !== "string" ||
      cfg["networkPassphrase"].trim().length === 0
    ) {
      errors.push({
        field: "networkPassphrase",
        reason: "Invalid networkPassphrase: must be a non-empty string",
        suggestion:
          'Provide a Stellar network passphrase (e.g. "Test SDF Network ; September 2015") or omit to use the network default.',
        value: cfg["networkPassphrase"],
      });
    }
  }

  // 5. horizonEndpoints / rpcEndpoints
  for (const [fieldName, example] of [
    ["horizonEndpoints", "https://horizon-testnet.stellar.org"],
    ["rpcEndpoints", "https://soroban-testnet.stellar.org"],
  ] as const) {
    const list = cfg[fieldName];
    if (list !== undefined) {
      if (!Array.isArray(list) || list.length === 0) {
        errors.push({
          field: fieldName,
          reason: `${fieldName} must be a non-empty array of endpoint URLs`,
          suggestion: `Provide at least one URL, e.g. ["${example}"], or omit ${fieldName}.`,
          value: list,
        });
      } else {
        const seen = new Set<string>();
        list.forEach((entry, idx) => {
          const urlIssue = validateHttpUrl(
            `${fieldName}[${idx}]`,
            entry,
            example,
          );
          if (urlIssue) {
            errors.push(urlIssue);
          } else if (typeof entry === "string") {
            const normalized = entry.trim();
            if (seen.has(normalized)) {
              errors.push({
                field: `${fieldName}[${idx}]`,
                reason: `Duplicate endpoint URL "${normalized}" in ${fieldName}`,
                suggestion: `Remove duplicate entries from ${fieldName}.`,
                value: entry,
              });
            }
            seen.add(normalized);
          }
        });
      }
    }
  }

  // 6. logLevel
  if (cfg["logLevel"] !== undefined) {
    if (
      typeof cfg["logLevel"] !== "string" ||
      !(VALID_LOG_LEVELS as readonly string[]).includes(cfg["logLevel"])
    ) {
      const suggested =
        typeof cfg["logLevel"] === "string"
          ? suggestClosestFromList(cfg["logLevel"], VALID_LOG_LEVELS)
          : undefined;
      errors.push({
        field: "logLevel",
        reason: `Invalid logLevel: "${String(cfg["logLevel"])}"`,
        suggestion: suggested
          ? `Did you mean "${suggested}"? Valid values: ${VALID_LOG_LEVELS.join(", ")}.`
          : `Use one of: ${VALID_LOG_LEVELS.join(", ")}.`,
        value: cfg["logLevel"],
      });
    }
  }

  // 7. maxTxPerSecond
  if (cfg["maxTxPerSecond"] !== undefined) {
    if (
      typeof cfg["maxTxPerSecond"] !== "number" ||
      !Number.isFinite(cfg["maxTxPerSecond"]) ||
      cfg["maxTxPerSecond"] <= 0
    ) {
      errors.push({
        field: "maxTxPerSecond",
        reason: "maxTxPerSecond must be a positive finite number",
        suggestion: "Set maxTxPerSecond to a positive number such as 5 or 10, or omit it.",
        value: cfg["maxTxPerSecond"],
      });
    }
  }

  // 8. timeoutMs
  if (cfg["timeoutMs"] !== undefined && cfg["timeoutMs"] !== null) {
    if (
      typeof cfg["timeoutMs"] !== "number" ||
      !Number.isFinite(cfg["timeoutMs"]) ||
      cfg["timeoutMs"] < 0
    ) {
      errors.push({
        field: "timeoutMs",
        reason: "timeoutMs must be a non-negative number or null",
        suggestion: "Set timeoutMs to a value in milliseconds (e.g. 30000) or null.",
        value: cfg["timeoutMs"],
      });
    }
  }

  // 9. defaultTimeoutMs
  if (cfg["defaultTimeoutMs"] !== undefined) {
    if (
      typeof cfg["defaultTimeoutMs"] !== "number" ||
      !Number.isFinite(cfg["defaultTimeoutMs"]) ||
      cfg["defaultTimeoutMs"] < 0
    ) {
      errors.push({
        field: "defaultTimeoutMs",
        reason: "defaultTimeoutMs must be a non-negative number",
        suggestion: "Set defaultTimeoutMs to a non-negative number in milliseconds (e.g. 30000).",
        value: cfg["defaultTimeoutMs"],
      });
    }
  }

  // 10. deviceTrustThreshold
  if (cfg["deviceTrustThreshold"] !== undefined) {
    if (
      typeof cfg["deviceTrustThreshold"] !== "number" ||
      !Number.isFinite(cfg["deviceTrustThreshold"]) ||
      cfg["deviceTrustThreshold"] < 0 ||
      cfg["deviceTrustThreshold"] > 100
    ) {
      errors.push({
        field: "deviceTrustThreshold",
        reason: "deviceTrustThreshold must be a number between 0 and 100",
        suggestion: "Set deviceTrustThreshold to a value between 0 and 100 (e.g. 70).",
        value: cfg["deviceTrustThreshold"],
      });
    }
  }

  // 11. trustedIssuers
  if (cfg["trustedIssuers"] !== undefined && cfg["trustedIssuers"] !== null) {
    if (!Array.isArray(cfg["trustedIssuers"])) {
      errors.push({
        field: "trustedIssuers",
        reason: "trustedIssuers must be an array of public keys",
        suggestion: 'Provide an array of Stellar public keys, e.g. ["G..."].',
        value: cfg["trustedIssuers"],
      });
    }
  }

  // 12. sorobanPoll
  if (cfg["sorobanPoll"] !== undefined) {
    if (
      !cfg["sorobanPoll"] ||
      typeof cfg["sorobanPoll"] !== "object" ||
      Array.isArray(cfg["sorobanPoll"])
    ) {
      errors.push({
        field: "sorobanPoll",
        reason: "sorobanPoll must be an object with optional maxAttempts and intervalMs",
        suggestion: "Set sorobanPoll to e.g. { maxAttempts: 20, intervalMs: 1500 }.",
        value: cfg["sorobanPoll"],
      });
    } else {
      const poll = cfg["sorobanPoll"] as Record<string, unknown>;
      if (
        poll["maxAttempts"] !== undefined &&
        (typeof poll["maxAttempts"] !== "number" ||
          !Number.isInteger(poll["maxAttempts"]) ||
          poll["maxAttempts"] <= 0)
      ) {
        errors.push({
          field: "sorobanPoll.maxAttempts",
          reason: "sorobanPoll.maxAttempts must be a positive integer",
          suggestion: "Set sorobanPoll.maxAttempts to a positive integer such as 20.",
          value: poll["maxAttempts"],
        });
      }
      if (
        poll["intervalMs"] !== undefined &&
        (typeof poll["intervalMs"] !== "number" ||
          !Number.isFinite(poll["intervalMs"]) ||
          poll["intervalMs"] < 0)
      ) {
        errors.push({
          field: "sorobanPoll.intervalMs",
          reason: "sorobanPoll.intervalMs must be a non-negative number",
          suggestion: "Set sorobanPoll.intervalMs to a non-negative number in milliseconds (e.g. 1500).",
          value: poll["intervalMs"],
        });
      }
    }
  }

  // 13. cache
  if (cfg["cache"] !== undefined && cfg["cache"] !== null) {
    const c = cfg["cache"] as Record<string, unknown>;
    if (
      typeof c !== "object" ||
      typeof c["get"] !== "function" ||
      typeof c["set"] !== "function" ||
      (typeof c["invalidate"] !== "function" && typeof c["delete"] !== "function")
    ) {
      errors.push({
        field: "cache",
        reason: "Cache interface must implement get, set, and invalidate/delete methods",
        suggestion: "Pass a valid SorokitCache implementation (e.g. createInMemoryCache()).",
        value: cfg["cache"],
      });
    }
  }

  // 14. logger
  if (cfg["logger"] !== undefined && cfg["logger"] !== null) {
    const l = cfg["logger"] as Record<string, unknown>;
    if (
      typeof l !== "object" ||
      typeof l["debug"] !== "function" ||
      typeof l["info"] !== "function" ||
      typeof l["warn"] !== "function" ||
      typeof l["error"] !== "function"
    ) {
      errors.push({
        field: "logger",
        reason: "Logger interface must implement debug, info, warn, and error methods",
        suggestion: "Provide a SorokitLogger with debug, info, warn, and error functions.",
        value: cfg["logger"],
      });
    }
  }

  // 15. errorHandler & errorCodeTransformer
  if (
    cfg["errorHandler"] !== undefined &&
    cfg["errorHandler"] !== null &&
    typeof cfg["errorHandler"] !== "function"
  ) {
    errors.push({
      field: "errorHandler",
      reason: "ErrorHandler must be a function",
      suggestion: "Pass a callback function `(error, context) => ...` or omit errorHandler.",
      value: cfg["errorHandler"],
    });
  }

  if (
    cfg["errorCodeTransformer"] !== undefined &&
    cfg["errorCodeTransformer"] !== null &&
    typeof cfg["errorCodeTransformer"] !== "function"
  ) {
    errors.push({
      field: "errorCodeTransformer",
      reason: "ErrorCodeTransformer must be a function",
      suggestion: "Pass a function mapping SorokitErrorCode to a custom code, or omit errorCodeTransformer.",
      value: cfg["errorCodeTransformer"],
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: formatConfigValidationErrors(errors),
  };
}

/**
 * Validate a config object and return a {@link SorokitResult}.
 */
export function validateConfigResult(
  config: unknown,
): SorokitResult<SorokitClientConfig> {
  const report = validateSorokitConfig(config);
  if (!report.valid) {
    return err(
      SorokitErrorCode.INVALID_CONFIG,
      report.summary,
      { errors: report.errors },
    );
  }
  return ok(config as SorokitClientConfig);
}

const SNAKE_TO_CAMEL_MAP: Record<string, string> = {
  horizon_url: "horizonUrl",
  rpc_url: "rpcUrl",
  network_passphrase: "networkPassphrase",
  horizon_endpoints: "horizonEndpoints",
  rpc_endpoints: "rpcEndpoints",
  log_level: "logLevel",
  log_prefix: "logPrefix",
  soroban_poll: "sorobanPoll",
  max_attempts: "maxAttempts",
  interval_ms: "intervalMs",
  trusted_issuers: "trustedIssuers",
  max_tx_per_second: "maxTxPerSecond",
  trace_id: "traceId",
  timeout_ms: "timeoutMs",
  default_timeout_ms: "defaultTimeoutMs",
  device_trust_threshold: "deviceTrustThreshold",
  stellar_sdk_version: "stellarSdkVersion",
};

function normalizeConfigKeys(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const mappedKey = SNAKE_TO_CAMEL_MAP[key] ?? key;
    normalized[mappedKey] =
      mappedKey === "sorobanPoll" && value && typeof value === "object" && !Array.isArray(value)
        ? normalizeConfigKeys(value)
        : value;
  }
  return normalized;
}

/**
 * Parse and validate a Sorokit client configuration string in JSON or TOML format.
 */
export function parseConfigString(
  content: string,
  format: ConfigFileFormat,
): SorokitResult<SorokitClientConfig> {
  if (typeof content !== "string" || content.trim().length === 0) {
    return err(
      SorokitErrorCode.INVALID_CONFIG,
      `Configuration content (${format.toUpperCase()}) is empty. Provide a valid ${format.toUpperCase()} configuration with at least a "network" field.`,
    );
  }

  let parsed: unknown;
  try {
    if (format === "json") {
      parsed = JSON.parse(content);
    } else if (format === "toml") {
      parsed = parseToml(content);
    } else {
      return err(
        SorokitErrorCode.INVALID_CONFIG,
        `Unsupported config format: "${String(format)}". Supported formats: json, toml.`,
      );
    }
  } catch (cause) {
    return err(
      SorokitErrorCode.INVALID_CONFIG,
      `Failed to parse ${format.toUpperCase()} configuration: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }

  const normalized = normalizeConfigKeys(parsed);
  return validateConfigResult(normalized);
}

/**
 * Read, parse, and validate a Sorokit client configuration file (`.json` or `.toml`).
 */
export async function parseConfigFile(
  filePath: string,
  format?: ConfigFileFormat,
): Promise<SorokitResult<SorokitClientConfig>> {
  const lower = filePath.toLowerCase();
  const resolvedFormat: ConfigFileFormat | undefined =
    format ??
    (lower.endsWith(".json")
      ? "json"
      : lower.endsWith(".toml")
        ? "toml"
        : undefined);

  if (!resolvedFormat) {
    return err(
      SorokitErrorCode.INVALID_CONFIG,
      `Cannot determine config file format from "${filePath}". Use a .json or .toml extension, or pass the format explicitly.`,
    );
  }

  try {
    const content = await readFile(filePath, "utf8");
    return parseConfigString(content, resolvedFormat);
  } catch (cause) {
    return err(
      SorokitErrorCode.INVALID_CONFIG,
      `Failed to read config file "${filePath}": ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    );
  }
}
