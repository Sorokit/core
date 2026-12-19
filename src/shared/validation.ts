/**
 * Centralized input validation for sorokit-core.
 *
 * Every function in this module returns a SorokitResult<T> and never throws —
 * callers can safely invoke them without a try/catch block.
 *
 * These are pure format/shape validators. Business-rule validation (e.g.
 * "this account must already exist on-chain" or "must have 2+ signers") is
 * intentionally out of scope and left to higher-level callers.
 *
 * Each error message names the exact problem and, where applicable, how to fix
 * it — following the same actionable-message pattern used in validateDeployConfig.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { ok, err, SorokitErrorCode } from "./response";
import type { SorokitResult } from "./response";

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Maximum number of decimal places Stellar amounts support.
 * Stellar uses 7 decimal places (1 stroop = 0.0000001 XLM).
 */
export const STELLAR_MAX_DECIMAL_PLACES = 7;

/**
 * Maximum amount representable in Stellar, derived from:
 *   MAX_INT64 (9223372036854775807 stroops) / ONE (10000000 stroops per XLM)
 *
 * This matches the value enforced by @stellar/stellar-base's Operation.isValidAmount().
 * Source: stellar-base/lib/operation.js — MAX_INT64 = '9223372036854775807', ONE = 10000000
 */
export const STELLAR_MAX_AMOUNT = "922337203685.4775807";

/**
 * Maximum length of a Stellar asset code.
 */
export const STELLAR_MAX_ASSET_CODE_LENGTH = 12;

/**
 * Minimum length of a Stellar asset code.
 */
export const STELLAR_MIN_ASSET_CODE_LENGTH = 1;

/** Standard length of an Ed25519 G-address StrKey. */
export const STELLAR_ED25519_PUBLIC_KEY_LENGTH = 56;

/** Standard length of a Muxed M-address StrKey. */
export const STELLAR_MUXED_PUBLIC_KEY_LENGTH = 69;

const BASE32_REGEX = /^[A-Z2-7]+$/;
const FEDERATION_ADDRESS_REGEX = /^[^*\s<>@]+\*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

/** Supported public key / account identifier formats on Stellar (#926). */
export type PublicKeyFormat = "ed25519" | "muxed" | "federation";

/** Options for public key validation (#926). */
export interface ValidatePublicKeyOptions {
  /** Allow M-prefixed 69-character muxed account addresses. Default: false. */
  allowMuxed?: boolean;
  /** Allow name*domain.tld federation addresses. Default: false. */
  allowFederation?: boolean;
}

/** Detailed validation result including detected format and checksum status (#926). */
export interface PublicKeyValidationDetails {
  key: string;
  format: PublicKeyFormat;
  checksumValid: boolean;
}

/**
 * Detect the format of a Stellar public key or account identifier (#926).
 *
 * Recognizes:
 * - `"ed25519"` for G-prefixed Ed25519 public keys
 * - `"muxed"` for M-prefixed Med25519 muxed account keys
 * - `"federation"` for `name*domain.tld` federation addresses
 * - `"unknown"` for anything else
 */
export function detectPublicKeyFormat(key: string): PublicKeyFormat | "unknown" {
  if (typeof key !== "string" || key.length === 0) {
    return "unknown";
  }
  if (key.includes("*")) {
    return FEDERATION_ADDRESS_REGEX.test(key) ? "federation" : "unknown";
  }
  if (key.startsWith("G")) {
    return "ed25519";
  }
  if (key.startsWith("M")) {
    return "muxed";
  }
  return "unknown";
}

/**
 * Verify the StrKey CRC16-XModem checksum for an Ed25519 (G...) or Muxed (M...) public key (#926).
 */
export function verifyPublicKeyChecksum(key: string): boolean {
  if (typeof key !== "string" || key.length === 0) {
    return false;
  }
  try {
    if (key.startsWith("G")) {
      return StrKey.isValidEd25519PublicKey(key);
    }
    if (key.startsWith("M")) {
      return StrKey.isValidMed25519PublicKey(key);
    }
    return false;
  } catch {
    return false;
  }
}

