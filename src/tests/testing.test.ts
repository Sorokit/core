import { describe, it, expect, vi } from 'vitest';
import {
  createMockContract,
  createMockTokenContract,
  createMockSimulationResponse,
  createMockSimulationFailure,
  createMockEventDelivery,
  createMockEventEmitter,
  MockContract,
  MockEventEmitter,
} from '../testing/mockContracts';

describe('testing/mockContracts', () => {
  describe('createMockContract', () => {
    it('creates a mock contract with the given name and address', () => {
      const contract = createMockContract('MyContract', 'CABC123');

      expect(contract).toBeInstanceOf(MockContract);
      expect(contract.name).toBe('MyContract');
      expect(contract.address).toBe('CABC123');
    });

    it('generates a default address when none is provided', () => {
      const contract = createMockContract('MyContract');

      expect(contract.address).toBeTruthy();
      expect(typeof contract.address).toBe('string');
    });

    it('allows configuring method responses', () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('balance', { result: 1000n });

      expect(contract.getResponse('balance')).toEqual({ result: 1000n });
    });

    it('supports chaining when configuring responses', () => {
      const contract = createMockContract('MyContract');

      const result = contract
        .setResponse('balance', { result: 1000n })
        .setResponse('symbol', { result: 'TKN' });

      expect(result).toBe(contract);
      expect(contract.getResponse('balance')).toEqual({ result: 1000n });
      expect(contract.getResponse('symbol')).toEqual({ result: 'TKN' });
    });

    it('returns undefined for unconfigured methods', () => {
      const contract = createMockContract('MyContract');

      expect(contract.getResponse('unknown')).toBeUndefined();
    });

    it('invokes configured method responses', async () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('balance', { result: 42n });

      const response = await contract.invoke('balance', []);

      expect(response).toEqual({ result: 42n });
    });

    it('supports function-based responses', async () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('add', (args: unknown[]) => ({
        result: (args[0] as number) + (args[1] as number),
      }));

      const response = await contract.invoke('add', [2, 3]);

      expect(response).toEqual({ result: 5 });
    });

    it('supports failure responses', async () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('transfer', {
        error: 'Insufficient balance',
      });

      const response = await contract.invoke('transfer', []);

      expect(response).toEqual({ error: 'Insufficient balance' });
    });

    it('throws when invoking an unconfigured method', async () => {
      const contract = createMockContract('MyContract');

      await expect(contract.invoke('missing', [])).rejects.toThrow();
    });

    it('records invocations', async () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('balance', { result: 1n });

      await contract.invoke('balance', ['arg1']);
      await contract.invoke('balance', ['arg2']);

      expect(contract.invocations).toHaveLength(2);
      expect(contract.invocations[0]).toEqual({
        method: 'balance',
        args: ['arg1'],
      });
      expect(contract.invocations[1]).toEqual({
        method: 'balance',
        args: ['arg2'],
      });
    });

    it('can reset recorded invocations', async () => {
      const contract = createMockContract('MyContract');
      contract.setResponse('balance', { result: 1n });

      await contract.invoke('balance', []);
      contract.resetInvocations();

      expect(contract.invocations).toHaveLength(0);
    });

    it('supports a spy on method invocation', async () => {
      const contract = createMockContract('MyContract');
      const spy = vi.fn(() => ({ result: 7n }));
      contract.setResponse('balance', spy);

      await contract.invoke('balance', ['x']);

      expect(spy).toHaveBeenCalledWith(['x']);
    });
  });

  describe('createMockSimulationResponse', () => {
    it('creates a successful simulation response', () => {
      const response = createMockSimulationResponse({ result: 100n });

      expect(response.success).toBe(true);
      expect(response.result).toEqual({ result: 100n });
      expect(response.error).toBeUndefined();
    });

    it('creates a successful simulation response with default result', () => {
      const response = createMockSimulationResponse();

      expect(response.success).toBe(true);
      expect(response.result).toBeDefined();
    });

    it('includes events when provided', () => {
      const events = [{ type: 'transfer', data: { amount: 10n } }];
      const response = createMockSimulationResponse({ result: 1n, events });

      expect(response.events).toEqual(events);
    });
  });

  describe('createMockSimulationFailure', () => {
    it('creates a failed simulation response', () => {
      const response = createMockSimulationFailure('Contract error');

      expect(response.success).toBe(false);
      expect(response.error).toBe('Contract error');
      expect(response.result).toBeUndefined();
    });

    it('uses a default error message when none is provided', () => {
      const response = createMockSimulationFailure();

      expect(response.success).toBe(false);
      expect(response.error).toBeTruthy();
    });
  });

  describe('createMockEventDelivery', () => {
    it('creates an event delivery with the given events', () => {
      const events = [
        { type: 'transfer', contractId: 'CABC', data: { amount: 5n } },
      ];
      const delivery = createMockEventDelivery(events);

      expect(delivery.events).toEqual(events);
      expect(delivery.cursor).toBeTruthy();
    });

    it('creates an empty event delivery by default', () => {
      const delivery = createMockEventDelivery();

      expect(delivery.events).toEqual([]);
    });

    it('supports a custom cursor', () => {
      const delivery = createMockEventDelivery([], 'cursor-123');

      expect(delivery.cursor).toBe('cursor-123');
    });
  });

  describe('createMockEventEmitter', () => {
    it('creates a mock event emitter', () => {
      const emitter = createMockEventEmitter();

      expect(emitter).toBeInstanceOf(MockEventEmitter);
    });

    it('delivers events to registered listeners', () => {
      const emitter = createMockEventEmitter();
      const listener = vi.fn();
      emitter.on('transfer', listener);

      const event = { type: 'transfer', data: { amount: 1n } };
      emitter.emit('transfer', event);

      expect(listener).toHaveBeenCalledWith(event);
    });

    it('supports unsubscribing listeners', () => {
      const emitter = createMockEventEmitter();
      const listener = vi.fn();
      const unsubscribe = emitter.on('transfer', listener);

      unsubscribe();
      emitter.emit('transfer', { type: 'transfer', data: {} });

      expect(listener).not.toHaveBeenCalled();
    });

    it('supports one-time listeners', () => {
      const emitter = createMockEventEmitter();
      const listener = vi.fn();
      emitter.once('transfer', listener);

      emitter.emit('transfer', { type: 'transfer', data: {} });
      emitter.emit('transfer', { type: 'transfer', data: {} });

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('delivers a sequence of events', () => {
      const emitter = createMockEventEmitter();
      const listener = vi.fn();
      emitter.on('transfer', listener);

      emitter.deliver(
        createMockEventDelivery([
          { type: 'transfer', data: { amount: 1n } },
          { type: 'transfer', data: { amount: 2n } },
        ]),
      );

      expect(listener).toHaveBeenCalledTimes(2);
    });

    it('records emitted events', () => {
      const emitter = createMockEventEmitter();
      emitter.emit('transfer', { type: 'transfer', data: { amount: 1n } });

      expect(emitter.emittedEvents).toHaveLength(1);
      expect(emitter.emittedEvents[0]).toEqual({
        type: 'transfer',
        data: { amount: 1n },
      });
    });
  });

  describe('createMockTokenContract', () => {
    it('creates a preconfigured token contract', () => {
      const token = createMockTokenContract();

      expect(token).toBeInstanceOf(MockContract);
      expect(token.name).toBe('Token');
    });

    it('provides default token method responses', async () => {
      const token = createMockTokenContract();

      const name = await token.invoke('name', []);
      const symbol = await token.invoke('symbol', []);
      const decimals = await token.invoke('decimals', []);
      const totalSupply = await token.invoke('totalSupply', []);

      expect(name).toEqual({ result: 'Mock Token' });
      expect(symbol).toEqual({ result: 'MOCK' });
      expect(decimals).toEqual({ result: 7 });
      expect(totalSupply).toEqual({ result: 1_000_000_0000000n });
    });

    it('allows overriding default token responses', async () => {
      const token = createMockTokenContract({
        name: 'Custom Token',
        symbol: 'CUST',
        decimals: 18,
      });

      expect(await token.invoke('name', [])).toEqual({ result: 'Custom Token' });
      expect(await token.invoke('symbol', [])).toEqual({ result: 'CUST' });
      expect(await token.invoke('decimals', [])).toEqual({ result: 18 });
    });

    it('supports balance queries', async () => {
      const token = createMockTokenContract({
        balances: { GABC: 500n },
      });

      expect(await token.invoke('balance', ['GABC'])).toEqual({ result: 500n });
      expect(await token.invoke('balance', ['GOTHER'])).toEqual({ result: 0n });
    });

    it('supports transfer success', async () => {
      const token = createMockTokenContract({
        balances: { GABC: 500n },
      });

      const response = await token.invoke('transfer', ['GABC', 'GDEF', 100n]);

      expect(response).toEqual({ result: true });
    });

    it('supports transfer failure for insufficient balance', async () => {
      const token = createMockTokenContract({
        balances: { GABC: 50n },
      });

      const response = await token.invoke('transfer', ['GABC', 'GDEF', 100n]);

      expect(response).toEqual({ error: 'Insufficient balance' });
    });

    it('supports approve and allowance', async () => {
      const token = createMockTokenContract();

      await token.invoke('approve', ['GABC', 'GDEF', 200n]);
      const allowance = await token.invoke('allowance', ['GABC', 'GDEF']);

      expect(allowance).toEqual({ result: 200n });
    });

    it('supports minting', async () => {
      const token = createMockTokenContract({ balances: { GABC: 100n } });

      await token.invoke('mint', ['GABC', 50n]);
      const balance = await token.invoke('balance', ['GABC']);

      expect(balance).toEqual({ result: 150n });
    });

    it('supports burning', async () => {
      const token = createMockTokenContract({ balances: { GABC: 100n } });

      await token.invoke('burn', ['GABC', 40n]);
      const balance = await token.invoke('balance', ['GABC']);

      expect(balance).toEqual({ result: 60n });
    });

    it('supports a custom address', () => {
      const token = createMockTokenContract({ address: 'CTOKEN' });

      expect(token.address).toBe('CTOKEN');
    });
  });
});