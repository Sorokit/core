import { StrKey } from "@stellar/stellar-sdk";
import {
  SorokitResult,
  SorokitErrorCode,
  ok,
  err,
} from "../shared/response";
import { ResolvedNetworkConfig } from "../shared/types";

/**
 * Minimum XLM balance (in stroops) required for an account to be considered
 * funded and able to pay for contract deployment fees.
 */
export const MIN_DEPLOYER_BALANCE_STROOPS = BigInt(1_000_000); // 0.1 XLM

/**
 * Recognized Stellar network names.
 */
const RECOGNIZED_NETWORKS = new Set([
  "public",
  "mainnet",
  "testnet",
  "futurenet",
  "standalone",
  "local",
]);

/**
 * A single field-level validation error.
 */
export interface DeploymentValidationError {
  field: string;
  message: string;
}

/**
 * Structured result of pre-flight deployment validation.
 */
export interface DeploymentValidationResult {
  valid: boolean;
  errors: DeploymentValidationError[];
}

/**
 * Configuration required to deploy a contract.
 */
export interface DeploymentConfig {
  deployerAddress: string;
  network: string;
  rpcUrl: string;
  horizonUrl?: string;
  wasmHash?: string;
}

/**
 * Result of validating the deployer account against Horizon.
 */
export interface DeployerAccountValidationResult {
  exists: boolean;
  funded: boolean;
  balanceStroops?: bigint;
  errors: DeploymentValidationError[];
}

/**
 * Result of post-deployment verification.
 */
export interface DeploymentVerificationResult {
  verified: boolean;
  actualWasmHash?: string;
  expectedWasmHash: string;
  errors: DeploymentValidationError[];
}

/**
 * Determines whether a hostname refers to localhost / loopback.
 */
function isLocalhost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost")
  );
}

/**
 * Validates that a string is a well-formed http(s) URL. Plain http is only
 * permitted for localhost hosts.
 */
function validateUrl(
  value: string,
  field: string,
  errors: DeploymentValidationError[],
): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push({ field, message: `${field} is required and must be a non-empty URL.` });
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    errors.push({ field, message: `${field} must be a valid URL (received "${value}").` });
    return;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    errors.push({
      field,
      message: `${field} must use the http or https protocol (received "${parsed.protocol}").`,
    });
    return;
  }

  if (parsed.protocol === "http:" && !isLocalhost(parsed.hostname)) {
    errors.push({
      field,
      message: `${field} must use https for non-localhost hosts (received "${value}").`,
    });
  }
}

/**
 * Pre-flight validation of deployment configuration. Checks every required
 * field and returns all field-level errors rather than throwing on the first
 * failure. No RPC calls are made.
 */