// ─── Validators ───────────────────────────────────────────────────────────────

/**
 * Validate a Stellar address.
 *
 * Performs two checks:
 * 1. Prefix — must start with "G" (standard Ed25519 public key prefix).
 * 2. StrKey checksum — uses the stellar-sdk StrKey utility (the same library
 *    the rest of the codebase already depends on) for cryptographic validation.
 *
 * Use this for general Stellar G-address validation. If you specifically need
 * to assert an Ed25519 public key (e.g. for signing), use validatePublicKey
 * instead.
 *
 * @param addr - The Stellar address string to validate.
 * @returns ok(addr) when valid, err(INVALID_ADDRESS) with an actionable message otherwise.
 */
export function validateStellarAddress(addr: string): SorokitResult<string> {
  if (typeof addr !== "string" || addr.length === 0) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `address — address is empty or not a string. Fix: Provide a 56-character G-prefixed Stellar public key (e.g. "GABC...XYZ").`,
    );
  }

  if (!addr.startsWith("G")) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `address — "${addr}" does not start with "G". Fix: Stellar public keys must begin with the letter G. Check that you have not supplied a secret key (S...) or contract ID (C...) by mistake.`,
    );
  }

  if (!StrKey.isValidEd25519PublicKey(addr)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `address — "${addr}" is not a valid Stellar address. Fix: Ensure the address is a 56-character Base32 string starting with G and contains no typos. Use Keypair.random().publicKey() to generate a valid example.`,
    );
  }

  return ok(addr);
}

/**
 * Validate a Stellar public key with checksum verification and format detection (#926).
 *
 * By default, validates standard 56-character G-prefixed Ed25519 public keys and
 * verifies the StrKey CRC16 checksum with specific error diagnostics for wrong
 * prefix, invalid length, non-Base32 characters, or corrupted checksum.
 *
 * When `options.allowMuxed` or `options.allowFederation` is enabled, also accepts
 * M-prefixed 69-character muxed addresses or `name*domain.tld` federation addresses.
 *
 * @param key - The public key string to validate.
 * @param options - Optional flags to allow muxed or federation formats.
 * @returns ok(key) when valid, err(INVALID_ADDRESS) with an actionable message otherwise.
 */
export function validatePublicKey(
  key: string,
  options?: ValidatePublicKeyOptions,
): SorokitResult<string> {
  if (typeof key !== "string" || key.length === 0) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — public key is empty or not a string. Fix: Provide a 56-character G-prefixed Ed25519 public key (e.g. "GABC...XYZ").`,
    );
  }

  if (options?.allowFederation && key.includes("*")) {
    if (!FEDERATION_ADDRESS_REGEX.test(key)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — "${key}" is not a valid federation address. Fix: Use the format "name*domain.com" with a valid domain name and no spaces.`,
      );
    }
    return ok(key);
  }

  if (options?.allowMuxed && key.startsWith("M")) {
    if (key.length !== STELLAR_MUXED_PUBLIC_KEY_LENGTH) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — muxed key "${key}" has length ${key.length}, expected ${STELLAR_MUXED_PUBLIC_KEY_LENGTH}. Fix: Provide a full 69-character M-prefixed muxed Stellar address.`,
      );
    }
    if (!BASE32_REGEX.test(key)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — muxed key "${key}" contains invalid Base32 characters. Fix: Use only uppercase A–Z and digits 2–7.`,
      );
    }
    if (!verifyPublicKeyChecksum(key)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — muxed key "${key}" failed StrKey CRC16 checksum verification. Fix: Check the M-address for typos or bit corruption.`,
      );
    }
    return ok(key);
  }

  if (!key.startsWith("G")) {
    if (key.startsWith("M")) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — "${key}" is a muxed M-address, not a G-prefixed Ed25519 key. Fix: Pass { allowMuxed: true } or extract the underlying G-prefixed Ed25519 public key.`,
      );
    }
    if (key.includes("*")) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `publicKey — "${key}" appears to be a federation address, not a G-prefixed Ed25519 key. Fix: Resolve the federation address to a G-address first or pass { allowFederation: true }.`,
      );
    }
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — "${key}" does not start with "G". Fix: Ed25519 public keys on Stellar always begin with G. You may have provided a secret key (S...) or contract address (C...) by mistake.`,
    );
  }

  if (key.length !== STELLAR_ED25519_PUBLIC_KEY_LENGTH) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — "${key}" has invalid length ${key.length} (expected ${STELLAR_ED25519_PUBLIC_KEY_LENGTH}). Fix: Ensure the Ed25519 public key is exactly 56 characters long and starts with G.`,
    );
  }

  if (!BASE32_REGEX.test(key)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — "${key}" contains invalid Base32 characters. Fix: Stellar public keys only use uppercase letters A–Z and digits 2–7.`,
    );
  }

  if (!verifyPublicKeyChecksum(key)) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — "${key}" failed StrKey CRC16 checksum verification. Fix: Ensure the key is a valid 56-character Base32 Ed25519 public key starting with G and contains no typos.`,
    );
  }

  return ok(key);
}

