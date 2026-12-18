import { Keypair, PublicKey, TransactionBuilder, Operation, Account, Transaction } from '@stellar/stellar-sdk';
import { SorokitResult, ok, err } from '../types/result';
import { SorokitError, SorokitErrorCode } from '../types/errors';
import { addSigner, removeSigner, setThresholds } from './signers';
import { rotateKey, getAccountSigners } from './keyRotation';
import { getAccount, submitTransaction } from './account';

/**
 * Configuration for guardian-based account recovery.
 */
export interface GuardianConfig {
  /** The account that will be recovered. */
  accountId: string;
  /** Public keys of the guardians that can approve recovery. */
  guardians: string[];
  /** Number of guardian approvals required to execute recovery. */
  threshold: number;
  /** Minimum time (in seconds) before a recovery can be executed after initiation. */
  timelockSeconds?: number;
  /** Optional network passphrase. */
  networkPassphrase?: string;
}

/**
 * A recovery request representing a multi-step recovery workflow.
 */
export interface RecoveryRequest {
  /** Unique identifier for the recovery request. */
  id: string;
  /** The account being recovered. */
  accountId: string;
  /** The new key that will replace the compromised key. */
  newKey: string;
  /** The guardian public keys that have approved this request. */
  approvals: string[];
  /** Unix timestamp (seconds) when the request was initiated. */
  initiatedAt: number;
  /** Unix timestamp (seconds) after which the request can be executed. */
  executableAt: number;
  /** Whether the request has been executed. */
  executed: boolean;
  /** Whether the request has been cancelled. */
  cancelled: boolean;
}

/**
 * Result of configuring guardians on an account.
 */
export interface GuardianSetupResult {
  accountId: string;
  guardians: string[];
  threshold: number;
  timelockSeconds: number;
}

/**
 * Result of building a recovery transaction.
 */
export interface RecoveryTransactionResult {
  transaction: Transaction;
  request: RecoveryRequest;
}

const DEFAULT_TIMELOCK_SECONDS = 0;

/**
 * Generates a deterministic recovery request ID from account and new key.
 */
function generateRecoveryId(accountId: string, newKey: string, initiatedAt: number): string {
  return `recovery-${accountId}-${newKey}-${initiatedAt}`;
}

/**
 * Validates a guardian configuration.
 */
function validateGuardianConfig(config: GuardianConfig): SorokitResult<true> {
  if (!config.accountId) {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, 'accountId is required'));
  }
  if (!config.guardians || config.guardians.length === 0) {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, 'At least one guardian is required'));
  }
  if (config.threshold < 1 || config.threshold > config.guardians.length) {
    return err(
      new SorokitError(
        SorokitErrorCode.INVALID_INPUT,
        `threshold must be between 1 and ${config.guardians.length}`
      )
    );
  }
  if (config.timelockSeconds !== undefined && config.timelockSeconds < 0) {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, 'timelockSeconds cannot be negative'));
  }
  for (const guardian of config.guardians) {
    try {
      PublicKey.fromString(guardian);
    } catch {
      return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, `Invalid guardian public key: ${guardian}`));
    }
  }
  return ok(true);
}

/**
 * Configures guardian signers on an account for recovery purposes.
 *
 * Adds each guardian as a signer with weight 1 and sets the account's
 * master weight and thresholds so that guardian approval is required
 * for recovery operations.
 */
