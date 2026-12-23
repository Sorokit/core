import {
  SorokitErrorCode,
  SorokitErrorCategory,
  type SorokitError,
  type SorokitResult,
  err,
} from "../shared/response";
import { recordSorobanError } from "./errorPatternAnalytics";

export interface SorobanRpcErrorPayload {
  error?: unknown;
  code?: unknown;
  message?: unknown;
  detail?: unknown;
  status?: unknown;
  response?: { status?: unknown; data?: unknown; headers?: { get(name: string): string | null } };
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}

function collectText(value: unknown, output: string[] = [], seen = new Set<unknown>()): string {
  if (value === null || value === undefined || seen.has(value)) return output.join(" ");
  if (typeof value === "string") { output.push(value); return output.join(" "); }
  if (typeof value !== "object") { output.push(String(value)); return output.join(" "); }
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of ["message", "error", "detail", "title", "reason", "result", "code"]) {
    if (key in record) collectText(record[key], output, seen);
  }
  return output.join(" ");
}

export function extractRpcErrorMessage(cause: unknown): string {
  return collectText(cause) || stringify(cause) || "Soroban RPC request failed";
}

export function classifySorobanRpcError(cause: unknown): SorokitErrorCode {
  const payload = cause as SorobanRpcErrorPayload | null;
  const status = typeof payload?.status === "number" ? payload.status :
    typeof payload?.response?.status === "number" ? payload.response.status : undefined;
  const text = extractRpcErrorMessage(cause).toLowerCase();
  if (status === 429 || /rate.?limit|too many requests|429/.test(text)) return SorokitErrorCode.RATE_LIMITED;
  if (/invalid auth|auth.*invalid|signature.*invalid|authorization/.test(text)) return SorokitErrorCode.INVALID_AUTH;
  if (/insufficient fee|fee.*insufficient|insufficient.*base fee|fee bid/.test(text)) return SorokitErrorCode.INSUFFICIENT_FEE;
  if (/resource exhausted|resource limit|budget exceeded|cpu.*limit|memory.*limit|limit exceeded/.test(text)) return SorokitErrorCode.RESOURCE_LIMIT_EXCEEDED;
  if (/xdr|invalid transaction|malformed.*transaction|decode/.test(text)) return SorokitErrorCode.XDR_INVALID;
  if (/simulation failed|simulate.*fail|simulated.*failure|hosterror|contract.*failed/.test(text)) return SorokitErrorCode.SOROBAN_SIMULATION_FAILED;
  return SorokitErrorCode.CONTRACT_INVOKE_FAILED;
}

export function mapSorobanRpcError(cause: unknown): SorokitError {
  const code = classifySorobanRpcError(cause);
  const message = extractRpcErrorMessage(cause);
  const recovery = code === SorokitErrorCode.RATE_LIMITED
    ? { retryable: true, action: "Wait for the server Retry-After interval, then retry with backoff." }
    : code === SorokitErrorCode.INSUFFICIENT_FEE
      ? { retryable: true, action: "Increase the transaction fee using a fresh network estimate, then retry." }
      : code === SorokitErrorCode.RESOURCE_LIMIT_EXCEEDED
        ? { retryable: false, action: "Reduce contract work or split the operation before retrying." }
        : { retryable: false, action: "Inspect the Soroban RPC details and correct the transaction or contract inputs." };
  const result = err(code, `Soroban RPC error: ${message}`, cause, undefined, { recovery });
  if (result.status === "error") {
    recordSorobanError(result.error);
    return result.error;
  }
  throw new Error("Unexpected successful Soroban RPC error mapping");
}

/** Convert an unknown RPC failure into the SDK result shape. */
export function mapSorobanRpcResult<T = never>(cause: unknown): SorokitResult<T> {
  const mapped = mapSorobanRpcError(cause);
  return { status: "error", data: null, error: mapped } as SorokitResult<T>;
}

/**
 * Backward-compatible alias for `mapSorobanRpcError`.
 * Renamed from `mapRpcError` to avoid a name collision with the JSON-RPC
 * numeric-code dispatcher `mapRpcError` exported from `src/shared/errorMapping`.
 * That function and this one use different classification strategies:
 * this one applies text-regex matching on aggregated error fields; the shared
 * one dispatches on the numeric `code` field of a JSON-RPC 2.0 error object.
 */
export const mapSorobanRpcErrorAlias = mapSorobanRpcError;

export { SorokitErrorCategory };