/**
 * Validate a Stellar public key or address across all supported formats
 * (`ed25519` G-address, `muxed` M-address, and `federation` address) and
 * return the detected format and checksum verification details (#926).
 */
export function validatePublicKeyDetailed(
  key: string,
  options: ValidatePublicKeyOptions = { allowMuxed: true, allowFederation: true },
): SorokitResult<PublicKeyValidationDetails> {
  const validation = validatePublicKey(key, options);
  if (validation.status === "error") {
    return validation;
  }

  const format = detectPublicKeyFormat(key);
  if (format === "unknown") {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `publicKey — "${key}" has an unrecognized public key format. Fix: Provide a valid G-address, M-address, or federation address.`,
    );
  }

  return ok({
    key,
    format,
    checksumValid: format === "federation" ? true : verifyPublicKeyChecksum(key),
  });
}

/**
 * Validate a Stellar asset code.
 *
 * Rules enforced (matches Stellar protocol limits):
 * - Must be 1–12 characters long.
 * - Must contain only alphanumeric characters (A–Z, a–z, 0–9).
 *
 * @param code - The asset code string to validate (e.g. "USDC", "XLM", "MYTOKEN12").
 * @returns ok(code) when valid, err(VALIDATION) with an actionable message otherwise.
 */
export function validateAssetCode(code: string): SorokitResult<string> {
  if (typeof code !== "string" || code.length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      `assetCode — asset code is empty or not a string. Fix: Provide a 1–12 character alphanumeric asset code (e.g. "USDC", "XLM").`,
    );
  }

  if (code.length > STELLAR_MAX_ASSET_CODE_LENGTH) {
    return err(
      SorokitErrorCode.VALIDATION,
      `assetCode — "${code}" is ${code.length} characters, which exceeds the maximum of ${STELLAR_MAX_ASSET_CODE_LENGTH}. Fix: Shorten the asset code to 12 characters or fewer.`,
    );
  }

  if (!/^[A-Za-z0-9]+$/.test(code)) {
    return err(
      SorokitErrorCode.VALIDATION,
      `assetCode — "${code}" contains non-alphanumeric characters. Fix: Asset codes may only contain letters (A–Z, a–z) and digits (0–9). Remove spaces, hyphens, underscores, and any other symbols.`,
    );
  }

  return ok(code);
}

/**
 * Validate a Stellar asset issuer address.
 *
 * Delegates to validateStellarAddress — issuers are standard G-prefixed
 * Stellar public keys. Keeping this as a separate export makes call sites
 * self-documenting and allows issuer-specific error messages.
 *
 * @param issuer - The issuer address string to validate.
 * @returns ok(issuer) when valid, err(INVALID_ADDRESS) with an actionable message otherwise.
 */
