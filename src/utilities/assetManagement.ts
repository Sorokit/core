import { AccountSetAsfFlags, AccountSetTfFlags, TrustSetFlags } from 'xrpl';
import type { Client, Payment, TrustSet, AccountSet, SignerListSet } from 'xrpl';

import { createAsset } from './assetCreation';
import { TrustlineManager } from './trustlineManager';
import { DataEntryManager } from './dataEntryManager';
import { AssetRegistry } from './assetRegistry';

/**
 * Configuration for setting up an issuer account for an issued asset.
 */
export interface IssuerSetupOptions {
  /** The issuer account address. */
  issuerAddress: string;
  /** Whether to enable the default ripple flag on the issuer. */
  defaultRipple?: boolean;
  /** Whether to require authorization for trustlines. */
  requireAuthorization?: boolean;
  /** Whether to disallow incoming trustlines. */
  disallowIncomingTrustline?: boolean;
  /** Whether to freeze the asset globally. */
  globalFreeze?: boolean;
  /** Whether to enable deposit authorization. */
  depositAuth?: boolean;
  /** Optional signer list to configure multi-signing. */
  signers?: Array<{ account: string; weight: number }>;
  /** Quorum for the signer list, if signers are provided. */
  signerQuorum?: number;
}

/**
 * Options for creating a new issued asset.
 */
export interface IssuedAssetOptions {
  /** The issuer account address. */
  issuerAddress: string;
  /** The currency code of the asset (3-40 chars). */
  currency: string;
  /** The total supply to issue (as a string to preserve precision). */
  totalSupply: string;
  /** Optional metadata to store via data entries. */
  metadata?: Record<string, string>;
  /** Optional description for the asset. */
  description?: string;
  /** Optional policy settings for the asset. */
  policy?: AssetPolicy;
}

/**
 * Policy settings for an issued asset.
 */
export interface AssetPolicy {
  /** Whether transfers are enabled. */
  transferable?: boolean;
  /** Whether the asset can be burned. */
  burnable?: boolean;
  /** Whether the issuer can freeze balances. */
  freezable?: boolean;
  /** Whether trustlines require authorization. */
  requireAuthorization?: boolean;
}

/**
 * Options for creating a trustline for a holder.
 */
export interface HolderTrustlineOptions {
  /** The holder account address. */
  holderAddress: string;
  /** The issuer account address. */
  issuerAddress: string;
  /** The currency code of the asset. */
  currency: string;
  /** Optional trustline limit. */
  limit?: string;
  /** Optional quality in. */
  qualityIn?: number;
  /** Optional quality out. */
  qualityOut?: number;
  /** Whether the trustline is authorized by the issuer. */
  authorized?: boolean;
}

/**
 * Options for burning asset tokens.
 */
export interface BurnAssetOptions {
  /** The account address holding the tokens to burn. */
  holderAddress: string;
  /** The issuer account address. */
  issuerAddress: string;
  /** The currency code of the asset. */
  currency: string;
  /** The amount to burn. */
  amount: string;
}

/**
 * Options for updating asset metadata.
 */
export interface UpdateMetadataOptions {
  /** The issuer account address. */
  issuerAddress: string;
  /** The currency code of the asset. */
  currency: string;
  /** Metadata entries to set or update. */
  metadata: Record<string, string>;
}

/**
 * Options for updating asset policy.
 */
export interface UpdatePolicyOptions {
  /** The issuer account address. */
  issuerAddress: string;
  /** The currency code of the asset. */
  currency: string;
  /** The new policy settings. */
  policy: AssetPolicy;
}

/**
 * Result of an asset lifecycle operation.
 */
export interface AssetOperationResult {
  /** Whether the operation succeeded. */
  success: boolean;
  /** The transaction hash, if available. */
  txHash?: string;
  /** The engine result code, if available. */
  resultCode?: string;
  /** Optional error message. */
  error?: string;
}

/**
 * Metadata key prefix used for storing asset metadata via data entries.
 */
const METADATA_PREFIX = 'asset_meta_';

/**
 * Metadata key prefix used for storing asset policy via data entries.
 */
const POLICY_PREFIX = 'asset_policy_';

