/**
 * Privacy mode: mask sensitive values in logs/output and provide an
 * encrypted-field helper for secrets at rest (#1126).
 *
 * This is independent of {@link ../security/keyManagement}'s `encryptKey`,
 * which is specific to Stellar secret seeds (`S...`) and validates that
 * shape; `encryptSensitiveField`/`decryptSensitiveField` here accept any
 * string field (an email, an account ID, a note) using the same
 * PBKDF2 + AES-256-GCM approach.
 *
 * ```ts
 * configurePrivacyMode({ enabled: true });
 * maskSensitiveValue("GABCDEF...WXYZ");       // "GABC...WXYZ"
 * maskSensitiveValue("alice@example.com");    // "al***@example.com"
 * maskSensitiveFields({ accountId: "GABC...", note: "hi" });
 * ```
 */

import { SorokitErrorCode, err, ok } from "../shared/response";
import type { SorokitResult } from "../shared/response";

// ─── Privacy mode toggle ─────────────────────────────────────────────────────

export interface PrivacyModeConfig {
  /** When true, sensitive logging is disabled and masking is applied wherever supported. */
  enabled: boolean;
}

let privacyModeConfig: PrivacyModeConfig = { enabled: false };

/** Enable or disable privacy mode (and update its config) at runtime. */
export function configurePrivacyMode(config: Partial<PrivacyModeConfig>): void {
  privacyModeConfig = { ...privacyModeConfig, ...config };
}

export function getPrivacyModeConfig(): PrivacyModeConfig {
  return { ...privacyModeConfig };
}

export function isPrivacyModeEnabled(): boolean {
  return privacyModeConfig.enabled;
}

/** Reset privacy mode to its default (disabled) state (mainly for tests). */
export function resetPrivacyMode(): void {
  privacyModeConfig = { enabled: false };
}

// ─── Value masking ───────────────────────────────────────────────────────────

const STELLAR_ACCOUNT_RE = /^[GM][A-Z2-7]{55}$/;
const STELLAR_SECRET_RE = /^S[A-Z2-7]{55}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Field names treated as sensitive by key name alone, regardless of value shape. */
const SENSITIVE_KEY_NAMES = /(secret|password|mnemonic|private|seed|authorization|api[-_]?key|token)/i;

/**
 * Mask a single string value if it looks like a Stellar account/secret key,
 * an email address, or any other string — in which case it is fully masked.
 * Non-string values are returned unchanged.
 */
export function maskSensitiveValue(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return value;

  if (STELLAR_SECRET_RE.test(value)) {
    return "[REDACTED]";
  }
  if (STELLAR_ACCOUNT_RE.test(value)) {
    return `${value.slice(0, 4)}...${value.slice(-4)}`;
  }
  if (EMAIL_RE.test(value)) {
    const [local = "", domain = ""] = value.split("@");
    const visible = local.slice(0, Math.min(2, local.length));
    return `${visible}${"*".repeat(Math.max(local.length - visible.length, 0))}@${domain}`;
  }
  return value;
}

/**
 * Recursively mask an object's fields: any key matching a sensitive key
 * name is fully redacted, and every string value (regardless of key name)
 * is passed through {@link maskSensitiveValue} to catch account IDs, keys
 * and emails stored under unremarkable field names.
 */
export function maskSensitiveFields<T>(input: T): T {
  if (Array.isArray(input)) {
    return input.map((item) => maskSensitiveFields(item)) as unknown as T;
  }
  if (input !== null && typeof input === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_NAMES.test(key)) {
        result[key] = "[REDACTED]";
      } else if (value !== null && typeof value === "object") {
        result[key] = maskSensitiveFields(value);
      } else {
        result[key] = maskSensitiveValue(value);
      }
    }
    return result as T;
  }
  return maskSensitiveValue(input) as T;
}

// ─── Encrypted field storage ─────────────────────────────────────────────────

const PBKDF2_ITERATIONS = 100000;
const SALT_LENGTH = 32;
const IV_LENGTH = 12;
const KEY_LENGTH = 32;

export interface EncryptedField {
  ciphertext: string;
  salt: string;
  iv: string;
  algorithm: "AES-256-GCM";
}

function getCrypto(): Crypto {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.subtle) return globalThis.crypto;
  throw new Error("No WebCrypto implementation available in this environment");
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): BufferSource {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(value, "base64");
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function deriveAesKey(password: string, salt: BufferSource, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const cryptoImpl = getCrypto();
  const encoder = new TextEncoder();
  const passwordKey = await cryptoImpl.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const derivedBits = await cryptoImpl.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    passwordKey,
    KEY_LENGTH * 8,
  );
  return cryptoImpl.subtle.importKey("raw", derivedBits, "AES-GCM", false, [usage]);
}

/** Encrypt an arbitrary sensitive field value for storage at rest. */
export async function encryptSensitiveField(value: string, password: string): Promise<SorokitResult<EncryptedField>> {
  if (!value) return err(SorokitErrorCode.VALIDATION, "value must be a non-empty string");
  if (!password || password.length < 8) {
    return err(SorokitErrorCode.VALIDATION, "password must be at least 8 characters");
  }

  try {
    const cryptoImpl = getCrypto();
    const salt = new Uint8Array(SALT_LENGTH);
    const iv = new Uint8Array(IV_LENGTH);
    cryptoImpl.getRandomValues(salt);
    cryptoImpl.getRandomValues(iv);

    const key = await deriveAesKey(password, salt, "encrypt");
    const ciphertext = await cryptoImpl.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));

    return ok({
      ciphertext: toBase64(new Uint8Array(ciphertext)),
      salt: toBase64(salt),
      iv: toBase64(iv),
      algorithm: "AES-256-GCM",
    });
  } catch (cause) {
    return err(SorokitErrorCode.INTERNAL, cause instanceof Error ? cause.message : "Encryption failed");
  }
}

/** Decrypt a field previously encrypted with {@link encryptSensitiveField}. */
export async function decryptSensitiveField(encrypted: EncryptedField, password: string): Promise<SorokitResult<string>> {
  if (!password) return err(SorokitErrorCode.VALIDATION, "password is required");

  try {
    const cryptoImpl = getCrypto();
    const salt = fromBase64(encrypted.salt);
    const iv = fromBase64(encrypted.iv);
    const ciphertext = fromBase64(encrypted.ciphertext);

    const key = await deriveAesKey(password, salt, "decrypt");
    const plaintext = await cryptoImpl.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return ok(new TextDecoder().decode(plaintext));
  } catch {
    return err(SorokitErrorCode.VALIDATION, "Decryption failed: wrong password or corrupted data");
  }
}
