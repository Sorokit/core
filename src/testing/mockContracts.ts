import type {
  Contract,
  ContractCallOptions,
  ContractInvokeOptions,
  ContractMethod,
  ContractResponse,
  SimulationResult,
  ContractEvent,
  EventSubscription,
  EventCallback,
  Unsubscribe,
} from '../types';

/**
 * A configurable mock response for a contract method.
 */
export interface MockMethodResponse<T = unknown> {
  /** The value returned by the method. */
  value?: T;
  /** If true, the method call will reject with `error`. */
  shouldFail?: boolean;
  /** Error thrown when `shouldFail` is true. */
  error?: Error | string;
  /** Optional delay (ms) before resolving/rejecting. */
  delay?: number;
  /** Optional simulation result override. */
  simulation?: Partial<SimulationResult>;
}

/**
 * Configuration for a single mocked contract method.
 */
export type MockMethodConfig<T = unknown> =
  | MockMethodResponse<T>
  | ((...args: unknown[]) => MockMethodResponse<T> | Promise<MockMethodResponse<T>>);

/**
 * Configuration used to create a mock contract.
 */
export interface MockContractConfig {
  /** Contract address. Defaults to a deterministic mock address. */
  address?: string;
  /** Contract name, used for identification. */
  name?: string;
  /** Mapping of method names to their mock configurations. */
  methods?: Record<string, MockMethodConfig>;
  /** Default response used for methods not explicitly configured. */
  defaultResponse?: MockMethodResponse;
  /** Events that can be emitted by this mock contract. */
  events?: ContractEvent[];
}

/**
 * A mock contract that can be used in tests to simulate contract interactions.
 */
export interface MockContract extends Contract {
  /** The contract address. */
  address: string;
  /** The contract name. */
  name: string;
  /** Configured methods. */
  methods: Record<string, ContractMethod>;
  /** Emit an event to all subscribed listeners. */
  emitEvent: (event: ContractEvent) => void;
  /** Subscribe to contract events. */
  onEvent: (callback: EventCallback) => Unsubscribe;
  /** Get all events emitted so far. */
  getEmittedEvents: () => ContractEvent[];
  /** Reset emitted events and call history. */
  reset: () => void;
  /** Get the call history for a method. */
  getCallHistory: (methodName?: string) => MockCallRecord[];
  /** Update a method's mock configuration at runtime. */
  setMethodResponse: (methodName: string, config: MockMethodConfig) => void;
}

/**
 * Record of a method call made against a mock contract.
 */
export interface MockCallRecord {
  method: string;
  args: unknown[];
  options?: ContractCallOptions | ContractInvokeOptions;
  timestamp: number;
}

const DEFAULT_MOCK_ADDRESS = '0x0000000000000000000000000000000000000000';

function normalizeError(error?: Error | string): Error {
  if (!error) {
    return new Error('Mock contract call failed');
  }
  return typeof error === 'string' ? new Error(error) : error;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create a mock contract with configurable method responses.
 */
export function createMockContract(config: MockContractConfig = {}): MockContract {
  const address = config.address ?? DEFAULT_MOCK_ADDRESS;
  const name = config.name ?? 'MockContract';
  const methodConfigs: Record<string, MockMethodConfig> = { ...(config.methods ?? {}) };
  const defaultResponse: MockMethodResponse = config.defaultResponse ?? { value: undefined };

  let emittedEvents: ContractEvent[] = [];
  let callHistory: MockCallRecord[] = [];
  const listeners = new Set<EventCallback>();

  const resolveResponse = async (
    methodName: string,
    args: unknown[],
  ): Promise<MockMethodResponse> => {
    const methodConfig = methodConfigs[methodName];
    if (!methodConfig) {
      return defaultResponse;
    }
    if (typeof methodConfig === 'function') {
      return await methodConfig(...args);
    }
    return methodConfig;
  };

  const createMethod = (methodName: string): ContractMethod => {
    const method = (async (
      ...args: unknown[]
    ): Promise<ContractResponse> => {
      callHistory.push({
        method: methodName,
        args,
        timestamp: Date.now(),
      });

      const response = await resolveResponse(methodName, args);

      if (response.delay && response.delay > 0) {
        await delay(response.delay);
      }

      if (response.shouldFail) {
        throw normalizeError(response.error);
      }

      return {
        value: response.value,
        simulation: response.simulation,
      } as ContractResponse;
    }) as ContractMethod;

    return method;
  };

  const methods: Record<string, ContractMethod> = {};
  const methodNames = new Set<string>([
    ...Object.keys(methodConfigs),
    ...Object.keys(config.methods ?? {}),
  ]);

  for (const methodName of methodNames) {
    methods[methodName] = createMethod(methodName);
  }

  // Proxy to allow calling any method name dynamically.
  const contractProxy = new Proxy(
    {
      address,
      name,
      methods,
      emitEvent: (event: ContractEvent) => {
        emittedEvents.push(event);
        for (const listener of listeners) {
          try {
            listener(event);
          } catch {
            // Listener errors should not break event delivery.
          }
        }
      },
      onEvent: (callback: EventCallback): Unsubscribe => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
      getEmittedEvents: () => [...emittedEvents],
      reset: () => {
        emittedEvents = [];
        callHistory = [];
      },
      getCallHistory: (methodName?: string) => {
        if (!methodName) {
          return [...callHistory];
        }
        return callHistory.filter((record) => record.method === methodName);
      },
      setMethodResponse: (methodName: string, methodConfig: MockMethodConfig) => {
        methodConfigs[methodName] = methodConfig;
        if (!methods[methodName]) {
          methods[methodName] = createMethod(methodName);
        }
      },
    } as MockContract,
    {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !(prop in target)) {
          if (!methods[prop]) {
            methods[prop] = createMethod(prop);
          }
          return methods[prop];
        }
        return Reflect.get(target, prop, receiver);
      },
    },
  );

  return contractProxy;
}

