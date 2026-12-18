import { Memo, MemoType, xdr } from "@stellar/stellar-sdk";
import { SorokitResult, ok, err } from "../result";

/**
 * Supported memo types for detection and routing.
 */
export type DetectedMemoType = "text" | "hash" | "id" | "return" | "none";

/**
 * Metadata extracted from a memo for routing purposes.
 */
export interface MemoRoutingMetadata {
  /** Detected memo type. */
  type: DetectedMemoType;
  /** Raw memo value as a string (text/id/return) or hex (hash). */
  value: string;
  /** Decoded hash bytes when the memo is a hash memo. */
  hashBytes?: Buffer;
  /** Numeric ID when the memo is an ID memo. */
  id?: string;
  /** Whether the memo content passed validation. */
  valid: boolean;
  /** Validation error message when invalid. */
  error?: string;
}

/**
 * A custom routing rule that matches memo metadata and returns a route.
 */
export interface MemoRoutingRule {
  /** Human-readable rule name. */
  name: string;
  /** Optional memo type filter. */
  type?: DetectedMemoType;
  /** Optional predicate to match extracted metadata. */
  match?: (metadata: MemoRoutingMetadata) => boolean;
  /** Route identifier returned when the rule matches. */
  route: string;
}

/**
 * Result of applying routing rules to a memo.
 */
export interface MemoRoutingResult {
  /** Extracted memo metadata. */
  metadata: MemoRoutingMetadata;
  /** Matched route, if any. */
  route?: string;
  /** Name of the matched rule, if any. */
  ruleName?: string;
}

const HEX_REGEX = /^[0-9a-fA-F]*$/;

/**
 * Detect the memo type from an XDR memo object.
 */
export function detectMemoTypeFromXdr(memoXdr: xdr.Memo): SorokitResult<DetectedMemoType> {
  if (!memoXdr) {
    return err(new Error("Memo XDR is required"));
  }

  try {
    switch (memoXdr.switch()) {
      case xdr.MemoType.memoText():
        return ok("text");
      case xdr.MemoType.memoHash():
        return ok("hash");
      case xdr.MemoType.memoId():
        return ok("id");
      case xdr.MemoType.memoReturn():
        return ok("return");
      case xdr.MemoType.memoNone():
        return ok("none");
      default:
        return err(new Error(`Unsupported memo type: ${String(memoXdr.switch())}`));
    }
  } catch (e) {
    return err(e instanceof Error ? e : new Error("Failed to detect memo type from XDR"));
  }
}

/**
 * Detect the memo type from a Stellar SDK Memo object.
 */
export function detectMemoType(memo: Memo): SorokitResult<DetectedMemoType> {
  if (!memo) {
    return err(new Error("Memo is required"));
  }

  try {
    switch (memo.type) {
      case MemoType.TEXT:
        return ok("text");
      case MemoType.HASH:
        return ok("hash");
      case MemoType.ID:
        return ok("id");
      case MemoType.RETURN:
        return ok("return");
      case MemoType.NONE:
        return ok("none");
      default:
        return err(new Error(`Unsupported memo type: ${String(memo.type)}`));
    }
  } catch (e) {
    return err(e instanceof Error ? e : new Error("Failed to detect memo type"));
  }
}

/**
 * Validate a text memo. Text memos must be UTF-8 and at most 28 bytes.
 */
export function validateTextMemo(value: string): SorokitResult<string> {
  if (typeof value !== "string") {
    return err(new Error("Text memo value must be a string"));
  }
  const byteLength = Buffer.byteLength(value, "utf8");
  if (byteLength > 28) {
    return err(new Error(`Text memo exceeds 28 bytes (got ${byteLength})`));
  }
  return ok(value);
}

/**
 * Validate an ID memo. ID memos must be unsigned 64-bit integers.
 */
export function validateIdMemo(value: string): SorokitResult<string> {
  if (typeof value !== "string" || value.length === 0) {
    return err(new Error("ID memo value must be a non-empty string"));
  }
  if (!/^\d+$/.test(value)) {
    return err(new Error(`ID memo must be an unsigned integer (got "${value}")`));
  }
  try {
    const big = BigInt(value);
    if (big < 0n || big > 18446744073709551615n) {
      return err(new Error("ID memo is out of unsigned 64-bit range"));
    }
  } catch {
    return err(new Error(`ID memo is not a valid integer (got "${value}")`));
  }
  return ok(value);
}

/**
 * Validate a hash memo. Hash memos must be 32 bytes (64 hex chars).
 */
