import { describe, it, expect } from 'vitest';
import {
  Keypair,
  Account,
  Asset,
  TransactionBuilder,
  Operation,
  Networks,
  Memo,
  MemoType,
  BASE_FEE,
  Transaction,
} from '@stellar/stellar-sdk';
import {
  buildAtomicSwapOffer,
  buildAtomicSwapFulfillment,
  validateSwapConditions,
  createSwapState,
  updateSwapState,
  isSwapExpired,
  recoverFromTimeout,
  SwapState,
  SwapStatus,
} from '../utilities/atomicSwap';
import {
  setupRecoveryGuardians,
  buildRecoveryTransaction,
  buildKeyRotationTransaction,
  executeRecoveryStep,
  createRecoveryWorkflow,
  RecoveryWorkflow,
  RecoveryStepStatus,
} from '../utilities/accountRecovery';
import {
  createIssuedAsset,
  buildTrustlineTransaction,
  buildBurnTransaction,
  updateAssetMetadata,
  updateAssetPolicy,
  getAssetMetadata,
  AssetMetadata,
} from '../utilities/assetManagement';
import {
  detectMemoType,
  validateMemoContent,
  extractMemoRouting,
  applyMemoRoutingRules,
  MemoRoutingRule,
  DetectedMemoType,
} from '../utilities/memoRouting';

const NETWORK = Networks.TESTNET;

function makeAccount(keypair: Keypair): Account {
  return new Account(keypair.publicKey(), '1');
}