export function validateAssetIssuer(issuer: string): SorokitResult<string> {
  if (typeof issuer !== "string" || issuer.length === 0) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `assetIssuer — issuer address is empty or not a string. Fix: Provide the G-prefixed Stellar public key of the asset issuer account.`,
    );
  }

  // Delegate to validateStellarAddress for the core format/checksum check,
  // but rephrase the error to be issuer-specific.
  const result = validateStellarAddress(issuer);
  if (result.status === "error") {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `assetIssuer — "${issuer}" is not a valid issuer address. Fix: The asset issuer must be a valid 56-character G-prefixed Stellar public key. ${result.error.message.split(". Fix: ")[1] ?? ""}`.trimEnd(),
    );
  }

  return ok(issuer);
}

/**
 * Validate a Stellar transaction amount.
 *
 * Rules enforced (match the Stellar protocol and @stellar/stellar-base):
 * - Must be a finite positive number (zero and negative values are rejected).
 * - Must not exceed 7 decimal places (1 stroop = 0.0000001 XLM).
 * - Must not exceed the Stellar network's maximum representable amount:
 *   922337203685.4775807 XLM (derived from MAX_INT64 / ONE in stellar-base).
 *
 * Accepts both string and number inputs to be compatible with existing call
 * sites that use either type.
 *
 * @param amt - The amount to validate. Either a numeric string like "10.5" or a number.
 * @returns ok(string) — the amount as a normalised string — when valid, or err(VALIDATION).
 */
export function validateAmount(amt: string | number): SorokitResult<string> {
  // Normalise to string for uniform processing
  const raw = typeof amt === "number" ? String(amt) : amt;

  if (typeof raw !== "string" || raw.trim().length === 0) {
    return err(
      SorokitErrorCode.VALIDATION,
      `amount — amount is empty or not a valid value. Fix: Provide a positive numeric string, e.g. "10" or "0.5".`,
    );
  }

  const trimmed = raw.trim();

  // Must be a valid finite decimal number
  // Accepts: "1", "1.5", "0.0000001" — rejects: "abc", "1e5", "Infinity", "NaN"
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return err(
      SorokitErrorCode.VALIDATION,
      `amount — "${trimmed}" is not a valid amount format. Fix: Provide a plain decimal number string without exponent notation (e.g. "10", "0.5", "100.25").`,
    );
  }

  if (trimmed.startsWith("-") || /^0(?:\.0*)?$/.test(trimmed)) {
    return err(
      SorokitErrorCode.VALIDATION,
      `amount — "${trimmed}" must be greater than zero. Fix: Use a positive amount. Zero and negative values are not valid Stellar payment amounts.`,
    );
  }

  // Check decimal precision (max 7 places = 1 stroop)
  const dotIndex = trimmed.indexOf(".");
  if (dotIndex !== -1) {
    const decimals = trimmed.length - dotIndex - 1;
    if (decimals > STELLAR_MAX_DECIMAL_PLACES) {
      return err(
        SorokitErrorCode.VALIDATION,
        `amount — "${trimmed}" has ${decimals} decimal places, which exceeds the maximum of ${STELLAR_MAX_DECIMAL_PLACES}. Fix: Round or truncate to at most 7 decimal places (1 stroop = 0.0000001 XLM).`,
      );
    }
  }

  // Check maximum supply bound.
  // Compare using BigInt arithmetic to avoid floating-point precision loss.
  // Both operands are normalised to 7-decimal fixed-point integers (stroops).
  const ONE = 10_000_000n; // stroops per XLM
  const MAX_INT64 = 9_223_372_036_854_775_807n; // MAX_INT64 in stroops

  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  const paddedFrac = fracPart.padEnd(STELLAR_MAX_DECIMAL_PLACES, "0").slice(0, STELLAR_MAX_DECIMAL_PLACES);
  const stroops = BigInt(wholePart) * ONE + BigInt(paddedFrac);

  if (stroops > MAX_INT64) {
    return err(
      SorokitErrorCode.VALIDATION,
      `amount — "${trimmed}" exceeds the Stellar network maximum of ${STELLAR_MAX_AMOUNT} XLM. Fix: Use an amount at or below ${STELLAR_MAX_AMOUNT}.`,
    );
  }

  return ok(trimmed);
}

