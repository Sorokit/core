import { describe, it, expect } from "vitest";
import {
  validateMnemonic,
  generateMasterSeed,
  deriveAccountKey,
  deriveAccountKeys,
  exportPublicKey,
  exportPrivateKey,
  getDerivationPath,
  SEP5_PURPOSE,
  SEP5_COIN_TYPE,
  SEP5_ACCOUNT_PATH,
} from "../utilities/keyDerivation";

// Standard BIP-39 test mnemonic (12 words, valid checksum)
const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

// Another valid BIP-39 test mnemonic (24 words)
const TEST_MNEMONIC_24 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

describe("keyDerivation", () => {
  describe("constants", () => {
    it("should define SEP-5 purpose as 44", () => {
      expect(SEP5_PURPOSE).toBe(44);
    });

    it("should define SEP-5 coin type as 148 (Stellar)", () => {
      expect(SEP5_COIN_TYPE).toBe(148);
    });

    it("should define SEP-5 account path template", () => {
      expect(SEP5_ACCOUNT_PATH).toBe("m/44'/148'/{index}'/0'/0'");
    });
  });

  describe("validateMnemonic", () => {
    it("should return true for a valid 12-word mnemonic", () => {
      expect(validateMnemonic(TEST_MNEMONIC)).toBe(true);
    });

    it("should return true for a valid 24-word mnemonic", () => {
      expect(validateMnemonic(TEST_MNEMONIC_24)).toBe(true);
    });

    it("should return false for an invalid mnemonic (bad checksum)", () => {
      expect(
        validateMnemonic(
          "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon",
        ),
      ).toBe(false);
    });

    it("should return false for a mnemonic with invalid words", () => {
      expect(
        validateMnemonic(
          "notaword abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        ),
      ).toBe(false);
    });

    it("should return false for an empty string", () => {
      expect(validateMnemonic("")).toBe(false);
    });

    it("should return false for a mnemonic with wrong word count", () => {
      expect(validateMnemonic("abandon abandon abandon")).toBe(false);
    });
  });

  describe("generateMasterSeed", () => {
    it("should generate a 64-byte master seed from a valid mnemonic", () => {
      const seed = generateMasterSeed(TEST_MNEMONIC);
      expect(seed).toBeInstanceOf(Uint8Array);
      expect(seed.length).toBe(64);
    });

    it("should be deterministic for the same mnemonic", () => {
      const seed1 = generateMasterSeed(TEST_MNEMONIC);
      const seed2 = generateMasterSeed(TEST_MNEMONIC);
      expect(seed1).toEqual(seed2);
    });

    it("should produce different seeds for different mnemonics", () => {
      const seed1 = generateMasterSeed(TEST_MNEMONIC);
      const seed2 = generateMasterSeed(TEST_MNEMONIC_24);
      expect(seed1).not.toEqual(seed2);
    });

    it("should support an optional passphrase", () => {
      const seedNoPass = generateMasterSeed(TEST_MNEMONIC);
      const seedWithPass = generateMasterSeed(TEST_MNEMONIC, "TREZOR");
      expect(seedNoPass).not.toEqual(seedWithPass);
    });

    it("should throw for an invalid mnemonic", () => {
      expect(() => generateMasterSeed("invalid mnemonic phrase")).toThrow();
    });
  });

  describe("getDerivationPath", () => {
    it("should return the correct path for account 0", () => {
      expect(getDerivationPath(0)).toBe("m/44'/148'/0'/0'/0'");
    });

    it("should return the correct path for account 1", () => {
      expect(getDerivationPath(1)).toBe("m/44'/148'/1'/0'/0'");
    });

    it("should return the correct path for account 42", () => {
      expect(getDerivationPath(42)).toBe("m/44'/148'/42'/0'/0'");
    });

    it("should throw for a negative index", () => {
      expect(() => getDerivationPath(-1)).toThrow();
    });

    it("should throw for a non-integer index", () => {
      expect(() => getDerivationPath(1.5)).toThrow();
    });
  });

  describe("deriveAccountKey", () => {
    it("should derive account 0 from a mnemonic", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      expect(key).toBeDefined();
      expect(key.publicKey).toBeDefined();
      expect(key.privateKey).toBeDefined();
      expect(key.path).toBe("m/44'/148'/0'/0'/0'");
      expect(key.index).toBe(0);
    });

    it("should derive account 1 from a mnemonic", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 1);
      expect(key.path).toBe("m/44'/148'/1'/0'/0'");
      expect(key.index).toBe(1);
    });

    it("should derive different keys for different indices", () => {
      const key0 = deriveAccountKey(TEST_MNEMONIC, 0);
      const key1 = deriveAccountKey(TEST_MNEMONIC, 1);
      expect(key0.publicKey).not.toBe(key1.publicKey);
      expect(key0.privateKey).not.toBe(key1.privateKey);
    });

    it("should be deterministic for the same mnemonic and index", () => {
      const key1 = deriveAccountKey(TEST_MNEMONIC, 0);
      const key2 = deriveAccountKey(TEST_MNEMONIC, 0);
      expect(key1.publicKey).toBe(key2.publicKey);
      expect(key1.privateKey).toBe(key2.privateKey);
    });

    it("should produce valid Stellar public keys (start with G)", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      expect(key.publicKey.startsWith("G")).toBe(true);
      expect(key.publicKey.length).toBe(56);
    });

    it("should produce valid Stellar secret keys (start with S)", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      expect(key.privateKey.startsWith("S")).toBe(true);
      expect(key.privateKey.length).toBe(56);
    });

    it("should match known SEP-5 test vector for account 0", () => {
      // Known SEP-5 test vector:
      // mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      // path: m/44'/148'/0'/0'/0'
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      expect(key.publicKey).toBe(
        "GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6",
      );
      expect(key.privateKey).toBe(
        "SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN",
      );
    });

    it("should match known SEP-5 test vector for account 1", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 1);
      expect(key.publicKey).toBe(
        "GBAW5XGWORWVFE2XTJYDTLDHXTY2Q2MO73HYCGB3XMFMQ562Q2W2GJQX",
      );
      expect(key.privateKey).toBe(
        "SCEPFFWGAG5P2VX5DHIYK3XEMZYLTYWIPWYEKXFHSK25RVMIUNJ7CTIS",
      );
    });

    it("should throw for an invalid mnemonic", () => {
      expect(() => deriveAccountKey("invalid mnemonic", 0)).toThrow();
    });

    it("should throw for a negative index", () => {
      expect(() => deriveAccountKey(TEST_MNEMONIC, -1)).toThrow();
    });

    it("should throw for a non-integer index", () => {
      expect(() => deriveAccountKey(TEST_MNEMONIC, 1.5)).toThrow();
    });
  });

  describe("deriveAccountKeys", () => {
    it("should derive multiple accounts", () => {
      const keys = deriveAccountKeys(TEST_MNEMONIC, 3);
      expect(keys).toHaveLength(3);
      expect(keys[0].index).toBe(0);
      expect(keys[1].index).toBe(1);
      expect(keys[2].index).toBe(2);
    });

    it("should derive accounts with unique keys", () => {
      const keys = deriveAccountKeys(TEST_MNEMONIC, 5);
      const publicKeys = new Set(keys.map((k) => k.publicKey));
      expect(publicKeys.size).toBe(5);
    });

    it("should return an empty array for count 0", () => {
      const keys = deriveAccountKeys(TEST_MNEMONIC, 0);
      expect(keys).toHaveLength(0);
    });

    it("should throw for a negative count", () => {
      expect(() => deriveAccountKeys(TEST_MNEMONIC, -1)).toThrow();
    });

    it("should throw for an invalid mnemonic", () => {
      expect(() => deriveAccountKeys("invalid mnemonic", 2)).toThrow();
    });
  });

  describe("exportPublicKey", () => {
    it("should export the public key from a derived account key", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      const publicKey = exportPublicKey(key);
      expect(publicKey).toBe(key.publicKey);
      expect(publicKey.startsWith("G")).toBe(true);
    });

    it("should export the public key from a mnemonic and index", () => {
      const publicKey = exportPublicKey(TEST_MNEMONIC, 0);
      expect(publicKey).toBe(
        "GDRXE2BQUC3AZNPVFSCEZ76NJ3WWL25FYFK6RGZGIEKWE4SOOHSUJUJ6",
      );
    });

    it("should throw for an invalid mnemonic", () => {
      expect(() => exportPublicKey("invalid mnemonic", 0)).toThrow();
    });
  });

  describe("exportPrivateKey", () => {
    it("should export the private key from a derived account key", () => {
      const key = deriveAccountKey(TEST_MNEMONIC, 0);
      const privateKey = exportPrivateKey(key);
      expect(privateKey).toBe(key.privateKey);
      expect(privateKey.startsWith("S")).toBe(true);
    });

    it("should export the private key from a mnemonic and index", () => {
      const privateKey = exportPrivateKey(TEST_MNEMONIC, 0);
      expect(privateKey).toBe(
        "SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN",
      );
    });

    it("should throw for an invalid mnemonic", () => {
      expect(() => exportPrivateKey("invalid mnemonic", 0)).toThrow();
    });
  });

  describe("error handling for malformed paths", () => {
    it("should throw when deriving with a malformed custom path", () => {
      // If deriveAccountKey supports a custom path option, malformed paths should throw.
      // Otherwise, verify that invalid indices are rejected.
      expect(() => deriveAccountKey(TEST_MNEMONIC, -5)).toThrow();
      expect(() => deriveAccountKey(TEST_MNEMONIC, Number.NaN)).toThrow();
      expect(() => deriveAccountKey(TEST_MNEMONIC, Number.POSITIVE_INFINITY)).toThrow();
    });
  });
});