import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { createHmac } from "crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { SorokitResult, ok, err } from "../shared/result";

/**
 * SEP-5 defines BIP-32 key derivation for Stellar.
 * Derivation path: m/44'/148'/{account}'/0'/0'
 */

const HARDENED_OFFSET = 0x80000000;
const STELLAR_COIN_TYPE = 148;
const PURPOSE = 44;

export interface DerivedKey {
  /** Account index used for derivation */
  index: number;
  /** Derivation path, e.g. m/44'/148'/0'/0'/0' */
  path: string;
  /** Stellar public key (G...) */
  publicKey: string;
  /** Stellar secret key (S...) */
  secretKey: string;
  /** Keypair for signing */
  keypair: Keypair;
}

export interface ExportedKeys {
  publicKey: string;
  secretKey: string;
}

/**
 * Convert a BIP-39 mnemonic phrase to a 64-byte seed.
 */
export function mnemonicToMasterSeed(
  mnemonic: string,
  passphrase = ""
): SorokitResult<Buffer> {
  const normalized = mnemonic.trim().replace(/\s+/g, " ");
  if (!normalized) {
    return err(new Error("Mnemonic phrase is required"));
  }
  if (!validateMnemonic(normalized, wordlist)) {
    return err(new Error("Invalid BIP-39 mnemonic phrase"));
  }
  try {
    const seed = mnemonicToSeedSync(normalized, passphrase);
    return ok(Buffer.from(seed));
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * Derive a child key from a parent key using hardened BIP-32 derivation.
 */
function deriveHardened(parentKey: Buffer, parentChainCode: Buffer, index: number): {
  key: Buffer;
  chainCode: Buffer;
} {
  const data = Buffer.alloc(37);
  parentKey.copy(data, 0);
  data.writeUInt32BE(index + HARDENED_OFFSET, 33);

  const hmac = createHmac("sha512", parentChainCode);
  hmac.update(data);
  const I = hmac.digest();

  const key = I.subarray(0, 32);
  const chainCode = I.subarray(32, 64);
  return { key: Buffer.from(key), chainCode: Buffer.from(chainCode) };
}

/**
 * Derive a master key and chain code from a seed.
 */
function masterKeyFromSeed(seed: Buffer): { key: Buffer; chainCode: Buffer } {
  const hmac = createHmac("sha512", Buffer.from("Bitcoin seed", "utf8"));
  hmac.update(seed);
  const I = hmac.digest();
  return {
    key: Buffer.from(I.subarray(0, 32)),
    chainCode: Buffer.from(I.subarray(32, 64)),
  };
}

/**
 * Build the SEP-5 derivation path for a given account index.
 */
export function getDerivationPath(accountIndex = 0): string {
  return `m/${PURPOSE}'/${STELLAR_COIN_TYPE}'/${accountIndex}'/0'/0'`;
}

/**
 * Derive a Stellar keypair from a master seed at the given account index.
 */
export function deriveAccountFromSeed(
  seed: Buffer,
  accountIndex = 0
): SorokitResult<DerivedKey> {
  if (!Buffer.isBuffer(seed) || seed.length !== 64) {
    return err(new Error("Master seed must be a 64-byte Buffer"));
  }
  if (!Number.isInteger(accountIndex) || accountIndex < 0) {
    return err(new Error("Account index must be a non-negative integer"));
  }

  try {
    let { key, chainCode } = masterKeyFromSeed(seed);

    const path = [
      PURPOSE,
      STELLAR_COIN_TYPE,
      accountIndex,
      0,
      0,
    ];

    for (const index of path) {
      const derived = deriveHardened(key, chainCode, index);
      key = derived.key;
      chainCode = derived.chainCode;
    }

    const keypair = Keypair.fromRawEd25519Seed(key);
    return ok({
      index: accountIndex,
      path: getDerivationPath(accountIndex),
      publicKey: keypair.publicKey(),
      secretKey: keypair.secret(),
      keypair,
    });
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * Derive a Stellar keypair from a BIP-39 mnemonic phrase at the given account index.
 */
export function deriveAccountFromMnemonic(
  mnemonic: string,
  accountIndex = 0,
  passphrase = ""
): SorokitResult<DerivedKey> {
  const seedResult = mnemonicToMasterSeed(mnemonic, passphrase);
  if (!seedResult.ok) {
    return seedResult;
  }
  return deriveAccountFromSeed(seedResult.value, accountIndex);
}

/**
 * Export the public key for display.
 */
export function exportPublicKey(derived: DerivedKey): SorokitResult<string> {
  if (!derived || !derived.publicKey) {
    return err(new Error("Derived key is required"));
  }
  if (!StrKey.isValidEd25519PublicKey(derived.publicKey)) {
    return err(new Error("Invalid Stellar public key"));
  }
  return ok(derived.publicKey);
}

/**
 * Export the private (secret) key for signing.
 */
export function exportPrivateKey(derived: DerivedKey): SorokitResult<string> {
  if (!derived || !derived.secretKey) {
    return err(new Error("Derived key is required"));
  }
  if (!StrKey.isValidEd25519SecretSeed(derived.secretKey)) {
    return err(new Error("Invalid Stellar secret key"));
  }
  return ok(derived.secretKey);
}

/**
 * Export both public and private keys.
 */
export function exportKeys(derived: DerivedKey): SorokitResult<ExportedKeys> {
  const pub = exportPublicKey(derived);
  if (!pub.ok) return pub;
  const priv = exportPrivateKey(derived);
  if (!priv.ok) return priv;
  return ok({ publicKey: pub.value, secretKey: priv.value });
}