export async function setupGuardians(
  config: GuardianConfig,
  sourceKeypair: Keypair
): Promise<SorokitResult<GuardianSetupResult>> {
  const validation = validateGuardianConfig(config);
  if (!validation.ok) {
    return validation;
  }

  const timelockSeconds = config.timelockSeconds ?? DEFAULT_TIMELOCK_SECONDS;

  try {
    // Add each guardian as a signer on the account.
    for (const guardian of config.guardians) {
      const addResult = await addSigner({
        accountId: config.accountId,
        signer: guardian,
        weight: 1,
        sourceKeypair,
        networkPassphrase: config.networkPassphrase,
      });
      if (!addResult.ok) {
        return addResult;
      }
    }

    // Set thresholds so that guardian threshold is required for high/medium operations.
    const thresholdResult = await setThresholds({
      accountId: config.accountId,
      low: 1,
      medium: config.threshold,
      high: config.threshold,
      sourceKeypair,
      networkPassphrase: config.networkPassphrase,
    });
    if (!thresholdResult.ok) {
      return thresholdResult;
    }

    return ok({
      accountId: config.accountId,
      guardians: [...config.guardians],
      threshold: config.threshold,
      timelockSeconds,
    });
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to setup guardians: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

/**
 * Initiates a recovery request for an account.
 *
 * Creates a recovery request that must be approved by the configured
 * number of guardians before it can be executed.
 */
export function initiateRecovery(
  accountId: string,
  newKey: string,
  timelockSeconds: number = DEFAULT_TIMELOCK_SECONDS,
  now: number = Math.floor(Date.now() / 1000)
): SorokitResult<RecoveryRequest> {
  if (!accountId) {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, 'accountId is required'));
  }
  try {
    PublicKey.fromString(newKey);
  } catch {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, `Invalid new key: ${newKey}`));
  }
  if (timelockSeconds < 0) {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, 'timelockSeconds cannot be negative'));
  }

  const request: RecoveryRequest = {
    id: generateRecoveryId(accountId, newKey, now),
    accountId,
    newKey,
    approvals: [],
    initiatedAt: now,
    executableAt: now + timelockSeconds,
    executed: false,
    cancelled: false,
  };

  return ok(request);
}

/**
 * Adds a guardian approval to a recovery request.
 */
export function approveRecovery(
  request: RecoveryRequest,
  guardian: string
): SorokitResult<RecoveryRequest> {
  if (request.executed) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Recovery request already executed'));
  }
  if (request.cancelled) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Recovery request was cancelled'));
  }
  try {
    PublicKey.fromString(guardian);
  } catch {
    return err(new SorokitError(SorokitErrorCode.INVALID_INPUT, `Invalid guardian public key: ${guardian}`));
  }
  if (request.approvals.includes(guardian)) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Guardian has already approved this request'));
  }

  return ok({
    ...request,
    approvals: [...request.approvals, guardian],
  });
}

/**
 * Cancels a recovery request.
 */
export function cancelRecovery(request: RecoveryRequest): SorokitResult<RecoveryRequest> {
  if (request.executed) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Cannot cancel an executed recovery request'));
  }
  if (request.cancelled) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Recovery request already cancelled'));
  }
  return ok({
    ...request,
    cancelled: true,
  });
}

/**
 * Checks whether a recovery request is ready to be executed.
 */
export function isRecoveryReady(
  request: RecoveryRequest,
  threshold: number,
  now: number = Math.floor(Date.now() / 1000)
): SorokitResult<true> {
  if (request.executed) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Recovery request already executed'));
  }
  if (request.cancelled) {
    return err(new SorokitError(SorokitErrorCode.INVALID_STATE, 'Recovery request was cancelled'));
  }
  if (request.approvals.length < threshold) {
    return err(
      new SorokitError(
        SorokitErrorCode.INVALID_STATE,
        `Insufficient approvals: ${request.approvals.length}/${threshold}`
      )
    );
  }
  if (now < request.executableAt) {
    return err(
      new SorokitError(
        SorokitErrorCode.INVALID_STATE,
        `Timelock not elapsed: executable at ${request.executableAt}, now ${now}`
      )
    );
  }
  return ok(true);
}

/**
 * Builds a recovery transaction that rotates the account's key to the new key.
 *
 * The transaction uses SetOptions to add the new key as a signer and
 * remove the compromised key, requiring guardian approvals.
 */
