import { Account } from '../models/account';
import { SetOptions } from '../models/transactions/setOptions';
import { Signer } from '../models/transactions/common';
import { ValidationError } from '../errors';

/**
 * Weight hierarchy levels for signer policies.
 */
export type SignerWeightLevel = 'master' | 'standard' | 'low';

/**
 * Signer weight configuration by hierarchy level.
 */
export interface SignerWeights {
  master: number;
  standard: number;
  low: number;
}

/**
 * Signer threshold configuration by hierarchy level.
 */
export interface SignerThresholds {
  master: number;
  standard: number;
  low: number;
}

/**
 * A signer policy definition describing weights and thresholds for an account.
 */
export interface SignerPolicy {
  /** Weights assigned to each signer hierarchy level. */
  weights: SignerWeights;
  /** Thresholds required for each hierarchy level. */
  thresholds: SignerThresholds;
  /** Optional description of the policy. */
  description?: string;
}

/**
 * Result of a policy validation.
 */
export interface PolicyValidationResult {
  valid: boolean;
  errors: string[];
}

/**
 * A detected conflict between a policy and existing account signers.
 */
export interface PolicyConflict {
  signer: Signer;
  reason: string;
  severity: 'error' | 'warning';
}

/**
 * Result of a lockout check.
 */
export interface LockoutCheckResult {
  safe: boolean;
  reason?: string;
  remainingWeight?: number;
  requiredThreshold?: number;
}

/**
 * A single entry in the signer policy history.
 */
export interface SignerPolicyHistoryEntry {
  timestamp: number;
  account: string;
  action: 'apply' | 'rotate' | 'remove' | 'validate';
  policy?: SignerPolicy;
  signers?: Signer[];
  description?: string;
}

/**
 * Default signer policy with a standard weight hierarchy.
 */
export const DEFAULT_SIGNER_POLICY: SignerPolicy = {
  weights: {
    master: 3,
    standard: 2,
    low: 1,
  },
  thresholds: {
    master: 3,
    standard: 2,
    low: 1,
  },
  description: 'Default signer policy',
};

/**
 * Validates a signer policy.
 *
 * Enforces:
 * - All weights and thresholds are non-negative integers.
 * - Weight hierarchy: master >= standard >= low.
 * - Threshold hierarchy: master >= standard >= low.
 * - Total weight >= master threshold (so the policy can be satisfied).
 */