/**
 * Build a successful simulation result.
 */
export function createSuccessSimulation<T = unknown>(
  value?: T,
  overrides: Partial<SimulationResult> = {},
): SimulationResult {
  return {
    success: true,
    value,
    error: undefined,
    ...overrides,
  } as SimulationResult;
}

/**
 * Build a failed simulation result.
 */
export function createFailureSimulation(
  error: Error | string = 'Simulation failed',
  overrides: Partial<SimulationResult> = {},
): SimulationResult {
  return {
    success: false,
    value: undefined,
    error: normalizeError(error),
    ...overrides,
  } as SimulationResult;
}

/**
 * Create a mock event subscription that delivers events to a callback.
 */
export function createMockEventSubscription(
  callback?: EventCallback,
): EventSubscription & { emit: (event: ContractEvent) => void; unsubscribe: Unsubscribe } {
  const listeners = new Set<EventCallback>();
  if (callback) {
    listeners.add(callback);
  }

  const unsubscribe: Unsubscribe = () => {
    listeners.clear();
  };

  const emit = (event: ContractEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors.
      }
    }
  };

  return {
    emit,
    unsubscribe,
    on: (cb: EventCallback) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  } as EventSubscription & {
    emit: (event: ContractEvent) => void;
    unsubscribe: Unsubscribe;
  };
}

/**
 * Create a mock event delivery helper for testing event-driven flows.
 */
export function createMockEventDelivery() {
  const events: ContractEvent[] = [];
  const listeners = new Set<EventCallback>();

  return {
    /** Emit an event to all listeners. */
    emit(event: ContractEvent) {
      events.push(event);
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // Ignore listener errors.
        }
      }
    },
    /** Subscribe to events. */
    subscribe(callback: EventCallback): Unsubscribe {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    /** Get all emitted events. */
    getEvents(): ContractEvent[] {
      return [...events];
    },
    /** Clear emitted events and listeners. */
    reset() {
      events.length = 0;
      listeners.clear();
    },
  };
}

/**
 * Create a preconfigured mock token contract (ERC-20-like).
 */
export function createMockTokenContract(
  config: MockContractConfig = {},
): MockContract {
  const defaultMethods: Record<string, MockMethodConfig> = {
    name: { value: 'Mock Token' },
    symbol: { value: 'MOCK' },
    decimals: { value: 18 },
    totalSupply: { value: '1000000000000000000000000' },
    balanceOf: { value: '1000000000000000000000' },
    allowance: { value: '1000000000000000000000' },
    transfer: { value: true },
    transferFrom: { value: true },
    approve: { value: true },
  };

  return createMockContract({
    name: 'MockToken',
    ...config,
    methods: {
      ...defaultMethods,
      ...(config.methods ?? {}),
    },
  });
}

/**
 * Create a preconfigured mock NFT contract (ERC-721-like).
 */
export function createMockNFTContract(
  config: MockContractConfig = {},
): MockContract {
  const defaultMethods: Record<string, MockMethodConfig> = {
    name: { value: 'Mock NFT' },
    symbol: { value: 'MNFT' },
    tokenURI: { value: 'ipfs://mock-token-uri' },
    ownerOf: { value: '0x0000000000000000000000000000000000000001' },
    balanceOf: { value: 1 },
    approve: { value: true },
    transferFrom: { value: true },
  };

  return createMockContract({
    name: 'MockNFT',
    ...config,
    methods: {
      ...defaultMethods,
      ...(config.methods ?? {}),
    },
  });
}

/**
 * Create a mock contract that always fails.
 */
export function createFailingMockContract(
  error: Error | string = 'Contract call failed',
  config: MockContractConfig = {},
): MockContract {
  return createMockContract({
    name: 'FailingMockContract',
    ...config,
    defaultResponse: {
      shouldFail: true,
      error: normalizeError(error),
    },
  });
}

export default {
  createMockContract,
  createSuccessSimulation,
  createFailureSimulation,
  createMockEventSubscription,
  createMockEventDelivery,
  createMockTokenContract,
  createMockNFTContract,
  createFailingMockContract,
};