export function validateDeploymentConfig(
  config: DeploymentConfig,
): DeploymentValidationResult {
  const errors: DeploymentValidationError[] = [];

  if (!config || typeof config !== "object") {
    errors.push({
      field: "config",
      message: "Deployment configuration is required.",
    });
    return { valid: false, errors };
  }

  // Deployer address
  if (
    typeof config.deployerAddress !== "string" ||
    config.deployerAddress.trim().length === 0
  ) {
    errors.push({
      field: "deployerAddress",
      message: "deployerAddress is required.",
    });
  } else if (!StrKey.isValidEd25519PublicKey(config.deployerAddress)) {
    errors.push({
      field: "deployerAddress",
      message: `deployerAddress is not a valid Stellar public key (received "${config.deployerAddress}").`,
    });
  }

  // Network
  if (typeof config.network !== "string" || config.network.trim().length === 0) {
    errors.push({
      field: "network",
      message: "network is required.",
    });
  } else if (!RECOGNIZED_NETWORKS.has(config.network.trim().toLowerCase())) {
    errors.push({
      field: "network",
      message: `network "${config.network}" is not recognized. Expected one of: ${Array.from(
        RECOGNIZED_NETWORKS,
      ).join(", ")}.`,
    });
  }

  // RPC endpoint
  validateUrl(config.rpcUrl, "rpcUrl", errors);

  // Optional Horizon endpoint, validated if provided
  if (config.horizonUrl !== undefined) {
    validateUrl(config.horizonUrl, "horizonUrl", errors);
  }

  // Optional WASM hash, validated if provided
  if (config.wasmHash !== undefined) {
    if (
      typeof config.wasmHash !== "string" ||
      !/^[0-9a-fA-F]{64}$/.test(config.wasmHash)
    ) {
      errors.push({
        field: "wasmHash",
        message: "wasmHash must be a 64-character hexadecimal string.",
      });
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Loads the deployer account from Horizon and reports whether it exists and
 * has a sufficient XLM balance to fund a deployment.
 */
export async function validateDeployerAccount(
  horizonUrl: string,
  deployerAddress: string,
  fetchFn: typeof fetch = fetch,
): Promise<SorokitResult<DeployerAccountValidationResult>> {
  const errors: DeploymentValidationError[] = [];

  if (!StrKey.isValidEd25519PublicKey(deployerAddress)) {
    errors.push({
      field: "deployerAddress",
      message: `deployerAddress is not a valid Stellar public key (received "${deployerAddress}").`,
    });
    return ok({
      exists: false,
      funded: false,
      errors,
    });
  }

  const base = horizonUrl.replace(/\/+$/, "");
  const url = `${base}/accounts/${deployerAddress}`;

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    errors.push({
      field: "horizonUrl",
      message: `Failed to reach Horizon at "${horizonUrl}": ${message}`,
    });
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to reach Horizon at "${horizonUrl}": ${message}`,
    );
  }

  if (response.status === 404) {
    errors.push({
      field: "deployerAddress",
      message: `Deployer account "${deployerAddress}" does not exist on the network.`,
    });
    return ok({
      exists: false,
      funded: false,
      errors,
    });
  }

  if (!response.ok) {
    const message = `Horizon returned HTTP ${response.status} while loading account "${deployerAddress}".`;
    errors.push({ field: "deployerAddress", message });
    return err(SorokitErrorCode.NETWORK_ERROR, message);
  }

  let body: any;
  try {
    body = await response.json();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    errors.push({
      field: "horizonUrl",
      message: `Failed to parse Horizon account response: ${message}`,
    });
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to parse Horizon account response: ${message}`,
    );
  }

  const balances: any[] = Array.isArray(body?.balances) ? body.balances : [];
  const native = balances.find((b) => b?.asset_type === "native");
  const balanceStroops = native
    ? BigInt(Math.round(Number(native.balance) * 1e7))
    : BigInt(0);

  if (balanceStroops < MIN_DEPLOYER_BALANCE_STROOPS) {
    errors.push({
      field: "deployerAddress",
      message: `Deployer account "${deployerAddress}" is not funded: balance ${balanceStroops.toString()} stroops is below the required minimum of ${MIN_DEPLOYER_BALANCE_STROOPS.toString()} stroops.`,
    });
    return ok({
      exists: true,
      funded: false,
      balanceStroops,
      errors,
    });
  }

  return ok({
    exists: true,
    funded: true,
    balanceStroops,
    errors,
  });
}

/**
 * Fetches the deployed contract's ledger entry and compares its WASM hash
 * against the expected hash.
 */
export async function verifyDeployment(
  rpcUrl: string,
  contractId: string,
  expectedWasmHash: string,
  fetchFn: typeof fetch = fetch,
): Promise<SorokitResult<DeploymentVerificationResult>> {
  const errors: DeploymentValidationError[] = [];

  if (!StrKey.isValidContract(contractId)) {
    errors.push({
      field: "contractId",
      message: `contractId is not a valid Stellar contract ID (received "${contractId}").`,
    });
    return ok({
      verified: false,
      expectedWasmHash,
      errors,
    });
  }

  if (!/^[0-9a-fA-F]{64}$/.test(expectedWasmHash)) {
    errors.push({
      field: "expectedWasmHash",
      message: "expectedWasmHash must be a 64-character hexadecimal string.",
    });
    return ok({
      verified: false,
      expectedWasmHash,
      errors,
    });
  }

  const payload = {
    jsonrpc: "2.0",
    id: 1,
    method: "getLedgerEntries",
    params: {
      keys: [
        {
          // Contract data key for the contract instance
          contractId,
          key: "instance",
          durability: "persistent",
        },
      ],
    },
  };

  let response: Response;
  try {
    response = await fetchFn(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    errors.push({
      field: "rpcUrl",
      message: `Failed to reach RPC endpoint at "${rpcUrl}": ${message}`,
    });
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to reach RPC endpoint at "${rpcUrl}": ${message}`,
    );
  }

  if (!response.ok) {
    const message = `RPC endpoint returned HTTP ${response.status} while verifying contract "${contractId}".`;
    errors.push({ field: "rpcUrl", message });
    return err(SorokitErrorCode.NETWORK_ERROR, message);
  }

  let body: any;
  try {
    body = await response.json();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    errors.push({
      field: "rpcUrl",
      message: `Failed to parse RPC response: ${message}`,
    });
    return err(
      SorokitErrorCode.NETWORK_ERROR,
      `Failed to parse RPC response: ${message}`,
    );
  }

  if (body?.error) {
    const message = `RPC error while verifying contract "${contractId}": ${
      body.error.message ?? JSON.stringify(body.error)
    }`;
    errors.push({ field: "contractId", message });
    return err(SorokitErrorCode.NETWORK_ERROR, message);
  }

  const entries: any[] = Array.isArray(body?.result?.entries)
    ? body.result.entries
    : [];

  if (entries.length === 0) {
    errors.push({
      field: "contractId",
      message: `Contract "${contractId}" was not found on the network.`,
    });
    return ok({
      verified: false,
      expectedWasmHash,
      errors,
    });
  }

  const entry = entries[0];
  const actualWasmHash: string | undefined =
    entry?.wasmHash ??
    entry?.val?.wasmHash ??
    entry?.val?.instance?.executable?.wasm_hash ??
    entry?.val?.instance?.executable?.wasmHash;

  if (!actualWasmHash) {
    errors.push({
      field: "contractId",
      message: `Unable to determine WASM hash for contract "${contractId}" from ledger entry.`,
    });
    return ok({
      verified: false,
      expectedWasmHash,
      errors,
    });
  }

  const normalizedActual = String(actualWasmHash).toLowerCase();
  const normalizedExpected = expectedWasmHash.toLowerCase();

  if (normalizedActual !== normalizedExpected) {
    errors.push({
      field: "wasmHash",
      message: `WASM hash mismatch for contract "${contractId}": expected "${normalizedExpected}" but found "${normalizedActual}".`,
    });
    return ok({
      verified: false,
      actualWasmHash: normalizedActual,
      expectedWasmHash: normalizedExpected,
      errors,
    });
  }

  return ok({
    verified: true,
    actualWasmHash: normalizedActual,
    expectedWasmHash: normalizedExpected,
    errors,
  });
}

/**
 * Convenience helper that validates a ResolvedNetworkConfig for deployment.
 */
export function validateResolvedNetworkConfig(
  config: ResolvedNetworkConfig,
  deployerAddress: string,
): DeploymentValidationResult {
  return validateDeploymentConfig({
    deployerAddress,
    network: config.network,
    rpcUrl: config.rpcUrl,
    horizonUrl: config.horizonUrl,
  });
}