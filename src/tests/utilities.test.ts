import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { SorokitErrorCode } from "../shared/response";
import {
  ContactManager,
  createContactManager,
  InMemoryContactStorage,
  validateAlias,
  normalizeAlias,
} from "../utilities/contacts";
import {
  PortfolioTracker,
  createPortfolioTracker,
  aggregatePortfolio,
  calculateRebalancePlan,
  createStaticPriceSource,
  createCustomPriceSource,
  createCompositePriceSource,
  formatPortfolioAssetKey,
} from "../utilities/portfolio";

describe("account alias and contact management (#1121)", () => {
  const ALICE_KEY = Keypair.random().publicKey();
  const BOB_KEY = Keypair.random().publicKey();
  const TREASURY_KEY = Keypair.random().publicKey();

  it("saves, retrieves, and resolves account aliases and contact metadata", () => {
    const manager = createContactManager({ storage: new InMemoryContactStorage() });

    const added = manager.addContact({
      publicKey: ALICE_KEY,
      alias: "alice-main",
      name: "Alice Johnson",
      type: "personal",
      notes: "Primary savings wallet",
      tags: ["family", "trusted"],
      metadata: { department: "ops" },
    });

    expect(added.status).toBe("ok");
    if (added.status !== "ok") return;

    expect(manager.getAlias(ALICE_KEY)).toBe("alice-main");
    expect(manager.resolveAlias("ALICE-MAIN")).toBe(ALICE_KEY);

    const byKey = manager.getByPublicKey(ALICE_KEY);
    expect(byKey?.name).toBe("Alice Johnson");
    expect(byKey?.type).toBe("personal");
    expect(byKey?.notes).toBe("Primary savings wallet");
    expect(byKey?.tags).toEqual(["family", "trusted"]);
  });

  it("validates aliases and rejects duplicate aliases case-insensitively", () => {
    expect(validateAlias("").status).toBe("error");
    expect(validateAlias("   ").status).toBe("error");
    expect(validateAlias("valid-alias_1").status).toBe("ok");
    expect(normalizeAlias("  MyAlias  ")).toBe("myalias");

    const manager = new ContactManager({ storage: new InMemoryContactStorage() });
    const first = manager.setAlias(ALICE_KEY, "Treasury", "Main Treasury");
    expect(first.status).toBe("ok");

    const duplicate = manager.addContact({
      publicKey: BOB_KEY,
      alias: "treasury",
      name: "Bob",
    });
    expect(duplicate.status).toBe("error");
    if (duplicate.status === "error") {
      expect(duplicate.error.code).toBe(SorokitErrorCode.VALIDATION);
    }
  });

  it("searches contacts by name, alias, notes, type, and tag", () => {
    const manager = createContactManager({ storage: new InMemoryContactStorage() });
    manager.addContact({
      publicKey: ALICE_KEY,
      alias: "alice-ops",
      name: "Alice Operations",
      type: "business",
      notes: "Payroll signer",
      tags: ["payroll"],
    });
    manager.addContact({
      publicKey: BOB_KEY,
      alias: "bob-cold",
      name: "Bob Vault",
      type: "multisig",
      notes: "Cold storage",
      tags: ["vault"],
    });

    expect(manager.searchContacts("alice")).toHaveLength(1);
    expect(manager.searchContacts("bob-cold")).toHaveLength(1);
    expect(manager.searchContacts("payroll")).toHaveLength(1);
    expect(manager.searchContacts({ type: "multisig" })).toHaveLength(1);
    expect(manager.searchContacts({ tag: "vault" })).toHaveLength(1);
  });

  it("persists to storage and supports JSON export and import", () => {
    const storage = new InMemoryContactStorage();
    const manager1 = createContactManager({ storage });
    manager1.addContact({
      publicKey: ALICE_KEY,
      alias: "alice",
      name: "Alice",
      type: "personal",
    });
    manager1.addContact({
      publicKey: TREASURY_KEY,
      alias: "treasury",
      name: "DAO Treasury",
      type: "multisig",
      notes: "3-of-5 multisig",
    });

    // Hydrate a second instance from the same storage
    const manager2 = createContactManager({ storage });
    expect(manager2.size()).toBe(2);
    expect(manager2.resolveAlias("treasury")).toBe(TREASURY_KEY);

    // Export and import into a fresh manager
    const exported = manager1.exportContacts();
    const manager3 = createContactManager({ storage: new InMemoryContactStorage() });
    const imported = manager3.importContacts(exported);
    expect(imported.status).toBe("ok");
    if (imported.status === "ok") {
      expect(imported.data.imported).toBe(2);
      expect(imported.data.skipped).toBe(0);
    }
    expect(manager3.getByAlias("alice")?.publicKey).toBe(ALICE_KEY);
  });
});

