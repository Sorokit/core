import { describe, it, expect } from "vitest";
import {
  compareVersions,
  checkPeerDependencyVersion,
  checkAllPeerDependencies,
  detectInstalledVersion,
  PEER_DEPENDENCY_REQUIREMENTS,
  type PeerDependencyRequirement,
} from "../shared/versionCheck";

const stellarSdkRequirement: PeerDependencyRequirement =
  PEER_DEPENDENCY_REQUIREMENTS["@stellar/stellar-sdk"];

describe("shared/versionCheck", () => {
  describe("compareVersions", () => {
    it("detects greater, lesser, and equal versions", () => {
      expect(compareVersions("13.3.1", "13.3.0")).toBe(1);
      expect(compareVersions("13.2.9", "13.3.0")).toBe(-1);
      expect(compareVersions("13.3.0", "13.3.0")).toBe(0);
    });

    it("compares across differing segment counts", () => {
      expect(compareVersions("13.3", "13.3.0")).toBe(0);
      expect(compareVersions("14", "13.3.0")).toBe(1);
    });

    it("tolerates a leading 'v' and pre-release/build suffixes", () => {
      expect(compareVersions("v13.3.0", "13.3.0")).toBe(0);
      expect(compareVersions("13.3.0-beta.1", "13.2.9")).toBe(1);
    });
  });

  describe("checkPeerDependencyVersion", () => {
    it("reports compatible when the installed version matches the minimum exactly", () => {
      const result = checkPeerDependencyVersion(stellarSdkRequirement, "13.3.0");
      expect(result.isCompatible).toBe(true);
      expect(result.warning).toBeUndefined();
    });

    it("warns and reports incompatible when the installed version is below the minimum", () => {
      const result = checkPeerDependencyVersion(stellarSdkRequirement, "12.9.0");
      expect(result.isCompatible).toBe(false);
      expect(result.warning).toMatch(/below the minimum supported version/);
      expect(result.warning).toContain("13.3.0");
    });

    it("warns and reports incompatible when the installed version exceeds the maximum", () => {
      const result = checkPeerDependencyVersion(stellarSdkRequirement, "14.0.0");
      expect(result.isCompatible).toBe(false);
      expect(result.warning).toMatch(/newer than the maximum version/);
    });

    it("has no maximum for dependencies that don't specify one", () => {
      const result = checkPeerDependencyVersion(
        PEER_DEPENDENCY_REQUIREMENTS["@creit.tech/stellar-wallets-kit"],
        "99.0.0",
      );
      expect(result.isCompatible).toBe(true);
    });

    it("assumes compatible with a warning when the version can't be detected", () => {
      const result = checkPeerDependencyVersion(stellarSdkRequirement, null);
      expect(result.isCompatible).toBe(true);
      expect(result.installedVersion).toBeNull();
      expect(result.warning).toMatch(/Could not detect installed version/);
    });
  });

  describe("checkAllPeerDependencies", () => {
    it("returns one result per known peer dependency", () => {
      const results = checkAllPeerDependencies();
      const names = results.map((r) => r.name);
      expect(names).toContain("@stellar/stellar-sdk");
      expect(names).toContain("@creit.tech/stellar-wallets-kit");
      expect(names).toContain("@walletconnect/sign-client");
      expect(results).toHaveLength(Object.keys(PEER_DEPENDENCY_REQUIREMENTS).length);
    });

    it("supports checking an explicit subset", () => {
      const results = checkAllPeerDependencies({ "@stellar/stellar-sdk": stellarSdkRequirement });
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe("@stellar/stellar-sdk");
    });
  });

  describe("detectInstalledVersion", () => {
    it("returns null for a package that isn't installed", () => {
      expect(detectInstalledVersion("this-package-does-not-exist-anywhere")).toBeNull();
    });
  });
});