export async function buildRecoveryTransaction(
  request: RecoveryRequest,
  threshold: number,
  sourceKeypair: Keypair,
  networkPassphrase?: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<SorokitResult<RecoveryTransactionResult>> {
  const ready = isRecoveryReady(request, threshold, now);
  if (!ready.ok) {
    return ready;
  }

  try {
    const accountResult = await getAccount(request.accountId, networkPassphrase);
    if (!accountResult.ok) {
      return accountResult;
    }
    const account = accountResult.value;

    const builder = new TransactionBuilder(account, {
      fee: '100',
      networkPassphrase: networkPassphrase ?? 'Test SDF Network ; September 2015',
    });

    // Add the new key as a signer with full weight.
    builder.addOperation(
      Operation.setOptions({
        signer: {
          ed25519PublicKey: request.newKey,
          weight: 1,
        },
      })
    );

    // Remove the compromised key if it is the source keypair.
    if (sourceKeypair.publicKey() !== request.newKey) {
      builder.addOperation(
        Operation.setOptions({
          signer: {
            ed25519PublicKey: sourceKeypair.publicKey(),
            weight: 0,
          },
        })
      );
    }

    // Set the master weight to 0 to disable the compromised key.
    builder.addOperation(
      Operation.setOptions({
        masterWeight: 0,
      })
    );

    const transaction = builder.setTimeout(180).build();

    return ok({
      transaction,
      request: {
        ...request,
        executed: true,
      },
    });
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to build recovery transaction: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

/**
 * Executes a recovery request by submitting the recovery transaction.
 */
export async function executeRecovery(
  request: RecoveryRequest,
  threshold: number,
  sourceKeypair: Keypair,
  networkPassphrase?: string,
  now: number = Math.floor(Date.now() / 1000)
): Promise<SorokitResult<RecoveryRequest>> {
  const buildResult = await buildRecoveryTransaction(
    request,
    threshold,
    sourceKeypair,
    networkPassphrase,
    now
  );
  if (!buildResult.ok) {
    return buildResult;
  }

  try {
    const submitResult = await submitTransaction(
      buildResult.value.transaction,
      networkPassphrase
    );
    if (!submitResult.ok) {
      return submitResult;
    }

    return ok({
      ...request,
      executed: true,
    });
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to execute recovery: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

/**
 * Rotates an account's key via SetOptions using guardian approval.
 *
 * This is a convenience wrapper that combines recovery initiation,
 * approval, and execution into a single flow.
 */
export async function rotateKeyViaGuardian(
  accountId: string,
  newKey: string,
  guardians: string[],
  threshold: number,
  sourceKeypair: Keypair,
  timelockSeconds: number = DEFAULT_TIMELOCK_SECONDS,
  networkPassphrase?: string
): Promise<SorokitResult<RecoveryRequest>> {
  const initResult = initiateRecovery(accountId, newKey, timelockSeconds);
  if (!initResult.ok) {
    return initResult;
  }

  let request = initResult.value;
  for (const guardian of guardians) {
    const approveResult = approveRecovery(request, guardian);
    if (!approveResult.ok) {
      return approveResult;
    }
    request = approveResult.value;
  }

  return executeRecovery(request, threshold, sourceKeypair, networkPassphrase);
}

/**
 * Retrieves the current guardians configured on an account.
 */
export async function getGuardians(
  accountId: string,
  networkPassphrase?: string
): Promise<SorokitResult<string[]>> {
  try {
    const signersResult = await getAccountSigners(accountId, networkPassphrase);
    if (!signersResult.ok) {
      return signersResult;
    }
    const guardians = signersResult.value
      .filter((signer) => signer.weight > 0)
      .map((signer) => signer.key);
    return ok(guardians);
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to get guardians: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

/**
 * Removes a guardian from an account.
 */
export async function removeGuardian(
  accountId: string,
  guardian: string,
  sourceKeypair: Keypair,
  networkPassphrase?: string
): Promise<SorokitResult<true>> {
  try {
    const removeResult = await removeSigner({
      accountId,
      signer: guardian,
      sourceKeypair,
      networkPassphrase,
    });
    if (!removeResult.ok) {
      return removeResult;
    }
    return ok(true);
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to remove guardian: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

/**
 * Performs a full key rotation using the keyRotation helper.
 */
export async function rotateCompromisedKey(
  accountId: string,
  newKey: string,
  sourceKeypair: Keypair,
  networkPassphrase?: string
): Promise<SorokitResult<true>> {
  try {
    const rotateResult = await rotateKey({
      accountId,
      newKey,
      sourceKeypair,
      networkPassphrase,
    });
    if (!rotateResult.ok) {
      return rotateResult;
    }
    return ok(true);
  } catch (error) {
    return err(
      new SorokitError(
        SorokitErrorCode.UNKNOWN,
        `Failed to rotate key: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}