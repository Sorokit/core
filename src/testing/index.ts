/**
 * sorokit-core/testing — test utilities for consumers.
 *
 * Import from "@sorokit/core/testing" in your test files.
 * Do NOT import this in production code - it depends on a test runner.
 */
export { createMockFunction, spyOn } from "./mockAbstraction";
export type { MockFunction } from "./mockAbstraction";
export {
  createMockClient,
  createMockWalletAdapter,
  MOCK_PUBLIC_KEY,
  MOCK_NETWORK_CONFIG,
  MOCK_WALLET_STATE,
  MOCK_CONNECTED_WALLET_STATE,
  MOCK_ASSET_BALANCE,
  MOCK_ACCOUNT_INFO,
  MOCK_TX_RESULT,
  MOCK_PREPARED_CALL,
  MOCK_SIMULATE_RESULT,
  MOCK_CONTRACT_CALL_RESULT,
} from "./mockClient";
export type { MockClientConfig, MockClientOverrides } from "./mockClient";
export { setupMockServer, teardownMockServer, setupMockServerScenario } from "./mockServer";
export type { MockServerScenario, MockServerOptions } from "./mockServer";
export {
  createMockContract,
  createMockTokenContract,
  createMockContractFactory,
  createMockSimulationResponse,
  createMockEventDelivery,
  MOCK_CONTRACT_ID,
  MOCK_TOKEN_CONTRACT_ID,
  MOCK_SIMULATION_SUCCESS,
  MOCK_SIMULATION_FAILURE,
  MOCK_CONTRACT_EVENT,
} from "./mockContracts";
export type {
  MockContract,
  MockContractConfig,
  MockContractCallOptions,
  MockContractFactory,
  MockSimulationResponse,
  MockEventDelivery,
  MockEventDeliveryOptions,
} from "./mockContracts";