import { beforeEach, describe, expect, it } from "vitest";
import {
  configurePrivacyMode,
  decryptSensitiveField,
  encryptSensitiveField,
  getPrivacyModeConfig,
  isPrivacyModeEnabled,
  maskSensitiveFields,
  maskSensitiveValue,
  resetPrivacyMode,
} from "../security/privacyMode";

describe("privacy mode toggle (#1126)", () => {
  beforeEach(() => {
    resetPrivacyMode();
  });

  it("defaults to disabled", () => {
    expect(isPrivacyModeEnabled()).toBe(false);
    expect(getPrivacyModeConfig()).toEqual({ enabled: false });
  });

  it("enables privacy mode via configurePrivacyMode", () => {
    configurePrivacyMode({ enabled: true });
    expect(isPrivacyModeEnabled()).toBe(true);
  });

  it("resetPrivacyMode restores the default state", () => {
    configurePrivacyMode({ enabled: true });
    resetPrivacyMode();
    expect(isPrivacyModeEnabled()).toBe(false);
  });
});

describe("maskSensitiveValue (#1126)", () => {
  it("fully redacts a Stellar secret key", () => {
    const secret = "S" + "A".repeat(55);
    expect(maskSensitiveValue(secret)).toBe("[REDACTED]");
  });

  it("partially masks a Stellar account id, keeping the first and last 4 chars", () => {
    const account = "G" + "B".repeat(55);
    const masked = maskSensitiveValue(account) as string;
    expect(masked.startsWith("GBBB")).toBe(true);
    expect(masked.endsWith("BBBB")).toBe(true);
    expect(masked).toContain("...");
    expect(masked).not.toBe(account);
  });

  it("masks an email address, keeping the domain visible", () => {
    const masked = maskSensitiveValue("alice@example.com") as string;
    expect(masked).toContain("@example.com");
    expect(masked).not.toContain("alice");
  });

  it("leaves ordinary strings unchanged", () => {
    expect(maskSensitiveValue("hello world")).toBe("hello world");
  });

  it("leaves non-string values unchanged", () => {
    expect(maskSensitiveValue(42)).toBe(42);
    expect(maskSensitiveValue(null)).toBe(null);
    expect(maskSensitiveValue(undefined)).toBe(undefined);
  });
});

describe("maskSensitiveFields (#1126)", () => {
  it("redacts fields whose key name looks sensitive, regardless of value shape", () => {
    const result = maskSensitiveFields({ secretKey: "not-a-real-key-shape", note: "hello" }) as Record<
      string,
      unknown
    >;
    expect(result.secretKey).toBe("[REDACTED]");
    expect(result.note).toBe("hello");
  });

  it("masks account-id-shaped values even under an unremarkable field name", () => {
    const account = "G" + "C".repeat(55);
    const result = maskSensitiveFields({ ownerAddress: account }) as Record<string, unknown>;
    expect(result.ownerAddress).not.toBe(account);
    expect(result.ownerAddress).toContain("...");
  });

  it("recurses into nested objects and arrays", () => {
    const account = "G" + "D".repeat(55);
    const result = maskSensitiveFields({
      user: { email: "bob@example.com", contacts: [{ address: account }] },
    }) as any;
    expect(result.user.email).toContain("@example.com");
    expect(result.user.email).not.toContain("bob");
    expect(result.user.contacts[0].address).not.toBe(account);
  });
});

describe("encrypted field storage (#1126)", () => {
  it("round-trips a value through encrypt/decrypt with the correct password", async () => {
    const encrypted = await encryptSensitiveField("super secret note", "correct-horse-battery");
    expect(encrypted.status).toBe("ok");
    if (encrypted.status !== "ok") return;

    expect(encrypted.data.algorithm).toBe("AES-256-GCM");

    const decrypted = await decryptSensitiveField(encrypted.data, "correct-horse-battery");
    expect(decrypted.status).toBe("ok");
    if (decrypted.status === "ok") {
      expect(decrypted.data).toBe("super secret note");
    }
  });

  it("fails to decrypt with the wrong password", async () => {
    const encrypted = await encryptSensitiveField("super secret note", "correct-horse-battery");
    expect(encrypted.status).toBe("ok");
    if (encrypted.status !== "ok") return;

    const decrypted = await decryptSensitiveField(encrypted.data, "wrong-password-here");
    expect(decrypted.status).toBe("error");
  });

  it("rejects an empty value", async () => {
    const result = await encryptSensitiveField("", "correct-horse-battery");
    expect(result.status).toBe("error");
  });

  it("rejects a password shorter than 8 characters", async () => {
    const result = await encryptSensitiveField("some value", "short");
    expect(result.status).toBe("error");
  });
});