export function validatePolicy(policy: SignerPolicy): PolicyValidationResult {
  const errors: string[] = [];

  if (!policy || !policy.weights || !policy.thresholds) {
    return { valid: false, errors: ['Policy must define weights and thresholds'] };
  }

  const { weights, thresholds } = policy;
  const weightLevels: SignerWeightLevel[] = ['master', 'standard', 'low'];

  for (const level of weightLevels) {
    const weight = weights[level];
    const threshold = thresholds[level];

    if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 0) {
      errors.push(`Weight for "${level}" must be a non-negative integer`);
    }
    if (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 0) {
      errors.push(`Threshold for "${level}" must be a non-negative integer`);
    }
  }

  if (weights.master < weights.standard) {
    errors.push('Master weight must be greater than or equal to standard weight');
  }
  if (weights.standard < weights.low) {
    errors.push('Standard weight must be greater than or equal to low weight');
  }

  if (thresholds.master < thresholds.standard) {
    errors.push('Master threshold must be greater than or equal to standard threshold');
  }
  if (thresholds.standard < thresholds.low) {
    errors.push('Standard threshold must be greater than or equal to low threshold');
  }

  const totalWeight = weights.master + weights.standard + weights.low;
  if (totalWeight < thresholds.master) {
    errors.push(
      `Total weight (${totalWeight}) must be greater than or equal to master threshold (${thresholds.master})`,
    );
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Detects conflicts between a signer policy and existing account signers.
 */
export function detectPolicyConflicts(
  policy: SignerPolicy,
  existingSigners: Signer[],
): PolicyConflict[] {
  const conflicts: PolicyConflict[] = [];

  if (!existingSigners || existingSigners.length === 0) {
    return conflicts;
  }

  const seenKeys = new Set<string>();
  let totalWeight = 0;

  for (const signer of existingSigners) {
    const key = `${signer.account}:${signer.signer.key}`;
    if (seenKeys.has(key)) {
      conflicts.push({
        signer,
        reason: 'Duplicate signer detected',
        severity: 'error',
      });
    }
    seenKeys.add(key);

    if (signer.signer.weight < 0) {
      conflicts.push({
        signer,
        reason: 'Signer weight cannot be negative',
        severity: 'error',
      });
    }

    if (signer.signer.weight > policy.weights.master) {
      conflicts.push({
        signer,
        reason: `Signer weight (${signer.signer.weight}) exceeds master weight (${policy.weights.master})`,
        severity: 'warning',
      });
    }

    totalWeight += signer.signer.weight;
  }

  if (totalWeight < policy.thresholds.master) {
    conflicts.push({
      signer: existingSigners[0],
      reason: `Total signer weight (${totalWeight}) is below master threshold (${policy.thresholds.master})`,
      severity: 'error',
    });
  }

  return conflicts;
}

/**
 * Ensures that applying the given signers will not lock out the account.
 *
 * At least one signer must retain sufficient weight to meet the master threshold.
 */
export function preventLockout(
  policy: SignerPolicy,
  resultingSigners: Signer[],
): LockoutCheckResult {
  const requiredThreshold = policy.thresholds.master;

  if (!resultingSigners || resultingSigners.length === 0) {
    return {
      safe: false,
      reason: 'No signers would remain after applying policy',
      remainingWeight: 0,
      requiredThreshold,
    };
  }

  const remainingWeight = resultingSigners.reduce(
    (sum, signer) => sum + (signer.signer.weight || 0),
    0,
  );

  if (remainingWeight < requiredThreshold) {
    return {
      safe: false,
      reason: `Remaining weight (${remainingWeight}) is below master threshold (${requiredThreshold})`,
      remainingWeight,
      requiredThreshold,
    };
  }

  const hasMasterSigner = resultingSigners.some(
    (signer) => signer.signer.weight >= policy.weights.master,
  );

  if (!hasMasterSigner) {
    return {
      safe: false,
      reason: 'At least one signer must have master weight',
      remainingWeight,
      requiredThreshold,
    };
  }

  return { safe: true, remainingWeight, requiredThreshold };
}

/**
 * Builds the resulting signer list after applying a policy to existing signers.
 */
function buildResultingSigners(
  policy: SignerPolicy,
  existingSigners: Signer[],
  newSigners: Signer[],
): Signer[] {
  const byKey = new Map<string, Signer>();

  for (const signer of existingSigners || []) {
    byKey.set(`${signer.account}:${signer.signer.key}`, signer);
  }

  for (const signer of newSigners || []) {
    const key = `${signer.account}:${signer.signer.key}`;
    const existing = byKey.get(key);
    if (existing) {
      byKey.set(key, {
        ...existing,
        signer: {
          ...existing.signer,
          weight: signer.signer.weight,
        },
      });
    } else {
      byKey.set(key, signer);
    }
  }

  return Array.from(byKey.values());
}

/**
 * Applies a signer policy to an account, producing SetOptions operations.
 *
 * Validates the policy, detects conflicts, and prevents account lockout before
 * producing the transaction.
 */
export function applySignerPolicy(
  account: Account,
  policy: SignerPolicy,
  signers: Signer[],
): SetOptions {
  const validation = validatePolicy(policy);
  if (!validation.valid) {
    throw new ValidationError(
      `Invalid signer policy: ${validation.errors.join('; ')}`,
    );
  }

  const existingSigners = account.signerList?.signerList?.signers || [];
  const conflicts = detectPolicyConflicts(policy, signers);
  const blockingConflicts = conflicts.filter((c) => c.severity === 'error');

  if (blockingConflicts.length > 0) {
    throw new ValidationError(
      `Signer policy conflicts detected: ${blockingConflicts
        .map((c) => c.reason)
        .join('; ')}`,
    );
  }

  const resultingSigners = buildResultingSigners(policy, existingSigners, signers);
  const lockout = preventLockout(policy, resultingSigners);

  if (!lockout.safe) {
    throw new ValidationError(
      `Applying signer policy would lock out the account: ${lockout.reason}`,
    );
  }

  return new SetOptions(account).setSignerList({
    signerQuorum: policy.thresholds.master,
    signers: resultingSigners,
  });
}

/**
 * Tracks signer policy changes and history for accounts.
 */
export class SignerPolicyHistory {
  private entries: SignerPolicyHistoryEntry[] = [];

  /**
   * Records a policy history entry.
   */
  record(entry: Omit<SignerPolicyHistoryEntry, 'timestamp'>): SignerPolicyHistoryEntry {
    const fullEntry: SignerPolicyHistoryEntry = {
      ...entry,
      timestamp: Date.now(),
    };
    this.entries.push(fullEntry);
    return fullEntry;
  }

  /**
   * Records the application of a policy to an account.
   */
  recordApply(
    account: string,
    policy: SignerPolicy,
    signers: Signer[],
    description?: string,
  ): SignerPolicyHistoryEntry {
    return this.record({
      account,
      action: 'apply',
      policy,
      signers,
      description,
    });
  }

  /**
   * Records a signer rotation.
   */
  recordRotation(
    account: string,
    signers: Signer[],
    description?: string,
  ): SignerPolicyHistoryEntry {
    return this.record({
      account,
      action: 'rotate',
      signers,
      description,
    });
  }

  /**
   * Records a signer removal.
   */
  recordRemoval(
    account: string,
    signers: Signer[],
    description?: string,
  ): SignerPolicyHistoryEntry {
    return this.record({
      account,
      action: 'remove',
      signers,
      description,
    });
  }

  /**
   * Returns all recorded entries.
   */
  getEntries(): SignerPolicyHistoryEntry[] {
    return [...this.entries];
  }

  /**
   * Returns entries for a specific account.
   */
  getEntriesForAccount(account: string): SignerPolicyHistoryEntry[] {
    return this.entries.filter((entry) => entry.account === account);
  }

  /**
   * Returns the most recent entry for an account.
   */
  getLatestForAccount(account: string): SignerPolicyHistoryEntry | undefined {
    const accountEntries = this.getEntriesForAccount(account);
    return accountEntries[accountEntries.length - 1];
  }

  /**
   * Clears all recorded history.
   */
  clear(): void {
    this.entries = [];
  }
}