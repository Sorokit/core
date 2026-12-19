import { describe, it, expect } from "vitest";
import { FeatureFlagStore, createFeatureFlagStore, type RemoteFlagSource } from "../shared/featureFlags";

describe("shared/featureFlags", () => {
  describe("basic on/off flags", () => {
    it("returns the flat enabled state with no user id", () => {
      const store = createFeatureFlagStore({ newCheckout: { enabled: true } });
      expect(store.isEnabled("newCheckout")).toBe(true);
    });

    it("returns false for an unknown flag", () => {
      const store = createFeatureFlagStore();
      expect(store.isEnabled("doesNotExist")).toBe(false);
    });

    it("returns false after a flag is removed", () => {
      const store = createFeatureFlagStore({ newCheckout: { enabled: true } });
      store.removeFlag("newCheckout");
      expect(store.isEnabled("newCheckout")).toBe(false);
    });

    it("setFlag registers a new flag", () => {
      const store = createFeatureFlagStore();
      store.setFlag("betaFeature", { enabled: true });
      expect(store.isEnabled("betaFeature")).toBe(true);
    });

    it("setFlag replaces an existing flag's config", () => {
      const store = createFeatureFlagStore({ f: { enabled: true } });
      store.setFlag("f", { enabled: false });
      expect(store.isEnabled("f")).toBe(false);
    });
  });

  describe("per-user overrides", () => {
    it("an override enables the flag for that user even when the default is off", () => {
      const store = createFeatureFlagStore({
        f: { enabled: false, userOverrides: { "user-1": true } },
      });
      expect(store.isEnabled("f", { userId: "user-1" })).toBe(true);
    });

    it("an override disables the flag for that user even when the default is on", () => {
      const store = createFeatureFlagStore({
        f: { enabled: true, userOverrides: { "user-1": false } },
      });
      expect(store.isEnabled("f", { userId: "user-1" })).toBe(false);
    });

    it("users without an override fall back to the default", () => {
      const store = createFeatureFlagStore({
        f: { enabled: true, userOverrides: { "user-1": false } },
      });
      expect(store.isEnabled("f", { userId: "user-2" })).toBe(true);
    });
  });

  describe("percentage rollout", () => {
    it("is deterministic for a given flag name + user id", () => {
      const store = createFeatureFlagStore({ f: { enabled: false, rolloutPercentage: 50 } });
      const first = store.isEnabled("f", { userId: "stable-user" });
      const second = store.isEnabled("f", { userId: "stable-user" });
      expect(first).toBe(second);
    });

    it("0% rollout disables the flag for every user", () => {
      const store = createFeatureFlagStore({ f: { enabled: false, rolloutPercentage: 0 } });
      for (const userId of ["a", "b", "c", "d", "e"]) {
        expect(store.isEnabled("f", { userId })).toBe(false);
      }
    });

    it("100% rollout enables the flag for every user", () => {
      const store = createFeatureFlagStore({ f: { enabled: false, rolloutPercentage: 100 } });
      for (const userId of ["a", "b", "c", "d", "e"]) {
        expect(store.isEnabled("f", { userId })).toBe(true);
      }
    });

    it("falls back to the flat enabled state when no user id is given", () => {
      const store = createFeatureFlagStore({ f: { enabled: true, rolloutPercentage: 10 } });
      expect(store.isEnabled("f")).toBe(true);
    });

    it("a user override takes priority over the rollout bucket", () => {
      const store = createFeatureFlagStore({
        f: { enabled: false, rolloutPercentage: 0, userOverrides: { "user-1": true } },
      });
      expect(store.isEnabled("f", { userId: "user-1" })).toBe(true);
    });
  });

  describe("getAllFlags", () => {
    it("returns a snapshot that doesn't mutate the store's internal state", () => {
      const store = createFeatureFlagStore({ f: { enabled: true } });
      const snapshot = store.getAllFlags();
      snapshot.f.enabled = false;
      expect(store.isEnabled("f")).toBe(true);
    });
  });

  describe("remote flag updates", () => {
    it("refreshFromRemote replaces the flags with the remote source's response", async () => {
      const remote: RemoteFlagSource = {
        fetchFlags: async () => ({ remoteFlag: { enabled: true } }),
      };
      const store = new FeatureFlagStore({ localFlag: { enabled: true } }, remote);
      await store.refreshFromRemote();
      expect(store.isEnabled("remoteFlag")).toBe(true);
      expect(store.isEnabled("localFlag")).toBe(false);
    });

    it("is a no-op when no remote source is configured", async () => {
      const store = createFeatureFlagStore({ f: { enabled: true } });
      await store.refreshFromRemote();
      expect(store.isEnabled("f")).toBe(true);
    });
  });
});