/**
 * Helper class for managing the lifecycle of issued assets on the XRP Ledger.
 *
 * Composes existing asset creation, trustline management, data entry, and
 * asset registry helpers to provide a cohesive API for issuing, burning,
 * and managing custom tokens.
 */
export class AssetManagement {
  private readonly client: Client;
  private readonly trustlineManager: TrustlineManager;
  private readonly dataEntryManager: DataEntryManager;
  private readonly assetRegistry: AssetRegistry;

  constructor(client: Client) {
    this.client = client;
    this.trustlineManager = new TrustlineManager(client);
    this.dataEntryManager = new DataEntryManager(client);
    this.assetRegistry = new AssetRegistry(client);
  }

  /**
   * Set up an issuer account with the required flags and optional signers.
   *
   * @param options - Issuer setup configuration.
   * @returns The result of the setup operation.
   */
  async setupIssuer(options: IssuerSetupOptions): Promise<AssetOperationResult> {
    const {
      issuerAddress,
      defaultRipple = true,
      requireAuthorization = false,
      disallowIncomingTrustline = false,
      globalFreeze = false,
      depositAuth = false,
      signers,
      signerQuorum,
    } = options;

    try {
      const setFlags: AccountSetAsfFlags[] = [];

      if (defaultRipple) {
        setFlags.push(AccountSetAsfFlags.asfDefaultRipple);
      }
      if (requireAuthorization) {
        setFlags.push(AccountSetAsfFlags.asfRequireAuth);
      }
      if (disallowIncomingTrustline) {
        setFlags.push(AccountSetAsfFlags.asfDisallowIncomingTrustline);
      }
      if (globalFreeze) {
        setFlags.push(AccountSetAsfFlags.asfGlobalFreeze);
      }
      if (depositAuth) {
        setFlags.push(AccountSetAsfFlags.asfDepositAuth);
      }

      let lastTxHash: string | undefined;
      let lastResultCode: string | undefined;

      if (setFlags.length > 0) {
        const accountSetTx: AccountSet = {
          TransactionType: 'AccountSet',
          Account: issuerAddress,
          SetFlag: setFlags[0],
        };

        // AccountSet only supports a single SetFlag per transaction, so
        // apply additional flags in subsequent transactions.
        const prepared = await this.client.autofill(accountSetTx);
        const signed = await this.client.submitAndWait(prepared);
        lastTxHash = signed.result.hash;
        lastResultCode = this.extractResultCode(signed);

        for (let i = 1; i < setFlags.length; i += 1) {
          const extraTx: AccountSet = {
            TransactionType: 'AccountSet',
            Account: issuerAddress,
            SetFlag: setFlags[i],
          };
          const extraPrepared = await this.client.autofill(extraTx);
          const extraSigned = await this.client.submitAndWait(extraPrepared);
          lastTxHash = extraSigned.result.hash;
          lastResultCode = this.extractResultCode(extraSigned);
        }
      }

      if (signers && signers.length > 0) {
        const signerListTx: SignerListSet = {
          TransactionType: 'SignerListSet',
          Account: issuerAddress,
          SignerQuorum: signerQuorum ?? Math.ceil((signers.length * 2) / 3),
          SignerEntries: signers.map((s) => ({
            SignerEntry: {
              Account: s.account,
              SignerWeight: s.weight,
            },
          })),
        };
        const preparedSigner = await this.client.autofill(signerListTx);
        const signedSigner = await this.client.submitAndWait(preparedSigner);
        lastTxHash = signedSigner.result.hash;
        lastResultCode = this.extractResultCode(signedSigner);
      }

      return {
        success: true,
        txHash: lastTxHash,
        resultCode: lastResultCode,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Create a new issued asset, optionally storing metadata and policy.
   *
   * @param options - Issued asset configuration.
   * @returns The result of the creation operation.
   */
  async createIssuedAsset(options: IssuedAssetOptions): Promise<AssetOperationResult> {
    const { issuerAddress, currency, totalSupply, metadata, description, policy } = options;

    try {
      const assetResult = await createAsset(this.client, {
        issuerAddress,
        currency,
        totalSupply,
      });

      if (!assetResult.success) {
        return {
          success: false,
          error: assetResult.error ?? 'Failed to create asset',
        };
      }

      const metadataToStore: Record<string, string> = {
        ...(metadata ?? {}),
      };

      if (description) {
        metadataToStore.description = description;
      }
      metadataToStore.currency = currency;
      metadataToStore.totalSupply = totalSupply;
      metadataToStore.createdAt = new Date().toISOString();

      if (Object.keys(metadataToStore).length > 0) {
        await this.storeMetadata(issuerAddress, currency, metadataToStore);
      }

      if (policy) {
        await this.storePolicy(issuerAddress, currency, policy);
      }

      await this.assetRegistry.registerAsset({
        issuerAddress,
        currency,
        totalSupply,
        metadata: metadataToStore,
        policy,
      });

      return {
        success: true,
        txHash: assetResult.txHash,
        resultCode: assetResult.resultCode,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Create a trustline for a holder to receive an issued asset.
   *
   * @param options - Trustline configuration.
   * @returns The result of the trustline creation.
   */
  async createHolderTrustline(options: HolderTrustlineOptions): Promise<AssetOperationResult> {
    const {
      holderAddress,
      issuerAddress,
      currency,
      limit = '1000000000',
      qualityIn,
      qualityOut,
      authorized = false,
    } = options;

    try {
      const trustSetTx: TrustSet = {
        TransactionType: 'TrustSet',
        Account: holderAddress,
        LimitAmount: {
          currency,
          issuer: issuerAddress,
          value: limit,
        },
      };

      if (qualityIn !== undefined || qualityOut !== undefined) {
        trustSetTx.QualityIn = qualityIn;
        trustSetTx.QualityOut = qualityOut;
      }

      if (authorized) {
        trustSetTx.Flags = TrustSetFlags.tfSetfAuth;
      }

      const prepared = await this.client.autofill(trustSetTx);
      const signed = await this.client.submitAndWait(prepared);

      return {
        success: true,
        txHash: signed.result.hash,
        resultCode: this.extractResultCode(signed),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Authorize a holder's trustline (when the issuer requires authorization).
   *
   * @param holderAddress - The holder account address.
   * @param issuerAddress - The issuer account address.
   * @param currency - The currency code of the asset.
   * @returns The result of the authorization.
   */
  async authorizeTrustline(
    holderAddress: string,
    issuerAddress: string,
    currency: string,
  ): Promise<AssetOperationResult> {
    try {
      const result = await this.trustlineManager.setTrustlineFlags({
        account: issuerAddress,
        counterparty: holderAddress,
        currency,
        flags: { authorized: true },
      });

      return {
        success: result.success,
        txHash: result.txHash,
        resultCode: result.resultCode,
        error: result.error,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Burn (retire) asset tokens held by an account.
   *
   * Burning is performed by sending the tokens back to the issuer account.
   *
   * @param options - Burn configuration.
   * @returns The result of the burn operation.
   */
  async burnAsset(options: BurnAssetOptions): Promise<AssetOperationResult> {
    const { holderAddress, issuerAddress, currency, amount } = options;

    try {
      const paymentTx: Payment = {
        TransactionType: 'Payment',
        Account: holderAddress,
        Destination: issuerAddress,
        Amount: {
          currency,
          issuer: issuerAddress,
          value: amount,
        },
      };

      const prepared = await this.client.autofill(paymentTx);
      const signed = await this.client.submitAndWait(prepared);

      return {
        success: true,
        txHash: signed.result.hash,
        resultCode: this.extractResultCode(signed),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Update the metadata for an issued asset via data entries.
   *
   * @param options - Metadata update configuration.
   * @returns The result of the update.
   */
  async updateMetadata(options: UpdateMetadataOptions): Promise<AssetOperationResult> {
    const { issuerAddress, currency, metadata } = options;

    try {
      const result = await this.storeMetadata(issuerAddress, currency, metadata);
      await this.assetRegistry.updateAssetMetadata(issuerAddress, currency, metadata);

      return result;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Update the policy for an issued asset via data entries.
   *
   * @param options - Policy update configuration.
   * @returns The result of the update.
   */
  async updatePolicy(options: UpdatePolicyOptions): Promise<AssetOperationResult> {
    const { issuerAddress, currency, policy } = options;

    try {
      const result = await this.storePolicy(issuerAddress, currency, policy);
      await this.assetRegistry.updateAssetPolicy(issuerAddress, currency, policy);

      return result;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Retrieve the metadata for an issued asset.
   *
   * @param issuerAddress - The issuer account address.
   * @param currency - The currency code of the asset.
   * @returns The stored metadata entries.
   */
  async getMetadata(
    issuerAddress: string,
    currency: string,
  ): Promise<Record<string, string>> {
    const prefix = `${METADATA_PREFIX}${currency}_`;
    const entries = await this.dataEntryManager.getDataEntries(issuerAddress, prefix);
    const metadata: Record<string, string> = {};

    for (const entry of entries) {
      const key = entry.key.slice(prefix.length);
      metadata[key] = entry.value;
    }

    return metadata;
  }

  /**
   * Retrieve the policy for an issued asset.
   *
   * @param issuerAddress - The issuer account address.
   * @param currency - The currency code of the asset.
   * @returns The stored policy, or undefined if none is set.
   */
  async getPolicy(
    issuerAddress: string,
    currency: string,
  ): Promise<AssetPolicy | undefined> {
    const prefix = `${POLICY_PREFIX}${currency}_`;
    const entries = await this.dataEntryManager.getDataEntries(issuerAddress, prefix);

    if (entries.length === 0) {
      return undefined;
    }

    const policy: AssetPolicy = {};
    for (const entry of entries) {
      const key = entry.key.slice(prefix.length);
      const value = entry.value === 'true';
      switch (key) {
        case 'transferable':
          policy.transferable = value;
          break;
        case 'burnable':
          policy.burnable = value;
          break;
        case 'freezable':
          policy.freezable = value;
          break;
        case 'requireAuthorization':
          policy.requireAuthorization = value;
          break;
        default:
          break;
      }
    }

    return policy;
  }

  /**
   * Store metadata entries for an asset using data entries.
   */
  private async storeMetadata(
    issuerAddress: string,
    currency: string,
    metadata: Record<string, string>,
  ): Promise<AssetOperationResult> {
    let lastTxHash: string | undefined;
    let lastResultCode: string | undefined;

    for (const [key, value] of Object.entries(metadata)) {
      const dataKey = `${METADATA_PREFIX}${currency}_${key}`;
      const result = await this.dataEntryManager.setDataEntry({
        account: issuerAddress,
        key: dataKey,
        value,
      });

      if (!result.success) {
        return {
          success: false,
          error: result.error ?? `Failed to store metadata key: ${key}`,
        };
      }

      lastTxHash = result.txHash;
      lastResultCode = result.resultCode;
    }

    return {
      success: true,
      txHash: lastTxHash,
      resultCode: lastResultCode,
    };
  }

  /**
   * Store policy entries for an asset using data entries.
   */
  private async storePolicy(
    issuerAddress: string,
    currency: string,
    policy: AssetPolicy,
  ): Promise<AssetOperationResult> {
    let lastTxHash: string | undefined;
    let lastResultCode: string | undefined;

    for (const [key, value] of Object.entries(policy)) {
      if (value === undefined) {
        continue;
      }
      const dataKey = `${POLICY_PREFIX}${currency}_${key}`;
      const result = await this.dataEntryManager.setDataEntry({
        account: issuerAddress,
        key: dataKey,
        value: String(value),
      });

      if (!result.success) {
        return {
          success: false,
          error: result.error ?? `Failed to store policy key: ${key}`,
        };
      }

      lastTxHash = result.txHash;
      lastResultCode = result.resultCode;
    }

    return {
      success: true,
      txHash: lastTxHash,
      resultCode: lastResultCode,
    };
  }

  /**
   * Extract the engine result code from a submitAndWait response.
   */
  private extractResultCode(response: {
    result: { meta?: { TransactionResult?: string } };
  }): string | undefined {
    return response.result.meta?.TransactionResult;
  }
}

/**
 * Convenience factory for creating an AssetManagement helper.
 *
 * @param client - The XRPL client instance.
 * @returns A new AssetManagement instance.
 */
export function createAssetManagement(client: Client): AssetManagement {
  return new AssetManagement(client);
}

export default AssetManagement;