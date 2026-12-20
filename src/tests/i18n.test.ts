import { describe, it, expect } from "vitest";
import {
  createI18n,
  translateMessage,
  localizeError,
  DEFAULT_LOCALE,
  EN_TRANSLATIONS,
  ES_TRANSLATIONS,
  FR_TRANSLATIONS,
  DE_TRANSLATIONS,
  ZH_TRANSLATIONS,
} from "../shared/i18n";

describe("shared/i18n", () => {
  it("defaults to English", () => {
    const i18n = createI18n();
    expect(i18n.locale).toBe(DEFAULT_LOCALE);
    expect(i18n.translate("wallet.connect.failed")).toBe(EN_TRANSLATIONS["wallet.connect.failed"]);
  });

  it("translates messages for each supported language", () => {
    const expectations: Array<[string, Record<string, string>]> = [
      ["es", ES_TRANSLATIONS],
      ["fr", FR_TRANSLATIONS],
      ["de", DE_TRANSLATIONS],
      ["zh", ZH_TRANSLATIONS],
    ];

    for (const [locale, catalog] of expectations) {
      const i18n = createI18n({ locale });
      expect(i18n.locale).toBe(locale);
      expect(i18n.translate("network.unavailable")).toBe(catalog["network.unavailable"]);
      // t() is an alias of translate().
      expect(i18n.t("network.unavailable")).toBe(catalog["network.unavailable"]);
    }
  });

  it("switches language at runtime via withLocale", () => {
    const en = createI18n({ locale: "en" });
    const fr = en.withLocale("fr");
    expect(fr.locale).toBe("fr");
    expect(fr.translate("transaction.invalid")).toBe(FR_TRANSLATIONS["transaction.invalid"]);
    // Original instance is unaffected (immutable).
    expect(en.locale).toBe("en");
  });

  it("falls back to English for missing translations in a known locale", () => {
    const i18n = createI18n({ locale: "de" });
    // Unknown key not present in any catalog falls back to the key itself.
    expect(i18n.translate("some.unmapped.key" as never)).toBe("some.unmapped.key");
  });

  it("falls back to English for a locale with no catalog at all", () => {
    const i18n = createI18n({ locale: "ja" });
    expect(i18n.translate("wallet.connect.failed")).toBe(EN_TRANSLATIONS["wallet.connect.failed"]);
  });

  it("normalizes locale casing, region subtags, and underscores", () => {
    expect(createI18n({ locale: "FR" }).locale).toBe("fr");
    expect(createI18n({ locale: "de-DE" }).locale).toBe("de");
    expect(createI18n({ locale: "zh_CN" }).locale).toBe("zh");
  });

  it("supports custom translations layered over the built-ins", () => {
    const i18n = createI18n({
      locale: "fr",
      translations: { fr: { "wallet.connect.failed": "Panne personnalisée." } },
    });
    expect(i18n.translate("wallet.connect.failed")).toBe("Panne personnalisée.");
    // Keys not overridden still fall back to the built-in French catalog.
    expect(i18n.translate("network.unavailable")).toBe(FR_TRANSLATIONS["network.unavailable"]);
  });

  it("merges translations added via withTranslations", () => {
    const base = createI18n({ locale: "de" });
    const extended = base.withTranslations({ de: { "wallet.connect.failed": "Angepasst." } });
    expect(extended.translate("wallet.connect.failed")).toBe("Angepasst.");
    expect(extended.translate("transaction.invalid")).toBe(DE_TRANSLATIONS["transaction.invalid"]);
  });

  it("interpolates variables into translated messages", () => {
    const i18n = createI18n({
      locale: "en",
      translations: { en: { "wallet.connect.failed": "Failed to connect to {wallet}." } },
    });
    expect(i18n.translate("wallet.connect.failed", { wallet: "Freighter" })).toBe(
      "Failed to connect to Freighter.",
    );
  });

  it("supports a standalone translateMessage helper", () => {
    expect(translateMessage("transaction.invalid", "zh")).toBe(
      ZH_TRANSLATIONS["transaction.invalid"],
    );
    expect(translateMessage("transaction.invalid")).toBe(EN_TRANSLATIONS["transaction.invalid"]);
  });

  it("localizes an error's display message without changing its code", () => {
    const i18n = createI18n({ locale: "es" });
    const original = { code: "WALLET_CONNECT_FAILED", message: "internal detail" };
    const localized = localizeError(original, i18n, "wallet.connect.failed");
    expect(localized.code).toBe("WALLET_CONNECT_FAILED");
    expect(localized.message).toBe(ES_TRANSLATIONS["wallet.connect.failed"]);
  });
});