describe("portfolio tracking and rebalancing (#1122)", () => {
  const USDC_ISSUER = Keypair.random().publicKey();
  const BTC_ISSUER = Keypair.random().publicKey();

  it("aggregates multi-asset holdings across accounts and networks in base asset", async () => {
    const prices = createStaticPriceSource({
      XLM: 0.25,
      [`USDC:${USDC_ISSUER}`]: 1.0,
    });

    const result = await aggregatePortfolio(
      [
        { accountId: "acct-1", asset: { code: "XLM" }, balance: "1000", network: "mainnet" },
        { accountId: "acct-2", asset: { code: "XLM" }, balance: 1000, network: "mainnet" },
        {
          accountId: "acct-1",
          asset: { code: "USDC", issuer: USDC_ISSUER },
          balance: "500",
          network: "mainnet",
        },
      ],
      prices,
      { baseAsset: "USD" },
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    // 2000 XLM * 0.25 = 500 USD; 500 USDC * 1.0 = 500 USD => total 1000 USD
    expect(result.data.totalValue).toBe(1000);
    expect(result.data.holdings).toHaveLength(2);
    expect(result.data.accountTotals["acct-1"]).toBe(750);
    expect(result.data.accountTotals["acct-2"]).toBe(250);
    expect(result.data.networkTotals["mainnet"]).toBe(1000);

    const xlm = result.data.holdings.find((h) => h.assetKey === "XLM");
    expect(xlm?.totalBalance).toBe(2000);
    expect(xlm?.allocationPercent).toBe(50);
  });

  it("supports custom and composite price sources with fallback", async () => {
    const primary = createCustomPriceSource("primary", (asset) =>
      asset.code === "XLM" ? 0.5 : null,
    );
    const fallback = createStaticPriceSource({
      [`BTC:${BTC_ISSUER}`]: 60000,
    });
    const composite = createCompositePriceSource([primary, fallback]);

    const snapshot = await aggregatePortfolio(
      [
        { accountId: "a1", asset: { code: "XLM" }, balance: 200 },
        { accountId: "a1", asset: { code: "BTC", issuer: BTC_ISSUER }, balance: 0.01 },
      ],
      composite,
      { baseAsset: "USD" },
    );

    expect(snapshot.status).toBe("ok");
    if (snapshot.status === "ok") {
      // 200 * 0.5 = 100, 0.01 * 60000 = 600 => total 700
      expect(snapshot.data.totalValue).toBe(700);
      expect(snapshot.data.unpricedAssets).toHaveLength(0);
    }
  });

  it("generates rebalancing suggestions and tracks rebalancing history", async () => {
    const usdcKey = formatPortfolioAssetKey({ code: "USDC", issuer: USDC_ISSUER });
    const tracker: PortfolioTracker = createPortfolioTracker({
      baseAsset: "USD",
      priceSources: [
        createStaticPriceSource({
          XLM: 0.5,
          [usdcKey]: 1.0,
        }),
      ],
    });

    // 1600 XLM = $800 (80%), 200 USDC = $200 (20%) => Total $1000
    tracker.setHoldings([
      { accountId: "main", asset: { code: "XLM" }, balance: 1600 },
      { accountId: "main", asset: { code: "USDC", issuer: USDC_ISSUER }, balance: 200 },
    ]);

    const planResult = await tracker.suggestRebalancing(
      {
        XLM: 50,
        [usdcKey]: 50,
      },
      { driftThresholdPercent: 2, notes: "Quarterly rebalance" },
    );

    expect(planResult.status).toBe("ok");
    if (planResult.status !== "ok") return;

    const plan = planResult.data;
    expect(plan.needsRebalancing).toBe(true);
    expect(plan.totalBuyValue).toBe(300);
    expect(plan.totalSellValue).toBe(300);

    const xlmSuggestion = plan.suggestions.find((s) => s.assetKey === "XLM");
    const usdcSuggestion = plan.suggestions.find((s) => s.assetKey === usdcKey);
    expect(xlmSuggestion?.action).toBe("sell");
    expect(xlmSuggestion?.deltaValue).toBe(-300);
    expect(xlmSuggestion?.deltaAmount).toBe(-600);
    expect(usdcSuggestion?.action).toBe("buy");
    expect(usdcSuggestion?.deltaValue).toBe(300);
    expect(usdcSuggestion?.deltaAmount).toBe(300);

    const history = tracker.getRebalanceHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.notes).toBe("Quarterly rebalance");
    expect(history[0]?.executed).toBe(false);

    const marked = tracker.markRebalanceExecuted(history[0]!.id);
    expect(marked).toBe(true);
    expect(tracker.getRebalanceHistory()[0]?.executed).toBe(true);
  });

  it("rejects target allocations that do not sum to 100%", async () => {
    const snapshot = await aggregatePortfolio(
      [{ accountId: "main", asset: { code: "XLM" }, balance: 100 }],
      createStaticPriceSource({ XLM: 1 }),
    );
    expect(snapshot.status).toBe("ok");
    if (snapshot.status !== "ok") return;

    const invalid = calculateRebalancePlan(snapshot.data, { XLM: 60, USDC: 20 });
    expect(invalid.status).toBe("error");
    if (invalid.status === "error") {
      expect(invalid.error.code).toBe(SorokitErrorCode.VALIDATION);
    }
  });
});