export function validateHashMemo(value: string): SorokitResult<Buffer> {
  if (typeof value !== "string") {
    return err(new Error("Hash memo value must be a hex string"));
  }
  if (value.length !== 64) {
    return err(new Error(`Hash memo must be 64 hex characters (got ${value.length})`));
  }
  if (!HEX_REGEX.test(value)) {
    return err(new Error("Hash memo contains non-hex characters"));
  }
  return ok(Buffer.from(value, "hex"));
}

/**
 * Parse a text memo into its string value.
 */
export function parseTextMemo(memo: Memo): SorokitResult<string> {
  if (!memo || memo.type !== MemoType.TEXT) {
    return err(new Error("Memo is not a text memo"));
  }
  try {
    const value = memo.value as string;
    return validateTextMemo(value);
  } catch (e) {
    return err(e instanceof Error ? e : new Error("Failed to parse text memo"));
  }
}

/**
 * Decode a hash memo into its raw bytes.
 */
export function decodeHashMemo(memo: Memo): SorokitResult<Buffer> {
  if (!memo || memo.type !== MemoType.HASH) {
    return err(new Error("Memo is not a hash memo"));
  }
  try {
    const value = memo.value as Buffer;
    if (!Buffer.isBuffer(value)) {
      return err(new Error("Hash memo value is not a buffer"));
    }
    if (value.length !== 32) {
      return err(new Error(`Hash memo must be 32 bytes (got ${value.length})`));
    }
    return ok(value);
  } catch (e) {
    return err(e instanceof Error ? e : new Error("Failed to decode hash memo"));
  }
}

/**
 * Extract routing metadata from a memo, validating its content.
 */
export function extractMemoMetadata(memo: Memo): SorokitResult<MemoRoutingMetadata> {
  const typeResult = detectMemoType(memo);
  if (!typeResult.ok) {
    return typeResult;
  }
  const type = typeResult.value;

  if (type === "none") {
    return ok({ type, value: "", valid: true });
  }

  try {
    switch (type) {
      case "text": {
        const parsed = parseTextMemo(memo);
        if (!parsed.ok) {
          return ok({ type, value: String(memo.value ?? ""), valid: false, error: parsed.error.message });
        }
        return ok({ type, value: parsed.value, valid: true });
      }
      case "hash": {
        const decoded = decodeHashMemo(memo);
        if (!decoded.ok) {
          return ok({ type, value: "", valid: false, error: decoded.error.message });
        }
        return ok({
          type,
          value: decoded.value.toString("hex"),
          hashBytes: decoded.value,
          valid: true,
        });
      }
      case "id": {
        const value = String(memo.value ?? "");
        const validated = validateIdMemo(value);
        if (!validated.ok) {
          return ok({ type, value, valid: false, error: validated.error.message });
        }
        return ok({ type, value: validated.value, id: validated.value, valid: true });
      }
      case "return": {
        const value = String(memo.value ?? "");
        const validated = validateTextMemo(value);
        if (!validated.ok) {
          return ok({ type, value, valid: false, error: validated.error.message });
        }
        return ok({ type, value: validated.value, valid: true });
      }
      default:
        return err(new Error(`Unsupported memo type: ${String(type)}`));
    }
  } catch (e) {
    return err(e instanceof Error ? e : new Error("Failed to extract memo metadata"));
  }
}

/**
 * Apply custom routing rules to memo metadata and return the first matching route.
 */
export function applyMemoRoutingRules(
  metadata: MemoRoutingMetadata,
  rules: MemoRoutingRule[]
): SorokitResult<MemoRoutingResult> {
  if (!Array.isArray(rules)) {
    return err(new Error("Routing rules must be an array"));
  }

  for (const rule of rules) {
    if (!rule || typeof rule.route !== "string" || rule.route.length === 0) {
      return err(new Error("Each routing rule must define a non-empty route"));
    }
    if (rule.type && rule.type !== metadata.type) {
      continue;
    }
    let matched = true;
    if (rule.match) {
      try {
        matched = rule.match(metadata);
      } catch (e) {
        return err(e instanceof Error ? e : new Error(`Routing rule "${rule.name}" threw an error`));
      }
    }
    if (matched) {
      return ok({ metadata, route: rule.route, ruleName: rule.name });
    }
  }

  return ok({ metadata });
}

/**
 * Convenience helper: detect, validate, extract, and route a memo in one call.
 */
export function routeMemo(
  memo: Memo,
  rules: MemoRoutingRule[] = []
): SorokitResult<MemoRoutingResult> {
  const metadataResult = extractMemoMetadata(memo);
  if (!metadataResult.ok) {
    return metadataResult;
  }
  return applyMemoRoutingRules(metadataResult.value, rules);
}