describe('atomic swap helpers', () => {
  const alice = Keypair.random();
  const bob = Keypair.random();
  const assetA = Asset.native();
  const assetB = new Asset('USD', alice.publicKey());

  describe('buildAtomicSwapOffer', () => {
    it('builds an offer transaction with the expected operations', () => {
      const tx = buildAtomicSwapOffer({
        source: alice.publicKey(),
        selling: assetA,
        buying: assetB,
        sellAmount: '100',
        buyAmount: '50',
        timeout: 3600,
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('manageSellOffer');
      expect(tx.source).toBe(alice.publicKey());
    });

    it('throws when sell amount is invalid', () => {
      expect(() =>
        buildAtomicSwapOffer({
          source: alice.publicKey(),
          selling: assetA,
          buying: assetB,
          sellAmount: '-1',
          buyAmount: '50',
          timeout: 3600,
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });

    it('throws when timeout is not positive', () => {
      expect(() =>
        buildAtomicSwapOffer({
          source: alice.publicKey(),
          selling: assetA,
          buying: assetB,
          sellAmount: '100',
          buyAmount: '50',
          timeout: 0,
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });
  });

  describe('buildAtomicSwapFulfillment', () => {
    it('builds a fulfillment transaction', () => {
      const tx = buildAtomicSwapFulfillment({
        source: bob.publicKey(),
        selling: assetB,
        buying: assetA,
        sellAmount: '50',
        buyAmount: '100',
        offerId: '42',
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('manageSellOffer');
      expect(tx.source).toBe(bob.publicKey());
    });

    it('throws when offerId is missing', () => {
      expect(() =>
        buildAtomicSwapFulfillment({
          source: bob.publicKey(),
          selling: assetB,
          buying: assetA,
          sellAmount: '50',
          buyAmount: '100',
          offerId: '',
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });
  });

  describe('validateSwapConditions', () => {
    it('returns valid for matching constraints', () => {
      const result = validateSwapConditions({
        offer: {
          selling: assetA,
          buying: assetB,
          sellAmount: '100',
          buyAmount: '50',
          timeout: 3600,
        },
        fulfillment: {
          selling: assetB,
          buying: assetA,
          sellAmount: '50',
          buyAmount: '100',
        },
        now: 1000,
      });

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('reports asset mismatch', () => {
      const result = validateSwapConditions({
        offer: {
          selling: assetA,
          buying: assetB,
          sellAmount: '100',
          buyAmount: '50',
          timeout: 3600,
        },
        fulfillment: {
          selling: assetA,
          buying: assetB,
          sellAmount: '50',
          buyAmount: '100',
        },
        now: 1000,
      });

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('reports amount mismatch', () => {
      const result = validateSwapConditions({
        offer: {
          selling: assetA,
          buying: assetB,
          sellAmount: '100',
          buyAmount: '50',
          timeout: 3600,
        },
        fulfillment: {
          selling: assetB,
          buying: assetA,
          sellAmount: '49',
          buyAmount: '100',
        },
        now: 1000,
      });

      expect(result.valid).toBe(false);
    });

    it('reports expired timeout', () => {
      const result = validateSwapConditions({
        offer: {
          selling: assetA,
          buying: assetB,
          sellAmount: '100',
          buyAmount: '50',
          timeout: 100,
        },
        fulfillment: {
          selling: assetB,
          buying: assetA,
          sellAmount: '50',
          buyAmount: '100',
        },
        now: 5000,
      });

      expect(result.valid).toBe(false);
    });
  });

  describe('swap state tracking', () => {
    it('creates initial swap state', () => {
      const state = createSwapState({
        offerId: '1',
        initiator: alice.publicKey(),
        counterparty: bob.publicKey(),
        selling: assetA,
        buying: assetB,
        sellAmount: '100',
        buyAmount: '50',
        timeout: 3600,
        createdAt: 1000,
      });

      expect(state.status).toBe(SwapStatus.PENDING);
      expect(state.offerId).toBe('1');
    });

    it('updates swap state through lifecycle', () => {
      let state = createSwapState({
        offerId: '1',
        initiator: alice.publicKey(),
        counterparty: bob.publicKey(),
        selling: assetA,
        buying: assetB,
        sellAmount: '100',
        buyAmount: '50',
        timeout: 3600,
        createdAt: 1000,
      });

      state = updateSwapState(state, SwapStatus.OFFERED);
      expect(state.status).toBe(SwapStatus.OFFERED);

      state = updateSwapState(state, SwapStatus.FULFILLED);
      expect(state.status).toBe(SwapStatus.FULFILLED);
    });

    it('detects expired swaps', () => {
      const state = createSwapState({
        offerId: '1',
        initiator: alice.publicKey(),
        counterparty: bob.publicKey(),
        selling: assetA,
        buying: assetB,
        sellAmount: '100',
        buyAmount: '50',
        timeout: 100,
        createdAt: 1000,
      });

      expect(isSwapExpired(state, 1050)).toBe(false);
      expect(isSwapExpired(state, 1200)).toBe(true);
    });

    it('recovers from timeout', () => {
      const state = createSwapState({
        offerId: '1',
        initiator: alice.publicKey(),
        counterparty: bob.publicKey(),
        selling: assetA,
        buying: assetB,
        sellAmount: '100',
        buyAmount: '50',
        timeout: 100,
        createdAt: 1000,
      });

      const recovered = recoverFromTimeout(state, 1200);
      expect(recovered.status).toBe(SwapStatus.EXPIRED);
      expect(recovered.recovered).toBe(true);
    });
  });
});

describe('account recovery helpers', () => {
  const account = Keypair.random();
  const guardian1 = Keypair.random();
  const guardian2 = Keypair.random();
  const newKey = Keypair.random();

  describe('setupRecoveryGuardians', () => {
    it('builds a transaction adding guardian signers', () => {
      const tx = setupRecoveryGuardians({
        account: account.publicKey(),
        guardians: [guardian1.publicKey(), guardian2.publicKey()],
        threshold: 2,
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations.length).toBeGreaterThanOrEqual(2);
      expect(tx.operations.some((op) => op.type === 'setOptions')).toBe(true);
    });

    it('throws when no guardians provided', () => {
      expect(() =>
        setupRecoveryGuardians({
          account: account.publicKey(),
          guardians: [],
          threshold: 1,
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });

    it('throws when threshold exceeds guardian count', () => {
      expect(() =>
        setupRecoveryGuardians({
          account: account.publicKey(),
          guardians: [guardian1.publicKey()],
          threshold: 2,
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });
  });

  describe('buildRecoveryTransaction', () => {
    it('builds a recovery transaction', () => {
      const tx = buildRecoveryTransaction({
        account: account.publicKey(),
        guardians: [guardian1.publicKey(), guardian2.publicKey()],
        newKey: newKey.publicKey(),
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations.length).toBeGreaterThan(0);
    });
  });

  describe('buildKeyRotationTransaction', () => {
    it('builds a key rotation transaction via SetOptions', () => {
      const tx = buildKeyRotationTransaction({
        account: account.publicKey(),
        oldKey: account.publicKey(),
        newKey: newKey.publicKey(),
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations.some((op) => op.type === 'setOptions')).toBe(true);
    });
  });

  describe('recovery workflow', () => {
    it('creates a multi-step recovery workflow', () => {
      const workflow = createRecoveryWorkflow({
        account: account.publicKey(),
        guardians: [guardian1.publicKey(), guardian2.publicKey()],
        threshold: 2,
        newKey: newKey.publicKey(),
        timelock: 3600,
      });

      expect(workflow.steps.length).toBeGreaterThanOrEqual(2);
      expect(workflow.status).toBe(RecoveryStepStatus.PENDING);
    });

    it('executes recovery steps and tracks approvals', () => {
      let workflow = createRecoveryWorkflow({
        account: account.publicKey(),
        guardians: [guardian1.publicKey(), guardian2.publicKey()],
        threshold: 2,
        newKey: newKey.publicKey(),
        timelock: 3600,
      });

      workflow = executeRecoveryStep(workflow, {
        guardian: guardian1.publicKey(),
        approved: true,
      });

      expect(workflow.approvals).toContain(guardian1.publicKey());
      expect(workflow.status).not.toBe(RecoveryStepStatus.COMPLETED);

      workflow = executeRecoveryStep(workflow, {
        guardian: guardian2.publicKey(),
        approved: true,
      });

      expect(workflow.approvals).toHaveLength(2);
      expect(workflow.status).toBe(RecoveryStepStatus.COMPLETED);
    });

    it('rejects approval from non-guardian', () => {
      const workflow = createRecoveryWorkflow({
        account: account.publicKey(),
        guardians: [guardian1.publicKey()],
        threshold: 1,
        newKey: newKey.publicKey(),
        timelock: 3600,
      });

      expect(() =>
        executeRecoveryStep(workflow, {
          guardian: Keypair.random().publicKey(),
          approved: true,
        }),
      ).toThrow();
    });
  });
});

describe('asset management helpers', () => {
  const issuer = Keypair.random();
  const holder = Keypair.random();
  const assetCode = 'MYTOKEN';

  describe('createIssuedAsset', () => {
    it('creates an issued asset with metadata', () => {
      const asset = createIssuedAsset({
        code: assetCode,
        issuer: issuer.publicKey(),
        metadata: {
          name: 'My Token',
          symbol: assetCode,
          decimals: 7,
          description: 'Test token',
        },
      });

      expect(asset).toBeInstanceOf(Asset);
      expect(asset.getCode()).toBe(assetCode);
      expect(asset.getIssuer()).toBe(issuer.publicKey());
    });

    it('throws for invalid asset code', () => {
      expect(() =>
        createIssuedAsset({
          code: '',
          issuer: issuer.publicKey(),
          metadata: {
            name: 'Bad',
            symbol: '',
            decimals: 7,
            description: '',
          },
        }),
      ).toThrow();
    });
  });

  describe('buildTrustlineTransaction', () => {
    it('builds a trustline transaction', () => {
      const asset = new Asset(assetCode, issuer.publicKey());
      const tx = buildTrustlineTransaction({
        holder: holder.publicKey(),
        asset,
        limit: '1000000',
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('changeTrust');
    });
  });

  describe('buildBurnTransaction', () => {
    it('builds a burn transaction', () => {
      const asset = new Asset(assetCode, issuer.publicKey());
      const tx = buildBurnTransaction({
        issuer: issuer.publicKey(),
        asset,
        amount: '500',
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('payment');
    });

    it('throws for invalid burn amount', () => {
      const asset = new Asset(assetCode, issuer.publicKey());
      expect(() =>
        buildBurnTransaction({
          issuer: issuer.publicKey(),
          asset,
          amount: '0',
          networkPassphrase: NETWORK,
        }),
      ).toThrow();
    });
  });

  describe('metadata and policy updates', () => {
    it('updates asset metadata via data entries', () => {
      const tx = updateAssetMetadata({
        issuer: issuer.publicKey(),
        assetCode,
        metadata: {
          name: 'Updated Token',
          symbol: assetCode,
          decimals: 7,
          description: 'Updated',
        },
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations.some((op) => op.type === 'manageData')).toBe(true);
    });

    it('updates asset policy', () => {
      const tx = updateAssetPolicy({
        issuer: issuer.publicKey(),
        assetCode,
        policy: {
          transferable: true,
          burnable: true,
          clawbackEnabled: false,
        },
        networkPassphrase: NETWORK,
      });

      expect(tx).toBeInstanceOf(Transaction);
      expect(tx.operations.some((op) => op.type === 'setOptions')).toBe(true);
    });

    it('retrieves asset metadata', () => {
      const metadata: AssetMetadata = {
        name: 'My Token',
        symbol: assetCode,
        decimals: 7,
        description: 'Test token',
      };

      const retrieved = getAssetMetadata(metadata);
      expect(retrieved).toEqual(metadata);
    });
  });
});

describe('memo routing helpers', () => {
  describe('detectMemoType', () => {
    it('detects text memo', () => {
      const memo = Memo.text('invoice-12345');
      const detected = detectMemoType(memo);
      expect(detected).toBe(DetectedMemoType.TEXT);
    });

    it('detects hash memo', () => {
      const hash = Buffer.alloc(32, 1).toString('base64');
      const memo = Memo.hash(hash);
      const detected = detectMemoType(memo);
      expect(detected).toBe(DetectedMemoType.HASH);
    });

    it('detects ID memo', () => {
      const memo = Memo.id('123456789');
      const detected = detectMemoType(memo);
      expect(detected).toBe(DetectedMemoType.ID);
    });

    it('detects return memo', () => {
      const hash = Buffer.alloc(32, 2).toString('base64');
      const memo = Memo.return(hash);
      const detected = detectMemoType(memo);
      expect(detected).toBe(DetectedMemoType.RETURN);
    });

    it('returns none for empty memo', () => {
      const memo = Memo.none();
      const detected = detectMemoType(memo);
      expect(detected).toBe(DetectedMemoType.NONE);
    });
  });

  describe('validateMemoContent', () => {
    it('validates text memo content', () => {
      const memo = Memo.text('invoice-12345');
      const result = validateMemoContent(memo);
      expect(result.valid).toBe(true);
    });

    it('rejects text memo exceeding 28 bytes', () => {
      const memo = Memo.text('a'.repeat(29));
      const result = validateMemoContent(memo);
      expect(result.valid).toBe(false);
    });

    it('validates ID memo content', () => {
      const memo = Memo.id('123456789');
      const result = validateMemoContent(memo);
      expect(result.valid).toBe(true);
    });

    it('rejects invalid ID memo', () => {
      const memo = Memo.id('not-a-number');
      const result = validateMemoContent(memo);
      expect(result.valid).toBe(false);
    });
  });

  describe('extractMemoRouting', () => {
    it('extracts routing metadata from text memo', () => {
      const memo = Memo.text('invoice-12345');
      const routing = extractMemoRouting(memo);
      expect(routing.type).toBe(DetectedMemoType.TEXT);
      expect(routing.value).toBe('invoice-12345');
    });

    it('extracts routing metadata from ID memo', () => {
      const memo = Memo.id('987654321');
      const routing = extractMemoRouting(memo);
      expect(routing.type).toBe(DetectedMemoType.ID);
      expect(routing.value).toBe('987654321');
    });

    it('extracts routing metadata from hash memo', () => {
      const hash = Buffer.alloc(32, 3).toString('base64');
      const memo = Memo.hash(hash);
      const routing = extractMemoRouting(memo);
      expect(routing.type).toBe(DetectedMemoType.HASH);
      expect(routing.value).toBe(hash);
    });
  });

  describe('applyMemoRoutingRules', () => {
    it('applies custom routing rules', () => {
      const rules: MemoRoutingRule[] = [
        {
          name: 'invoice',
          pattern: /^invoice-(\d+)$/,
          handler: (match) => ({ invoiceId: match[1] }),
        },
      ];

      const memo = Memo.text('invoice-12345');
      const result = applyMemoRoutingRules(memo, rules);

      expect(result.matched).toBe(true);
      expect(result.ruleName).toBe('invoice');
      expect(result.data).toEqual({ invoiceId: '12345' });
    });

    it('returns unmatched when no rule matches', () => {
      const rules: MemoRoutingRule[] = [
        {
          name: 'invoice',
          pattern: /^invoice-(\d+)$/,
          handler: (match) => ({ invoiceId: match[1] }),
        },
      ];

      const memo = Memo.text('payment-999');
      const result = applyMemoRoutingRules(memo, rules);

      expect(result.matched).toBe(false);
    });

    it('handles multiple rules in order', () => {
      const rules: MemoRoutingRule[] = [
        {
          name: 'invoice',
          pattern: /^invoice-(\d+)$/,
          handler: (match) => ({ invoiceId: match[1] }),
        },
        {
          name: 'payment',
          pattern: /^payment-(\d+)$/,
          handler: (match) => ({ paymentId: match[1] }),
        },
      ];

      const memo = Memo.text('payment-999');
      const result = applyMemoRoutingRules(memo, rules);

      expect(result.matched).toBe(true);
      expect(result.ruleName).toBe('payment');
      expect(result.data).toEqual({ paymentId: '999' });
    });
  });
});