// ─── Asset validation & normalization (#1083) ──────────────────────────────────

/** Well-known asset codes recognized without needing network lookup. */
const STANDARD_ASSET_CODES: ReadonlySet<string> = new Set([
  "XLM",
  "USD",
  "USDC",
  "EUR",
  "EURC",
  "BTC",
  "ETH",
  "GBP",
  "JPY",
  "AUD",
  "CAD",
  "CHF",
]);

/** Memoizes the standard-asset-code recognition check across repeated validations. */
const standardAssetCodeCache = new Map<string, boolean>();

function isStandardAssetCode(normalizedCode: string): boolean {
  const cached = standardAssetCodeCache.get(normalizedCode);
  if (cached !== undefined) return cached;
  const isStandard = STANDARD_ASSET_CODES.has(normalizedCode);
  standardAssetCodeCache.set(normalizedCode, isStandard);
  return isStandard;
}

/** An asset specification validated and normalized to its canonical form. */
export interface NormalizedAsset {
  /** The asset code, normalized to uppercase. "XLM" for the native asset. */
  code: string;
  /** The issuer's G-address, or null for the native asset. */
  issuer: string | null;
  /** True for the native XLM asset (no issuer). */
  isNative: boolean;
  /** True when the code matches a well-known standard asset code (XLM, USD, USDC, ...). */
  isStandard: boolean;
}

export interface AssetSpec {
  code: string;
  issuer?: string | null;
}

/**
 * Validate and normalize a Stellar asset specification (code + issuer).
 *
 * - The native asset ("XLM" / "native", case-insensitive, no issuer) is a
 *   special case: it never has an issuer and is always recognized.
 * - Non-native assets require both a valid code (`validateAssetCode`) and a
 *   valid issuer address (`validateAssetIssuer`); the code is normalized to
 *   uppercase and the issuer is returned as-is (Stellar G-addresses are
 *   already canonical — there is no casing or whitespace variance to fix).
 * - `isStandard` is memoized per normalized code so repeated validations of
 *   the same well-known asset (e.g. "USDC") don't re-run the Set lookup.
 *
 * @param spec - The asset code and, for non-native assets, its issuer.
 * @returns ok(NormalizedAsset) when valid, err(VALIDATION | INVALID_ADDRESS) otherwise.
 */
export function validateAsset(spec: AssetSpec): SorokitResult<NormalizedAsset> {
  if (!spec || typeof spec.code !== "string") {
    return err(
      SorokitErrorCode.VALIDATION,
      `asset — asset specification is missing or has no code. Fix: Provide { code, issuer } (issuer omitted or null for the native asset).`,
    );
  }

  const trimmedCode = spec.code.trim();
  if (trimmedCode.toUpperCase() === "XLM" || trimmedCode.toLowerCase() === "native") {
    if (spec.issuer) {
      return err(
        SorokitErrorCode.VALIDATION,
        `asset — the native asset ("XLM" / "native") must not have an issuer. Fix: Omit issuer, or use the non-native asset's real code.`,
      );
    }
    return ok({ code: "XLM", issuer: null, isNative: true, isStandard: true });
  }

  const codeResult = validateAssetCode(trimmedCode);
  if (codeResult.status === "error") return codeResult;
  const normalizedCode = codeResult.data.toUpperCase();

  if (!spec.issuer) {
    return err(
      SorokitErrorCode.INVALID_ADDRESS,
      `asset — "${normalizedCode}" is not the native asset and requires an issuer. Fix: Provide the issuer's G-prefixed Stellar public key.`,
    );
  }

  const issuerResult = validateAssetIssuer(spec.issuer);
  if (issuerResult.status === "error") return issuerResult;

  return ok({
    code: normalizedCode,
    issuer: issuerResult.data,
    isNative: false,
    isStandard: isStandardAssetCode(normalizedCode),
  });
}
