/**
 * sorokit-core â€” public API
 *
 * Single entry point: createSorokitClient()
 * All functionality is accessed through the returned client object.
 */

// â”€â”€â”€ Entry point â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { createSorokitClient } from "./client/createSorokitClient";
export { chunkRequests, runBatches } from "./network/batchRequests";
export { createRetryPolicy } from "./network/retryPolicy";
export type { RetryPolicy, RetryStrategy } from "./network/retryPolicy";
export { executeWithRetry, isTransientError } from "./network/retryLogic";
export type { RetryAttemptInfo, RetryOptions } from "./network/retryLogic";
export { signWebhookPayload, verifyWebhookSignature } from "./security/webhookSigning";
export { realizedLoss, stopLossTriggered } from "./utilities/stopLoss";
export type { PositionSide } from "./utilities/stopLoss";
export {
  accrueInterest,
  collateralRatioBps,
  isLiquidatable,
} from "./utilities/lending";
export type { LendingPosition } from "./utilities/lending";
export {
  authenticateSep10,
  clearStellarTomlCache,
  clearFederationAddressCache,
  completeSep10Auth,
  deriveKey,
  fetchStellarToml,
  getAuthChallenge,
  getSep6TransactionStatus,
  getSep24TransactionStatus,
  getKycFields,
  getKycStatus,
  initiateDeposit,
  initiateInteractiveDeposit,
  initiateInteractiveWithdraw,
  initiateSep10Auth,
  initiateSep6Transfer,
  initiateSep24Interactive,
  initiateWithdraw,
  monitorTransaction,
  quoteDirectPayment,
  resolveFederatedAddress,
  rotateSecretKey,
  sendDirectPayment,
  submitKycInfo,
  submitSignedChallenge,
  trackDirectPayment,
  trackTransaction,
  trackSep24Transaction,
  validateSecretKey,
  validateSep10Token,
  verifyAuthToken,
  loadIntegration,
  loadKeyManagement,
  loadSoroban,
  loadModule,
  preloadModules,
  isModuleLoaded,
  getLoadedModules,
  LAZY_MODULES,
  loadGovernance,
} from "./lazy";
export {
  pruneExpiredChallenges,
  getPendingChallengesCount,
  clearPendingChallenges,
  CHALLENGE_TTL_MS,
  MAX_PENDING_CHALLENGES,
} from "./integration";
export type {
  AnchorAsset,
  AnchorRequestOptions,
  TrackSep24TransactionOptions,
  AuthToken,
  DerivedStellarKey,
  DirectPaymentAsset,
  DirectPaymentQuoteRequestOptions,
  DirectPaymentReceiver,
  FetchStellarTomlOptions,
  FederationResolverOptions,
  InitiateSep10AuthOptions,
  KycFieldDefinition,
  KycRequestOptions,
  KycSubmissionInfo,
  ResolvedAddress,
  RotateSecretKeyOptions,
  Sep10AuthOptions,
  Sep24FlowAsset,
  Sep24FlowRequestOptions,
  Sep24InteractiveResult,
  Sep6FlowAsset,
  Sep6FlowRequestOptions,
  StellarToml,
} from "./integration";
export type {
  SorokitClient,
  SorokitClientConfig,
  HealthCheckReport,
} from "./client/createSorokitClient";
export {
  checkStellarSdkVersionCompatibility,
  compareStellarSdkVersion,
  parseSemverCore,
  SUPPORTED_STELLAR_SDK_VERSION,
} from "./client/sdkVersionCompatibility";
export type {
  StellarSdkCompatibility,
  ParsedVersion,
} from "./client/sdkVersionCompatibility";

// â”€â”€â”€ Wallet discovery & account linking â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  discoverWallet,
  listLinkedAccounts,
  linkWallet,
  unlinkWallet,
  clearLinkedAccounts,
} from "./wallet/discovery";
export type {
  DiscoveryData,
  LinkedAccount,
  DiscoverWalletOptions,
  ListLinkedAccountsOptions,
  LinkWalletOptions,
} from "./wallet/discovery";

// â”€â”€â”€ Wallet adapters â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  addSignatureToEnvelope,
  collectMultiSignatures,
  createLocalStorageAdapter,
  detectInstalledWallets,
  diagnoseWalletConnection,
  prioritizeWallet,
  recommendWallets,
  removeSignatureFromEnvelope,
  createSigningChallenge,
  mergeSignatures,
  signTransactionOffline,
  getWalletCapabilities,
  WALLET_CAPABILITY_IDS,
  generateDeviceFingerprint,
  evaluateDeviceTrust,
  DEFAULT_TRUST_THRESHOLD,
  WalletAccountManager,
  createAccountManager,
  InMemoryAccountStorage,
  createLocalStorageAccountStorage,
  saveSession,
  restoreSession,
  clearSession,
  isSessionValid,
  saveWalletSession,
  loadWalletSession,
  clearWalletSession,
  DEFAULT_SESSION_KEY,
  DEFAULT_SESSION_TTL_MS,
  encryptSessionPayload,
  decryptSessionPayload,
} from "./wallet";
export type {
  CreateSigningChallengeOptions,
  EnvelopeSignatureInput,
  MergeSignaturesResult,
  PersistenceAdapter,
  SignatureHintInput,
  SigningChallenge,
  SigningDelegationSignature,
  AccountData,
  AccountMetadata as WalletAccountMetadata,
  AccountSwitchListener,
  AccountSwitchUnsubscribe,
  AccountStorageAdapter,
  SessionData,
  WalletConnection,
  SessionPersistenceOptions,
  EncryptedSessionPayload,
} from "./wallet";
export {
  discoverHardwareWallets,
  getHardwareWalletPublicKey,
  signTransactionWithHardwareWallet,
} from "./wallet/hardwareWallet";
export type {
  HardwareWalletAdapter,
  HardwareWalletDevice,
  HardwareWalletCapabilities,
} from "./wallet/hardwareWallet";
export {
  FreighterAdapter,
  LobstrAdapter,
  XBullAdapter,
  HanaAdapter,
  AlbedoAdapter,
  RabetAdapter,
  WalletConnectAdapter,
} from "./wallet/adapters";
export type { WalletConnectAdapterConfig } from "./wallet/adapters";
export type { RabetProvider } from "./wallet/adapters";

// â”€â”€â”€ Wallet types â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { WalletType } from "./wallet/types";
export type {
  DetectedWallet,
  DiagnosticCheck,
  DiagnosticStatus,
  RecommendationCriteria,
  SWKInstance,
  SignTransactionInput,
  WalletAdapter,
  WalletDiagnosticOptions,
  WalletDiagnosticReport,
  WalletFeature,
  WalletState,
  WalletCapability,
  WalletCapabilityId,
  WalletCapabilitySource,
  WalletCapabilities,
} from "./wallet/types";
export type {
  DeviceSignals,
  DeviceFingerprint,
  TrustHistoryEntry,
  TrustScoreOptions,
  TrustEvaluation,
} from "./wallet/deviceTrust";

// â”€â”€â”€ Wallet Status Tracker â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  WalletStatusTracker,
  getAdapterName,
  truncatePublicKey,
  getAriaLabel,
  getStatusColorClass,
} from "./wallet/walletStatusTracker";
export type {
  WalletConnectionStatus,
  WalletStatus,
  WalletStatusListener,
  WalletStatusUnsubscribe,
  WalletStatusTrackerConfig,
} from "./wallet/walletStatusTracker";

// â”€â”€â”€ Signing History â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getSigningHistory,
  exportSigningHistory,
  InMemorySigningHistoryStore,
  DEFAULT_SIGNING_HISTORY_MAX_ENTRIES,
} from "./wallet/signingHistory";
export type {
  SigningRecord,
  SigningHistoryFilter,
  SigningHistoryStore,
  InMemorySigningHistoryStoreOptions,
} from "./wallet/signingHistory";

// â”€â”€â”€ Wallet connection throttling and abuse detection (#506) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  checkThrottle,
  recordConnectionAttempt,
  addToAllowlist,
  addToBlocklist,
  removeRateLimitRule,
  getOriginState,
  resetOriginState,
  detectAbuse,
  getConnectionStats,
  clearThrottlingState,
} from "./wallet/throttlingCore";
export type {
  ThrottlingConfig,
  ThrottleCheckResult,
  OriginRateLimitState,
  ConnectionAttempt,
  RateLimitRule,
  AbuseDetectionResult,
  ConnectionStats,
} from "./wallet/throttlingTypes";
export { RateLimitRuleType } from "./wallet/throttlingTypes";

// â”€â”€â”€ Network â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type { NetworkType } from "./network/config";
export { createConcurrencyLimiter } from "./network/concurrencyLimiter";
export type { ConcurrencyLimiter } from "./network/concurrencyLimiter";
export { resolveNetwork } from "./network/resolveNetwork";
export type { NetworkOverrides } from "./network/resolveNetwork";
export type {
  AssetPrice as SharedAssetPrice,
  PriceFeed as SharedPriceFeed,
  PriceFeedStatus as SharedPriceFeedStatus,
  ResolvedNetworkConfig,
} from "./shared/types";
export {
  checkNetworkHealth,
  AdaptiveRateLimiter,
  adaptiveRateLimiter,
  parseRetryAfter,
  NetworkSwitcher,
  getNetwork,
  setNetwork,
  NETWORK_DEFAULTS,
  ConnectionPool,
  createConnectionPool,
  streamAccountUpdates,
  streamPayments,
} from "./network";
export type {
  AdaptiveRateLimiterOptions,
  RateLimitState,
  RateLimitedResponse,
} from "./network";
export { createConnectionStateMachine } from "./wallet/connectionStateMachine";
export type { WalletConnectionState, WalletConnectionEvent, WalletConnectionStateChange, WalletConnectionStateMachine } from "./wallet/connectionStateMachine";
export {
  MemoryCursorStore,
  LocalStorageCursorStore,
  MemoryEventDeduplicationStorageAdapter,
  LocalStorageEventDeduplicationStorageAdapter,
  PersistentEventDeduplicationStore,
  createCursorStore,
} from "./streaming/cursorStore";
export type {
  CursorStore,
  EventDeduplicationStore,
  EventDeduplicationStorageAdapter,
} from "./streaming/cursorStore";
export type {
  CheckNetworkHealthOptions,
  NetworkEndpointHealth,
  NetworkHealthReport,
  NetworkHealthStatus,
  CustomNetwork,
  NetworkOption,
  NetworkInfo,
  NetworkStatus,
  NetworkSwitchListener,
  NetworkStatusListener,
  NetworkSwitchUnsubscribe,
  NetworkSwitcherConfig,
  ConnectionPoolConfig,
  ConnectionPoolStats,
  HorizonAccountUpdateEvent,
  HorizonPaymentStreamEvent,
  HorizonSSEStreamOptions,
  HorizonSSESubscription,
  EventSourceLike,
  EventSourceFactory,
} from "./network";
export { RateLimitTracker, createRateLimitTracker, executeWithTimeout } from "./network";
export type { RateLimitUsage, RateLimitTrackerOptions } from "./network";
export { setConnectionPool, getConnectionPool } from "./shared/serverFactory";

// â”€â”€â”€ Circuit breaker (#186) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  CircuitBreaker,
  CircuitBreakerRegistry,
  CircuitOpenError,
} from "./network";
export type {
  CircuitBreakerConfig,
  CircuitBreakerMetrics,
  CircuitState,
  CircuitStateChangeEvent,
} from "./network";

// â”€â”€â”€ Account types & utilities â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { evaluateBalanceAlerts } from "./account/balanceAlerts";
export { createBalanceAlert } from "./account/createBalanceAlert";
export type { BalanceAlertConfig } from "./account/createBalanceAlert";
export {
  BalanceNotificationMonitor,
  createBalanceNotificationMonitor,
  getBalanceChanges,
} from "./account/balanceNotifications";
export type {
  BalanceChangeNotification,
  BalanceThresholdNotification,
  BalanceThresholdRule,
  BalanceChangeListener,
  BalanceThresholdListener,
  BalanceNotificationMonitorOptions,
} from "./account/balanceNotifications";
export { getAccountsBatch } from "./account/getAccountsBatch";
export type {
  AccountBatchEntry,
  AccountBatchResult,
  GetAccountsBatchOptions,
  GetAccountsBatchWithMetadataOptions,
} from "./account/getAccountsBatch";
export type { AssetBalanceFilter } from "./account/getAssetBalances";
export { getMultipleAssetBalances } from "./account/getMultipleAssetBalances";
export type { MultipleAssetBalancesResult } from "./account/getMultipleAssetBalances";
export { streamAccount } from "./account/streamAccount";
export type { AccountStreamConfig } from "./account/streamAccount";
export { subscribeToAccountEvents } from "./account/subscriptions";
export type {
  AccountEvent,
  AccountEventSubscription,
  AccountEventTransport,
  AccountEventType,
  AccountSubscriptionOptions,
} from "./account";
export { setSponsor, removeSponsor } from "./account/sponsorship";
export { linkAccountToDid, verifyDidOwnership } from "./account/didAssociation";
export type {
  DidAssociation,
  DidDocument,
  DidOwnershipVerification,
  DidResolver,
  OwnershipProof,
} from "./account/didAssociation";
export type {
  AccountInfo,
  AccountMetadata,
  AssetBalance,
  BalanceAlert,
  BalanceAlertCondition,
  BalanceAlertRule,
  SponsorshipResult,
} from "./account/types";
// Standalone account functions for use without a client instance
export { getAccount } from "./account/getAccount";
export { getOffers, getTrades } from "./account/dexActivity";
export type {
  DexActivityOptions,
  DexActivityResult,
  DexAsset,
  DexAssetAmount,
  OfferInfo,
  TradeInfo,
} from "./account/dexActivity";
export { getBalances } from "./account/getBalances";
export { getAssetBalances } from "./account/getAssetBalances";
export {
  rotateAccountKey,
  setAccountRecovery,
  recoverAccountKeys,
  isValidStellarPublicKey,
} from "./account/keyRotation";
export type {
  RotateAccountKeyParams,
  SetAccountRecoveryParams,
  RecoverAccountKeysParams,
  RecoveryReplacementSigner,
} from "./account/keyRotation";
export {
  recordKeyRotation,
  getKeyRotationHistory,
  detectSuspiciousRotationPattern,
  clearKeyRotationAuditLog,
} from "./account/keyRotationAudit";
export type {
  KeyRotationAuditEntry,
  KeyRotationStatus,
  GetKeyRotationHistoryOptions,
} from "./account/keyRotationAudit";
export {
  getAccountActivitySummary,
  clearAccountActivitySummaryCache,
  DEFAULT_ACTIVITY_SUMMARY_CACHE_TTL_MS,
} from "./account/getAccountActivitySummary";
export type {
  ActivityPeriod,
  AssetActivity,
  CounterpartyActivity,
  AccountActivitySummary,
  GetAccountActivitySummaryOptions,
} from "./account/getAccountActivitySummary";

// â”€â”€â”€ Batch account operations (#514) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  bulkCreateTrustlines,
  bulkSendPayments,
  bulkRotateKeys,
  runBatchOperations,
} from "./account/batchOperations";
export type {
  BatchOperation,
  BatchRunner,
  BatchOperationResult,
  BatchOperationStatus,
  BatchProgress,
  BatchExecutorConfig,
  BatchExecutionReport,
  BulkTrustlineResult,
  BulkCreateTrustlineOp,
  BulkCreateTrustlinesInput,
  BulkPaymentOp,
  BulkSendPaymentsInput,
  BulkPaymentResult,
  BulkRotateKeyOp,
  BulkRotateKeysInput,
  BulkRotateKeyResult,
} from "./account/batchOperations";

// â”€â”€â”€ Transaction validation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  createHashMemo,
  createIdMemo,
  createReturnMemo,
  createTextMemo,
  DEFAULT_VALIDATION_RULES,
  validateTransactionXdr,
  USDC_MAINNET_ISSUER,
  USDC_TESTNET_ISSUER,
  USDT_MAINNET_ISSUER,
  EURC_MAINNET_ISSUER,
  EURC_TESTNET_ISSUER,
  nativeAsset,
  usdcAsset,
  usdtAsset,
  eurcAsset,
} from "./transaction";
export { createTransactionBuilderSchema, validateTransactionBuilder, validateTransactionOperations } from "./transaction/builderValidation";
export type { TransactionBuilderFieldRule, TransactionBuilderSchema, TransactionBuilderValidationIssue } from "./transaction/builderValidation";
export {
  TransactionSizeTracker,
  createTransactionSizeTracker,
  assessTransactionXdrSize,
  MAX_OPERATIONS,
  RECOMMENDED_MAX_OPERATIONS,
  RECOMMENDED_MAX_BYTES,
  MAX_XDR_BYTES,
  XDR_WARNING_BYTES,
} from "./transaction/transactionSizeTracker";
export type {
  TransactionSizeWarning,
  TransactionSizeWarningCode,
  TransactionSizeSnapshot,
  TransactionSizeTrackerOptions,
  XdrSizeAssessment,
} from "./transaction/transactionSizeTracker";
export type { SorokitMemo } from "./transaction";
export type {
  TransactionValidationFinding,
  TransactionValidationReport,
  ValidationRules,
} from "./transaction/validateTransactionXdr";
export { validateDestination } from "./transaction/validateDestination";
export type {
  DestinationValidationResult,
  ValidateDestinationOptions,
} from "./transaction/validateDestination";
export {
  buildMultiSigEnvelope,
  collectSignature,
  validateMultiSigThreshold,
} from "./transaction/multiSig";
export type {
  MultiSigSigner,
  MultiSigEnvelopeParams,
  MultiSigEnvelope,
} from "./transaction/types";
export { verifyTransactionSignatures } from "./transaction/witnessValidation";
export type {
  SignatureValidationResult,
  WitnessValidationResult,
} from "./transaction/witnessValidation";

// â”€â”€â”€ Transaction signing coordination (#586) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  createSigningRequest,
  addSignature,
  isComplete,
  getSigningStatus,
  serializeSigningRequest,
  deserializeSigningRequest,
} from "./transaction/signingCoordinator";
export type {
  SigningRequest,
  SigningStatus,
} from "./transaction/signingCoordinator";

// â”€â”€â”€ Time-locked transaction scheduling (#587) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  buildTimeLockTransaction,
  getTimeLockedTransactionStatus,
  validateTimeBounds,
} from "./transaction/timeLocks";
export type {
  TimeBounds,
  TimeLockExecutionStatus,
  TimeLockTransactionOptions,
} from "./transaction/timeLocks";

// â”€â”€â”€ Transaction cost forecasting (#588) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  forecastTransactionCost,
  compareCosts,
  suggestOptimization,
  analyzeBatchCost,
} from "./transaction/costForecasting";
export type {
  CostForecast as TransactionCostForecast,
  CostComparison,
  OptimizationSuggestion,
} from "./transaction/costForecasting";

// â”€â”€â”€ Batch transaction submission (#589) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  submitBatch,
  generateRollbackInstructions,
  wasAtomicExecuted,
  suggestRetryStrategy,
  getTransactionStatus as getBatchTransactionStatus,
} from "./transaction/batchSubmitter";
export type {
  BatchTransactionStatus as TransactionBatchStatus,
  BatchTransactionStatus,
  BatchConfig,
  BatchConfig as BatchSubmissionOptions,
  BatchSubmissionOptions as BatchSubmissionConfig,
  BatchSubmissionResult,
  RollbackInstruction,
} from "./transaction/batchSubmitter";

// â”€â”€â”€ Transaction types â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type {
  FeeEstimate,
  FeeEstimateInput,
  FeeEstimateOptions,
  FeeTiers,
  CongestionFeeEstimate,
  TransactionPriority,
  PriorityMultipliers,
} from "./transaction/estimateFee";
export {
  calculateFeeTiers,
  fetchCongestionFeeEstimate,
  calculateAdaptiveFeeTtl,
  recordFeeEstimate,
  getFeeHistory,
  clearFeeHistory,
  ADAPTIVE_FEE_TTL_MIN_MS,
  ADAPTIVE_FEE_TTL_MAX_MS,
  ADAPTIVE_FEE_TTL_INTERMEDIATE_MS,
  FEE_HISTORY_MAX_ENTRIES,
  DEFAULT_PRIORITY_MULTIPLIERS,
} from "./transaction/estimateFee";
export {
  FeeSurgeDetector,
  createFeeSurgeDetector,
} from "./transaction/feeSurgeDetection";
export type {
  FeeSample,
  FeeSurgeEvent,
  FeeStatistics,
  FeeSurgeDetectorOptions,
  FeeSurgeListener,
} from "./transaction/feeSurgeDetection";
export {
  findSwapPath,
  buildPathPaymentTransaction,
  describeRouterSwapFailure,
  discoverPaymentPaths,
  clearPathDiscoveryCache,
  DEFAULT_PATH_DISCOVERY_CACHE_TTL_MS,
  buildOptimizedSplitPaymentPlan,
} from "./transaction/pathPayment";
export type {
  SwapRoute,
  SwapRouteAsset,
  FindSwapPathOptions,
  BuildPathPaymentParams,
  DiscoveredPaymentPath,
  PaymentPathDiscoveryResult,
  DiscoverPaymentPathsOptions,
  PaymentRouteQuote,
  SplitPaymentLeg,
  SplitPaymentPlan,
  SplitPaymentOptions,
} from "./transaction/pathPayment";
export {
  TrustlineManager,
  createTrustlineManager,
  createTrustline,
} from "./transaction/trustlineManager";
export type {
  TrustlineManagerOptions,
  CreateTrustlineResult,
} from "./transaction/trustlineManager";
export {
  serializeContractDataKey,
  equalContractDataKeys,
} from "./soroban/contractData";
export type { ContractDataKey } from "./soroban/contractData";
export { StreamEventEmitter } from "./streaming/streamEventEmitter";
export type {
  StreamEventMap,
  StreamEventListener,
  StreamEventUnsubscribe,
} from "./streaming/streamEventEmitter";
export { streamTransactions } from "./transaction/streamTransactions";
export {
  streamTransactionsSSE,
  buildTransactionSSEUrl,
} from "./transaction/streamTransactionsSSE";
export {
  buildPathPayment,
  checkTrustlines,
  buildBulkTrustlines,
  validateTrustline,
  getBulkTrustlines,
  buildBulkTrustlineTransaction,
} from "./transaction/index";
export type { TrustlineState } from "./transaction/index";
export { compareFeeAcrossNetworks } from "./transaction/index";
export type { NetworkFeeResult } from "./transaction/index";
export type {
  TransactionPage,
  TransactionStreamConfig,
} from "./transaction/streamTransactions";
export {
  TRANSACTION_CONTEXT_TTL_MS,
  createTransactionContext,
} from "./transaction/transactionContext";
export type {
  TransactionBuilderContext,
  SequenceValidationResult,
} from "./transaction/transactionContext";
export { buildAccountMerge, validateMemoPolicy } from "./transaction";
export type { AccountMergeOptions } from "./transaction";
export {
  evaluateTrustlineApproval,
  buildApprovedTrustlineTransaction,
  analyzeTransactionCosts,
  summarizeTransactionCosts,
  forecastTransactionCosts,
  reverseTransaction,
  issueRefund,
} from "./transaction";
export type {
  TrustlineApprovalPolicy,
  TrustlineApprovalDecision,
  ApprovedTrustlineBuild,
  TransactionCostRecord,
  TransactionCostAnalysis,
  CostSummary,
  PlannedOperation,
  CostForecast,
  RefundParams,
  RefundDetails,
} from "./transaction";

// â”€â”€â”€ Fee-bump transactions (#398) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { buildFeeBumpTransaction } from "./transaction/feeBumpTransaction";
export {
  buildEscrowTransaction,
  validateEscrow,
  validateEscrowAction,
  createEscrowRelease,
  createEscrowRefund,
  createEscrowDispute,
  isEscrowExpired,
  calculateAdaptiveFee,
} from "./transaction";
export type {
  EscrowAction,
  EscrowState,
  EscrowTiming,
  EscrowParams,
  EscrowValidation,
  AdaptiveFeeOptions,
} from "./transaction";

// â”€â”€â”€ Webhook support (#395) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  registerWebhook,
  unregisterWebhook,
  listWebhooks,
  clearWebhooks,
  triggerWebhooks,
  dispatchTransactionEvent,
  verifySignature,
} from "./transaction/webhooks";
export type {
  WebhookEventType,
  TransactionWebhookEvent,
  LegacyWebhookEventType,
  WebhookRegistration,
  WebhookPayload,
  WebhookEventDetails,
} from "./transaction/webhooks";

// â”€â”€â”€ Payment notifications (fix.md) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  registerPaymentWebhook,
  unregisterPaymentWebhook,
  listPaymentWebhooks,
  clearPaymentWebhooks,
  triggerPaymentNotifications,
  dispatchPaymentNotification,
  generatePaymentEventId,
  isPaymentNotificationEvent,
  PAYMENT_NOTIFICATION_EVENTS,
} from "./transaction/paymentNotifications";
export type {
  PaymentNotificationEvent,
  PaymentWebhookOptions,
  PaymentWebhookPayload,
  PaymentWebhookRegistration,
  PaymentNotificationInput,
  PaymentNotificationChannel,
  PaymentDeliveryFailure,
  PaymentDeliveryFailureCallback,
  DispatchPaymentNotificationOptions,
  DispatchPaymentNotificationHandler,
} from "./transaction/paymentNotifications";
export {
  DEFAULT_PRICE_CACHE_TTL_MS,
  exportTransactionHistory,
  getAssetPrice,
  queryTransactionHistory,
  formatTransactionsToCsv,
  formatTransactionsToJson,
  normalizeAsset,
  normalizePrice,
  StaticPriceFeed,
  subscribeToTransactionEvents,
  subscribePrices,
  WebSocketPriceProvider,
  computeBackoffDelay,
} from "./transaction";
export type {
  PriceUpdate,
  PriceSubscription,
  PriceSubscriptionProvider,
  PriceSubscriptionOptions,
  WebSocketPriceProviderOptions,
} from "./transaction";
export type {
  CostBasisLot,
  CostBasisOptions,
  ExportFormat,
  ExportedTransaction,
  ExportTransactionHistoryOptions,
  GetAssetPriceOptions,
  PriceFeed,
  PriceFeedStatus,
  TransactionEvent,
  TransactionEventSubscription,
  TransactionEventTransport,
  TransactionEventType,
  TransactionSubscriptionOptions,
} from "./transaction";
export type {
  TransactionHistorySortField,
  TransactionHistorySort,
  TransactionHistoryQuery,
  TransactionHistoryResult,
} from "./transaction/queryTransactionHistory";
export type {
  AccountCreateParams,
  AtomicSwapParams,
  MemoType,
  MemoParams,
  MemoValidationRule,
  MemoValidationConfig,
  PathPaymentMode,
  PathPaymentParams,
  PaymentParams,
  ReverseTransactionParams,
  TransactionResult,
  TransactionStatus,
  TrustlineParams,
} from "./transaction/types";

// â”€â”€â”€ Asset pair trading logic (#209, #354) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  createAssetPair,
  getPairPrice,
  getMultiplePairPrices,
  hasSufficientLiquidity,
  getTradingPaths,
  hasExistingPair,
  resetPairRegistry,
} from "./transaction/assetPairs";
export type { AssetPair, PairPrice } from "./transaction/assetPairs";
export {
  validateTransaction,
  validateTransactionBatch,
} from "./transaction/validateTransaction";
export type {
  ValidationIssue,
  TransactionValidationContext,
  CustomValidationRule,
  ParsedOperation,
} from "./transaction/validateTransaction";
export { validateTransactionOffline } from "./transaction/validateTransactionOffline";
export type {
  OfflineValidationIssue,
  OfflineValidationReport,
  OfflineValidationOptions,
} from "./transaction/validateTransactionOffline";
export {
  saveTransactionTemplate,
  loadTemplate,
  listTransactionTemplates,
  deleteTransactionTemplate,
  clearTransactionTemplates,
  InMemoryTransactionTemplateStore,
} from "./transaction";
export type {
  TransactionTemplate,
  TransactionTemplateKind,
  TransactionTemplateStore,
  TemplateParamValue,
} from "./transaction";
// Standalone transaction functions for use without a client instance
export {
  submitTransaction,
  clearReplayProtection,
  getReplayProtectionStats,
} from "./transaction/submitTransaction";
export type { ReplayProtectionStats } from "./transaction/submitTransaction";
export {
  checkMainnetSafety,
  extractTransactionTotalXlm,
  isMainnetNetwork,
  enableMainnet,
  disableMainnet,
  isMainnetEnabled,
  guardMainnetInDevMode,
  DEFAULT_MAINNET_SAFETY_THRESHOLD_XLM,
  MAINNET_NETWORK_PASSPHRASE,
} from "./shared/mainnetSafety";
export type { MainnetSafetyOptions } from "./shared/mainnetSafety";
export { getTransactionStatus } from "./transaction/status";
export { buildSetOptionsTransaction } from "./transaction/setOptions";
export {
  buildManageOffer,
  buildSetOptions,
  ManageOfferBuilder,
  SetOptionsBuilder,
} from "./transaction/builders";
export type {
  FluentBuilderContext,
  ManageOfferPrice,
  SetOptionsFlags,
} from "./transaction/builders";
export { buildAtomicSwap } from "./transaction/atomicSwap";
export type { SetOptionsParams } from "./transaction/types";

// â”€â”€â”€ Claimable balances (#543) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  buildCreateClaimableBalance,
  buildClaimClaimableBalance,
  buildCreateClaimableBalanceOperation,
  buildClaimClaimableBalanceOperation,
  validateClaimableAmount,
  validateClaimantAddress,
  validateClaimableBalanceId,
  validateClaimPredicate,
  validateCreateClaimableBalanceParams,
} from "./transaction/claimableBalance";
export type {
  ClaimPredicateType,
  ClaimPredicateInput,
  CreateClaimableBalanceParams,
  ClaimClaimableBalanceParams,
} from "./transaction/types";

// â”€â”€â”€ Bump sequence (#554) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  buildBumpSequenceTransaction,
  buildBumpSequenceOperation,
  validateBumpSequenceValue,
} from "./transaction/bumpSequence";
export type { BumpSequenceParams } from "./transaction/types";

// â”€â”€â”€ Fluent multi-operation builder (#542) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type {
  ComposeBuilder,
  ComposeOptions,
  ComposeNetwork,
  ComposeAssetInput,
  ComposePaymentParams,
  ComposeTrustlineParams,
  ComposeCreateAccountParams,
  ComposeOfferParams,
  ComposePathPaymentParams,
  ComposeClaimableBalanceParams,
  FeeEstimateMode,
  PendingComposeOperation,
} from "./transaction/compose";
export { clearBuildSequenceCache } from "./transaction/buildHelpers";

// â”€â”€â”€ Soroban simulator (#210) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { SorobanSimulator } from "./soroban/simulator";
export type {
  SimulatedMethodResult,
  SorobanSimulatorOptions,
} from "./soroban/simulator";
export { setSorobanSimulator } from "./shared/serverFactory";

// â”€â”€â”€ Soroban real-time event streaming (#541) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { streamContractEventsRealTime } from "./soroban/streamContractEventsRealTime";
export {
  EventIndex,
} from "./soroban/eventIndex";

// â”€â”€â”€ Soroban types â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { simulateContractSafe } from "./soroban/simulateContractSafe";
export type {
  SafeSimulationResult,
  SimulateContractSafeOptions,
} from "./soroban/simulateContractSafe";
export {
  decodeAbiValue,
  decodeContractValue,
  encodeAbiValue,
  encodeContractArgs,
  serializeCustomType,
} from "./soroban/contractEncoding";
export { validateContractData } from "./soroban";
export {
  detectTokenStandard,
  clearTokenStandardCache,
  routeTokenOperation,
  routeDetectedTokenOperation,
  toFractionalShareUnits,
  fromFractionalShareUnits,
} from "./soroban/tokenStandard";
export type {
  TokenStandard,
  TokenStandardInfo,
  TokenStandardDetectionOptions,
  TokenStandardHandlers,
} from "./soroban/tokenStandard";
export { createInvocationLogger } from "./soroban/invocationLogger";
export type { InvocationLogger, InvocationLoggerOptions, InvocationLogEntry, InvocationStatus } from "./soroban/invocationLogger";
export {
  classifySorobanRpcError,
  extractRpcErrorMessage,
  mapSorobanRpcError,
  mapSorobanRpcResult,
  mapSorobanRpcErrorAlias,
} from "./soroban/rpcErrorMapper";
export type { SorobanRpcErrorPayload } from "./soroban/rpcErrorMapper";
export {
  recordSorobanError,
  getErrorPatternStats,
  resetErrorPatternAnalytics,
} from "./soroban/errorPatternAnalytics";
export type { ErrorPatternSample, ErrorPatternStats } from "./soroban/errorPatternAnalytics";
export type {
  ContractDataType,
  ContractDataValidationIssue,
  ContractDataValidationResult,
} from "./soroban";
export { parseContractResult } from "./soroban/parseContractResult";
export {
  getContractMethods,
  parseContractSchema,
  validateContractArgs,
} from "./soroban/contractMetadata";
export type {
  ContractSchema,
  ContractMethodSchema,
  ContractMethodParam,
} from "./soroban/contractMetadata";
// â”€â”€â”€ Contract version detection & upgrade hook (#393) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getContractVersion,
  getContractVersionHistory,
  invalidateContractVersionCache,
  resetContractVersionTracking,
} from "./soroban/contractVersion";
export type {
  ContractVersionHistoryEntry,
  ContractVersionInfo,
  ContractUpgradeEvent,
  OnContractUpgrade,
  ContractVersionOptions,
} from "./soroban/contractVersion";
// â”€â”€â”€ Contract metadata versioning & compatibility (fix.md) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  computeContractMetadataFingerprint,
  buildContractMetadataSnapshot,
  checkContractMetadataCompatibility,
  checkStaleContractMetadata,
  applyContractMetadataMigration,
  invalidateContractMetadataForIncompatibility,
  invalidateCachedContractMetadata,
} from "./soroban/contractMetadataCompatibility";
export type {
  ContractMetadataVersion,
  ContractMetadataSnapshot,
  ContractMetadataChange,
  ContractMetadataChangeKind,
  ContractMetadataCompatibilityStatus,
  ContractMetadataCompatibilityReport,
  ContractMetadataMigration,
  ContractMetadataMigrationHook,
  ContractMetadataMigrationResult,
  BuildMetadataSnapshotInput,
  CheckCompatibilityInput,
  StaleMetadataCheckInput,
  StaleMetadataCheckResult,
  InvalidateMetadataInput,
} from "./soroban/contractMetadataCompatibility";
// â”€â”€â”€ Contract error decoding (#391) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  decodeContractError,
  DEFAULT_CONTRACT_ERROR_MAP,
  FACTORY_CONTRACT_ERRORS,
  ROUTER_CONTRACT_ERRORS,
  FACTORY_ERROR_CODES,
  ROUTER_ERROR_CODES,
} from "./soroban/contractErrors";
export type {
  ContractErrorInfo,
  ContractErrorMap,
  DecodedContractError,
} from "./soroban/contractErrors";
export { ContractInteractionBuilder, createContractInteractionBuilder } from "./soroban";
export type {
  ContractInteractionBuilderConfig,
  ArgumentField,
  MethodSelection,
  GeneratedCallCode,
  BuilderState,
  BuilderStateListener,
  BuilderStateUnsubscribe,
} from "./soroban";
export { invokeContract } from "./soroban/invokeContract";
export type { InvokeContractOptions } from "./soroban/invokeContract";
export {
  withExecutionPolicy,
  cleanupAllExecutionPolicies,
} from "./soroban/contractCallExecutionPolicy";
export type {
  ContractCallExecutionPolicy,
  TimeoutRecoveryStrategy,
} from "./soroban/contractCallExecutionPolicy";
export {
  recordContractInvocation,
  queryContractAuditLog,
  exportAuditLogAsJson,
  exportAuditLogAsCsv,
  clearContractAuditLog,
} from "./soroban/contractAuditTrail";
export type {
  ContractAuditEntry,
  ContractAuditFilter,
  ContractAuditStatus,
} from "./soroban/contractAuditTrail";
// â”€â”€â”€ Contract dependency resolution (#498) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  ContractDependencyResolver,
  createDependencyResolver,
  getDefaultResolver,
  parseVersionConstraint,
  satisfiesVersion,
} from "./soroban/contractDependencyResolver";
export type {
  ContractDependency,
  ContractMetadata,
  DependencyNode,
  DependencyGraph,
  VersionConflict,
  ResolutionResult,
  VersionConstraint,
  DependencyResolverConfig,
} from "./soroban/contractDependencyResolver";
// â”€â”€â”€ Contract storage migration (#519) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  StorageMigrationManager,
  createStorageMigrationManager,
  getDefaultStorageMigrationManager,
  registerStorageMigration,
  applyStorageMigration,
  rollbackStorageMigration,
  getStorageMigrationStatus,
  listStorageMigrations,
} from "./soroban/storageMigration";
export type {
  StorageVersion,
  StorageMigration,
  MigrationStatus,
  MigrationResult,
  MigrationRegistry,
  MigrationConfig,
} from "./soroban/storageMigration";
export { buildContractDeploy } from "./soroban/deployContract";
export {
  validateDeployConfig,
  collectDeployConfigIssues,
  formatDeployConfigIssues,
  DEPLOY_SALT_BYTES,
} from "./soroban/validateDeployConfig";
export type {
  DeployConfigInput,
  DeployConfigIssue,
  ValidatedDeployConfig,
} from "./soroban/validateDeployConfig";
export {
  decodeContractEvent,
} from "./soroban/decodeContractEvent";
export { getFactoryStatistics } from "./soroban/factoryStatistics";
export type {
  FactoryStatistics,
  FactoryStatisticsSource,
} from "./soroban/factoryStatistics";
export {
  createContractReadCacheKey,
  invalidateContractReadCache,
} from "./soroban/contractCallIdentity";
export type { BuildContractDeployOptions } from "./soroban/deployContract";
export { invokeBatchContracts } from "./soroban/invokeBatchContracts";
export {
  simulateTransaction,
  simulateTransactionBatch,
  extractResourceUsage,
  validateResourceUsageResponse,
} from "./soroban/simulateTransaction";
export type {
  BatchSimulationResult,
  SimulateTransactionOptions,
  ExtractResourceUsageOptions,
  ResourceUsageValidationResult,
} from "./soroban/simulateTransaction";
export { getNftMetadata, clearNftMetadataCache } from "./soroban/nftMetadata";
export type { NftMetadata, NftMetadataOptions } from "./soroban/nftMetadata";
export {
  andEventFilters,
  calculateRate,
  countByType,
  filterContractEvents,
  groupByTime,
  orEventFilters,
  queryContractEvents,
  streamContractEvents,
  subscribeContractEvents,
  DEFAULT_RECOVERY_WINDOW_MS,
} from "./soroban/subscribeContractEvents";
export { analyzeCallOptimization } from "./soroban/callOptimization";
export {
  captureContractState,
  snapshotContractState,
  diffContractState,
  diffSnapshots,
  inspectContractInvocation,
} from "./soroban/stateSnapshots";
export type {
  ContractStateEntry,
  ContractStateSnapshot,
  ContractStateChange,
  ContractStateDiff,
  ContractStateReader,
} from "./soroban/stateSnapshots";
export {
  optimizeContractArgs,
  analyzeArgumentEncoding,
} from "./soroban/optimizeArgs";
export type {
  ArgumentEncodingStats,
  OptimizedContractArgs,
} from "./soroban/optimizeArgs";
export {
  createClaimCommitment,
  createProofEnvelope,
  configureZeroKnowledgeVerificationLimits,
  verifyProof,
  validatePrivateTransaction,
} from "./privacy/zeroKnowledge";
export type {
  ProofBytes,
  ProofStatement,
  SelectiveDisclosure,
  ZeroKnowledgeProof,
  ProofVerificationContext,
  ZeroKnowledgeVerifier,
  ZeroKnowledgeVerificationLimits,
  PrivateTransactionValidationResult,
} from "./privacy/zeroKnowledge";
export { DEFAULT_ZERO_KNOWLEDGE_VERIFICATION_LIMITS } from "./privacy/zeroKnowledge";
export type {
  CallOptimizationReport,
  CallOptimizationSuggestion,
  OptimizationPriority,
  OptimizationSuggestionType,
} from "./soroban/callOptimization";
export type {
  ContractEvent,
  EventFilterPredicate,
  ContractEventFilter,
  ContractEventSubscriptionOptions,
} from "./soroban/subscribeContractEvents";
export type {
  BatchContractInvocation,
  BatchContractResult,
  ContractAbi,
  ContractAbiField,
  ContractAbiMethod,
  ContractAbiTypeDescriptor,
  ContractAuthorizationRequirement,
  ContractCallResult,
  ContractInvokeParams,
  ContractMethod,
  ContractMethodInput,
  ContractMethodVisibility,
  ContractReadParams,
  ContractResultType,
  ParsedContractResult,
  PreparedContractCall,
  SimulateTransactionResult,
  SorobanSimulationFeeBreakdown,
  SorobanSimulationResourceUsage,
  SorobanPollConfig,
} from "./soroban/types";

// â”€â”€â”€ Storage expiration tracking (#502) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  calculateStorageRent,
  renewContractStorage,
} from "./soroban/storageExpiration";

// â”€â”€â”€ Response system â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// â”€â”€â”€ Transaction scheduler (#453) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  scheduleTransaction,
  cancelSchedule,
  getSchedule,
  listSchedules,
  processDueSchedules,
  InMemoryScheduleStore,
} from "./transaction/scheduler";
export type {
  TransactionSchedule,
  ScheduleStatus,
  ScheduleStore,
  SchedulerConfig,
  ScheduleResult,
} from "./transaction/scheduler";

// â”€â”€â”€ Anomaly detection (#454) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  detectAnomaly,
  createAnomalyDetector,
} from "./account/anomalyDetection";
export type {
  TransactionRecord,
  AnomalyThresholds,
  AnomalyResult,
  AnomalyFlag,
  AnomalyAlert,
  AnomalyAlertCallback,
} from "./account/anomalyDetection";

// â”€â”€â”€ Balance reconciliation (#459) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { reconcileBalances } from "./account/reconcileBalances";
export type {
  AccountBalance,
  ExchangeRate,
  ReconciliationResult,
  AccountPosition,
  Discrepancy,
  ReconcileOptions,
} from "./account/reconcileBalances";

// â”€â”€â”€ Account attestation and credential management (#508) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  issueAttestation,
  verifyAttestation,
  revokeAttestation,
  isAttestationRevoked,
  clearAttestationState,
} from "./account/attestationCore";
export {
  getAccountAttestations,
  storeAccountAttestation,
  removeAccountAttestation,
  clearAccountAttestations,
} from "./account/attestationQueries";
export type {
  AccountAttestation,
  CredentialMetadata,
  GetAccountAttestationsFilter,
  AttestationVerificationResult,
  IssueAttestationOptions,
  RevocationEntry,
} from "./account/attestationTypes";

export { SDK_VERSION } from "./shared/constants";
export {
  createI18n,
  translateMessage,
  localizeError,
  DEFAULT_LOCALE,
  EN_TRANSLATIONS,
  ES_TRANSLATIONS,
} from "./shared/i18n";
export type {
  I18n,
  I18nConfig,
  MessageKey,
  TranslationCatalog,
  TranslationMap,
  LocalizedError,
  SupportedLocale,
} from "./shared/i18n";
export type { SorokitCache } from "./shared/cache";
export { createInMemoryCache, invalidateContractState } from "./shared/cache";

// â”€â”€â”€ Cache invalidation and TTL management (#597) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  CacheInvalidationManager,
  createCacheInvalidationManager,
  calculateAdaptiveTtl,
  getBaseTtl,
  getAffectedCacheKeys,
  invalidateAccountCachesForTransaction,
  createInvalidationPattern,
} from "./shared/cacheInvalidation";
export type {
  InvalidationStrategy,
  InvalidationStrategyConfig,
  DataType,
  CacheKeyMapping,
  StateModifyingOperation,
  HorizonInvalidationEvent,
  CacheInvalidationConfig,
  InvalidationStats,
} from "./shared/cacheInvalidation";

export {
  createInvalidationConflictResolver,
  lastWriteWins,
} from "./shared/conflictResolution";
export type {
  CacheInvalidationMessage,
  ConflictStrategy,
  ConflictResolverConfig,
  ConflictResolverStats,
  InvalidationConflictResolver,
  ConflictResolutionOutcome,
  ConflictResolutionResult,
} from "./shared/conflictResolution";

export { createTracedLogger } from "./shared/logger";
export type { LogLevel, LoggerOptions, SorokitLogger } from "./shared/logger";
export {
  SorokitErrorCategory,
  SorokitErrorCode,
  assertNever,
  assertOk,
  attachTraceId,
  err,
  isErr,
  isErrorCode,
  isOk,
  ok,
  toSorokitResult,
} from "./shared/response";
export type {
  RecoveryAttempt,
  RecoveryGuidance,
  SorokitError,
  SorokitErrorContext,
  SorokitErrorOptions,
  SorokitResult,
} from "./shared/response";
export {
  AssetMappingRegistry,
  assetMappingRegistry,
  unwrapAssetFromSoroban,
  wrapAssetForSoroban,
} from "./soroban/assetBridge";
export type {
  AssetBridgeAdapter,
  AssetBridgeOperationOptions,
  AssetIdentifier,
  AssetMapping,
} from "./soroban/assetBridge";
export { generateTraceId, TokenBucketRateLimiter } from "./shared/utils";
export type {
  EndpointRateLimitConfig,
  RateLimiterBucketMetrics,
  RateLimiterMetricEvent,
  RateLimiterMetrics,
  RateLimiterEventType,
} from "./shared/utils";

// â”€â”€â”€ Token validation utilities (#352) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// validateAssetCode and validateAssetIssuer are re-exported from the centralised
// validation module below (they supersede the void-returning variants here).
export {
  validateTokenAsset,
  isSameAsset,
  normalizePairId,
} from "./shared/validateToken";
export type { TokenAsset } from "./shared/validateToken";

// â”€â”€â”€ Amount formatting and parsing (#616, #1085) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { formatAmount, parseAmount, DEFAULT_ASSET_DECIMALS } from "./shared/amountFormatter";
export type { FormatAmountOptions, ParseAmountOptions, ParsedAmount } from "./shared/amountFormatter";

// â”€â”€â”€ Asset registry (#614) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getAssetInfo,
  registerAsset,
  unregisterAsset,
  listKnownAssets,
  canonicalAssetId,
} from "./shared/assetRegistry";
export type { AssetInfo, AssetMetadata } from "./shared/assetRegistry";

// â”€â”€â”€ Transaction simulation and safe execution preview (#612) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { previewTransaction } from "./transaction/simulationPreview";
export type {
  TransactionPreview,
  PreviewTransactionOptions,
  PreviewAsset,
  BalanceEffect,
  StateChange,
  PreviewSummaryLine,
} from "./transaction/simulationPreview";

// â”€â”€â”€ Distributed tracing (#212) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getTraceContext,
  createTraceContext,
  createTracedFetch,
  createAutoTracedFetch,
  setTraceContext,
} from "./shared/tracing";
export type { TraceContext, TraceContextOptions } from "./shared/tracing";

// â”€â”€â”€ Metrics & performance profiling (#397) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  clearMetrics,
  getMetrics,
  metricsCollector,
  recordMetric,
  withMetrics,
  configureProfiling,
  isProfilingEnabled,
  profileOperation,
  getPerformanceMetrics,
  exportPerformanceMetrics,
  resetPerformanceMetrics,
  DEFAULT_MAX_METRIC_ENTRIES,
  Counter,
  Timer,
  createCounter,
  startTimer,
} from "./shared/metrics";
export type {
  MetricEntry,
  MetricSummary,
  MetricsFilter,
  ProfilingConfig,
  PerformanceMetricsReport,
} from "./shared/metrics";

// â”€â”€â”€ Transaction bundles (#457) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  createTransactionBundle,
  resolveExecutionOrder,
  areDependenciesMet,
  findNextExecutableStep,
  updateStepStatus,
  recalculateBundleStatus,
  recoverBundle,
} from "./transaction/bundles";
export type {
  BundleStep,
  BundleStepStatus,
  BundleStatus,
  TransactionBundle,
  CreateBundleOptions,
} from "./transaction/bundles";

// â”€â”€â”€ Forecasting, storage analysis, and congestion monitoring â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  forecastBalance,
  forecastAccountBalance,
} from "./account/balanceForecast";
export type {
  BalanceForecastTransaction,
  BalanceForecastOptions,
  BalanceForecastPoint,
  BalanceForecastResult,
} from "./account/balanceForecast";
export { analyzeContractStorage } from "./soroban/storageAnalysis";
export type {
  ContractStorageEntry,
  StorageAnalysisOptions,
  StorageEntryReport,
  StorageRecommendation,
  StorageAnalysisReport,
} from "./soroban/storageAnalysis";

// â”€â”€â”€ SAC Token Helpers (#580) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getSacBalance,
  buildSacTransfer,
  buildSacApprove,
} from "./soroban/sacHelpers";

// â”€â”€â”€ Multi-Contract Sequence Executor (#581) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  ContractSequencer,
  executeSequence,
} from "./soroban/contractSequencer";
export type {
  ContractSequenceStep,
  StepExecutionResult,
  SequenceExecutionResult,
  SequenceExecutionConfig,
  DependencyValidationResult,
  DependencyErrorType,
} from "./soroban/contractSequencer";

// â”€â”€â”€ Resource and Fee Estimation Explainer (#582) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  explainContractFees,
  compareFeeExplanations,
} from "./soroban/feeExplainer";
export type {
  FeeComponent,
  ResourceMetrics,
  FeeBreakdown,
  FeeExplanation,
} from "./soroban/feeExplainer";

// â”€â”€â”€ Contract Event Filter and Aggregation Engine (#583) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  EventAnalytics,
  filterEvents,
  groupEventsByTime,
  countEventsByType,
  aggregateEventMetrics,
} from "./soroban/eventAnalytics";
export type {
  TimeInterval,
  EventPredicate,
  EventMetrics,
  EventTypeDistribution,
  TimeGroupedEvents,
  TimeGroupedMetrics,
} from "./soroban/eventAnalytics";

export {
  CongestionMonitor,
  createCongestionMonitor,
} from "./network/congestionMonitor";
export type {
  CongestionSample,
  CongestionMonitorOptions,
  CongestionLevel,
  CongestionSnapshot,
} from "./network/congestionMonitor";
export {
  SpendingPolicyEngine,
  createSpendingPolicyEngine,
} from "./transaction/spendingPolicy";
export type {
  SpendingLimitPeriod,
  SpendingLimit,
  DestinationRestriction,
  ApprovalThreshold,
  SpendingPolicyConfig,
  SpendingRequest,
  SpendingRecordStatus,
  SpendingRecord,
  PolicyViolationCode,
  PolicyViolation,
  SpendingDecision,
  SpendingEvaluation,
  SpendingUsage,
} from "./transaction/spendingPolicy";
export {
  ContractStateHistory,
  createContractStateHistory,
  fingerprintState,
} from "./soroban/contractStateHistory";
export type {
  ContractStateSnapshotRecord,
  CaptureSnapshotInput,
  ContractStatePin,
  StateEntryChangeKind,
  StateEntryChange,
  ContractStateComparison,
  SnapshotIntegrityReport,
  SnapshotQuery,
} from "./soroban/contractStateHistory";
export {
  MultiSigContractExecution,
  createMultiSigContractExecution,
} from "./soroban/multiSigExecution";
export type {
  ContractExecutionSigner,
  CreateSigningRequestInput,
  CollectedSignature,
  SigningRequestStatus,
  ContractSigningRequest,
  SigningRequestState,
} from "./soroban/multiSigExecution";
export {
  auditWalletSecurity,
  isHighRiskConnection,
} from "./wallet/securityAudit";
export type {
  RiskSeverity,
  RiskConfidence,
  RiskFactor,
  WalletVulnerability,
  VulnerabilitySource,
  WalletConnectionContext,
  WalletSecurityAuditOptions,
  RiskLevel,
  WalletSecurityReport,
} from "./wallet/securityAudit";

// â”€â”€â”€ Historical fee forecasting (#523) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  forecastFees,
  normalizeFeeHistory,
  recordFeeObservation,
  getFeeObservations,
  clearFeeObservations,
  evaluateForecastAccuracy,
  linearFeeForecastModel,
  DEFAULT_OUTLIER_THRESHOLD,
  DEFAULT_FORECAST_CONFIDENCE_LEVEL,
  FEE_OBSERVATION_MAX_ENTRIES,
} from "./transaction/feeForecast";
export type {
  FeeObservation,
  NormalizedFeeObservation,
  NormalizedFeeHistory,
  NormalizeFeeHistoryOptions,
  DiscardedObservation,
  DiscardedObservationReason,
  ForecastDataWindow,
  FeeForecast,
  FeeForecastResult,
  FeeForecastModel,
  FeeForecastPrediction,
  ForecastFeesOptions,
  ForecastUnavailableReason,
  ForecastAccuracySample,
  ForecastAccuracyReport,
} from "./transaction/feeForecast";

// â”€â”€â”€ Transaction dependency ordering (#526) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  validateDependencies,
  planTransactionExecution,
  resolveTransactionOrder,
  findParallelizableTransactions,
  DependencyGraphError,
} from "./transaction/dependencyGraph";
export type {
  TransactionNode,
  DependencyError,
  DependencyErrorCode,
  DependencyValidation,
  ExecutionPlan,
  DependencyPlanResult,
} from "./transaction/dependencyGraph";

// â”€â”€â”€ Multi-party transaction consensus (#507) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  createConsensusTransaction,
  approveConsensusTransaction,
  rejectConsensusTransaction,
  getConsensusSummaryResult,
  finalizeConsensusTransaction,
  getConsensusTransaction,
  removeConsensusTransaction,
} from "./transaction/consensusCore";
export type {
  ConsensusState,
  ConsensusParticipant,
  ApprovalDecision,
  ConsensusTransactionConfig,
  ConsensusTransaction,
  ConsensusSummary,
  CreateConsensusOptions,
} from "./transaction/consensusTypes";

// â”€â”€â”€ Transaction XDR encoding optimization (#505) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  encodeTransaction,
  decodeTransaction,
  registerBasePayload,
  clearPayloadCache,
  getPayloadCacheStats,
} from "./transaction/xdrEncodingCore";
export type {
  EncodedTransaction,
  EncodingMetadata,
  EncodingStrategy,
  EncodingConfig,
  EncodingResult,
  DecodingResult,
  TransactionDelta,
} from "./transaction/xdrEncodingTypes";
// â”€â”€â”€ Transaction draft versioning (#518) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  DraftVersionManager,
  createDraftVersionManager,
  getDefaultDraftVersionManager,
  createDraftVersion,
  getDraftVersion,
  getCurrentDraftVersion,
  listDraftVersions,
  compareDraftVersions,
  revertDraft,
  deleteDraft,
  validateDraftVersion,
} from "./transaction/draftVersioning";
export type {
  DraftVersion,
  DraftMetadata,
  DraftVersionDiff,
  OperationDiff,
  MetadataChange,
  DraftVersionStore,
  DraftVersioningConfig,
} from "./transaction/draftVersioning";

// â”€â”€â”€ Multi-wallet portfolio aggregation (#525) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  aggregatePortfolio,
  assetIdentifier,
} from "./account/portfolioAggregation";
export type {
  PortfolioWalletSource,
  PortfolioAssetPrice,
  PortfolioHolding,
  PortfolioAggregation,
  PortfolioValuationCoverage,
  PortfolioConcentration,
  WalletAttribution,
  DuplicateSource,
  AggregatePortfolioOptions,
} from "./account/portfolioAggregation";

// â”€â”€â”€ Account merge simulation & safety checks â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  simulateAccountMerge,
  validateMerge,
  getDataLoss,
} from "./account/mergeSafety";
export type {
  MergeTrustlineInfo,
  AccountMergeSimulation,
  SimulateAccountMergeOptions,
  AccountMergeDataLoss,
} from "./account/mergeSafety";

// â”€â”€â”€ SDK health checks & diagnostics (#527) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  checkSdkHealth,
  runDiagnostics,
  checkHorizonConnectivity,
  checkSorobanRpcConnectivity,
  checkWalletAdapterStatus,
  checkNetworkConfiguration,
  checkEnvironment,
  combineHealthStatuses,
  DEFAULT_DIAGNOSTIC_TIMEOUT_MS,
  DEFAULT_SLOW_LATENCY_MS,
} from "./shared/diagnostics";
export type {
  DiagnosticHealthStatus,
  DiagnosticCheckId,
  DiagnosticCheckResult,
  SdkHealthReport,
  DiagnosticsReport,
  SdkHealthOptions,
  EndpointCheckOptions,
} from "./shared/diagnostics";

// â”€â”€â”€ Compliance audit trail (#791) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Previously implemented but unreachable from the package's public entry
// point: no export here, no package.json subpath, and not in tsup.config.ts's
// entry list, so it never even shipped in dist/.
export {
  createAuditTrail,
  recordOperation,
  recordAction,
  getAuditTrail,
  queryAuditLog,
  getAllEntries,
  clearAuditTrail,
  generateComplianceReport,
} from "./compliance";
export type {
  AuditContext,
  AuditFilters,
  AuditQueryOptions,
  AuditRecord,
  AuditTrail,
  ComplianceAuditReport,
  ComplianceDateRange,
} from "./compliance";

// â”€â”€â”€ Data validation/sanitization utilities (#791) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Same unreachable-module issue as compliance/ above. Note: these duplicate
// some validators already in shared/validation.ts (STELLAR_MAX_DECIMALS vs.
// STELLAR_MAX_DECIMAL_PLACES, a second validateAssetCode/isValidAddress, etc).
// Consolidating the two is a larger follow-up; for now this module's symbols
// are aliased with a `Utility` suffix to avoid colliding with the
// already-exported shared/validation.ts names.
export {
  validateAddress as validateAddressUtility,
  isValidAddress as isValidAddressUtility,
  validateAmount as validateAmountUtility,
  validateAssetCode as validateAssetCodeUtility,
  validateUrl as validateUrlUtility,
  sanitizeInput,
  STELLAR_MAX_DECIMALS as UTILITY_STELLAR_MAX_DECIMALS,
  STELLAR_MAX_AMOUNT as UTILITY_STELLAR_MAX_AMOUNT,
  STELLAR_MIN_ASSET_CODE_LEN,
  STELLAR_MAX_ASSET_CODE_LEN,
  deduplicateRequest,
  createRateLimiter,
  withRateLimit,
  SorokitRateLimitError,
  validateContractMethodSpec,
  isValidContractMethodSpec,
  validateSorobanType,
  SOROBAN_MAX_METHOD_NAME_LEN,
  SOROBAN_RESERVED_KEYWORDS,
  SOROBAN_SCALAR_TYPES,
  SOROBAN_CONTAINER_TYPES,
  SOROBAN_SPECIAL_TYPES,
  shortenAddress,
  DEFAULT_ADDRESS_VISIBLE_CHARS,
  ADDRESS_ELLIPSIS,
} from "./utility";
export type {
  StellarAddressType,
  AddressValidationData,
  AmountValidationData,
  AssetCodeValidationData,
  UrlValidationData,
  ValidationData as UtilityValidationData,
  AmountValidationOptions,
  UrlValidationOptions,
  SanitizeInputOptions,
  RateLimiterOptions,
  RateLimiter,
  AsyncMethod,
  MethodRateLimitConfig,
  RateLimitDecoratorConfig,
  ContractMethodParamSpec,
  ContractMethodSpecInput,
  ContractMethodValidationData,
} from "./utility";

// â”€â”€â”€ Structured operation logger (#791) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Same unreachable-module issue as compliance/ and utility/ above. Aliased
// with an `Infra` suffix â€” shared/logger.ts (exported above as
// createTracedLogger) defines its own LogLevel/LoggerOptions/createLogger
// with a different, incompatible shape, and is the SDK's canonical logger.
// This module is kept as a distinct, separately-named API rather than
// silently merged with it.
export {
  createLogger as createInfraLogger,
  createConsoleTransport as createInfraConsoleTransport,
  createFileTransport as createInfraFileTransport,
  createExternalTransport as createInfraExternalTransport,
} from "./infrastructure/logger";
export type {
  LogLevel as InfraLogLevel,
  LogContext as InfraLogContext,
  LogEntry as InfraLogEntry,
  LogFormatterName as InfraLogFormatterName,
  LogFormatter as InfraLogFormatter,
  LogTransport as InfraLogTransport,
  Logger as InfraLogger,
  LoggerOptions as InfraLoggerOptions,
  ExternalLogSink as InfraExternalLogSink,
} from "./infrastructure/logger";

// â”€â”€â”€ Runtime shape validators (#790) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Validate untrusted data against the SDK's own public type shapes at
// runtime. All return SorokitResult<T> and never throw.
export {
  validateAssetBalance,
  validateAccountInfo,
  validateResolvedNetworkConfig,
} from "./types-validation";

// â”€â”€â”€ Centralised input validation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Five validators covering the most common input types across the SDK.
// All return SorokitResult<string> and never throw.
export {
  validateStellarAddress,
  validatePublicKey,
  validatePublicKeyDetailed,
  detectPublicKeyFormat,
  verifyPublicKeyChecksum,
  STELLAR_ED25519_PUBLIC_KEY_LENGTH,
  STELLAR_MUXED_PUBLIC_KEY_LENGTH,
  validateAssetIssuer,
  STELLAR_MAX_DECIMAL_PLACES,
  STELLAR_MAX_ASSET_CODE_LENGTH,
  STELLAR_MIN_ASSET_CODE_LENGTH,
} from "./shared/validation";
export type {
  PublicKeyFormat,
  ValidatePublicKeyOptions,
  PublicKeyValidationDetails,
} from "./shared/validation";

// â”€â”€â”€ Account signer, history, effects, and data entries (#556/#557/#558/#559) â”€
export {
  getSigners,
  getThresholds,
  analyzeSigningRequirement,
} from "./account/signers";
export type {
  AccountSigner,
  AccountSigners,
  AccountThresholds,
  SigningOperation,
  SigningRequirement,
} from "./account/signers";
export { getPaymentHistory } from "./account/paymentHistory";
export type {
  PaymentInfo,
  PaymentPage,
  PaymentHistoryOptions,
} from "./account/paymentHistory";
export {
  getAccountEffects,
  getAccountOffer,
  getAccountSigners,
  getOffer,
  getSignerThresholds,
} from "./account/queries";
export type {
  Effect,
  Offer,
  EffectFilters,
  Payment,
  PaymentDirection,
  PaymentFilters,
  SignerData,
  SignerEntry,
  SignerThresholds,
} from "./account/queries";
export { getEffects } from "./account/getEffects";
export type {
  EffectInfo,
  EffectsPage,
  GetEffectsOptions,
} from "./account/getEffects";
export { getDataEntries } from "./account/dataEntries";
export type { AccountDataEntries } from "./account/dataEntries";
export {
  buildSetDataEntryTransaction,
  buildDeleteDataEntryTransaction,
  setData,
  deleteData,
  validateDataEntryKey,
  validateDataEntryValue,
  getDataByteLength,
  MAX_DATA_ENTRY_KEY_BYTES,
  MAX_DATA_ENTRY_VALUE_BYTES,
} from "./transaction/dataEntry";
export type {
  DataEntryTransactionOptions,
  DataEntryValue,
} from "./transaction/dataEntry";
export { detectContractUpgrade } from "./soroban/upgradeDetection";
export type {
  UpgradeEvent,
  ContractUpgradeDetectionOptions,
} from "./soroban/upgradeDetection";

// â”€â”€â”€ Account health score and risk assessment (#590) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  getAccountHealthScore,
  assessAccountHealth,
} from "./account/accountHealth";
export type {
  AccountHealthInput,
  AccountHealthReport,
  AccountHealthComponents,
  AccountHealthRisk,
  AccountHealthRiskSeverity,
  AccountHealthLevel,
  AssessAccountHealthOptions,
} from "./account/accountHealth";
export { assessHealthScore, calculateHealthScore } from "./account/healthScore";
export type { HealthData, HealthRiskLevel } from "./account/healthScore";
export {
  addRecoverySigner,
  getRecoveryPlan,
  removeOldSigner,
  rotateKeys,
  DEFAULT_RECOVERY_WAIT_MS,
} from "./account/recoveryHelper";
export type { RecoveryPlan, RecoveryPlanStep } from "./account/recoveryHelper";

// â”€â”€â”€ OpenTelemetry (#600) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  OpenTelemetryManager,
  SorokitSpan,
  InMemorySpanExporter,
  ConsoleSpanExporter,
  OtlpSpanExporter,
  JaegerSpanExporter,
  createOpenTelemetryManager,
} from "./shared/openTelemetry";
export type {
  OtelSpan,
  OtelSpanContext,
  OtelSpanExporter,
  OtelMetricRecord,
  OtelMetricSummary,
  OpenTelemetryConfig,
  SpanKind,
  SpanStatus,
  SpanData,
} from "./shared/openTelemetry";

// â”€â”€â”€ SEP-7 Handler (#602) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  buildFromSep7Uri,
  buildSep7SigningRedirect,
  createSep7SigningRedirect,
  encodeSep7TransactionXdr,
  generateSep7Uri,
  isValidSep7XdrBase64,
  parseSep7Uri,
  validateSep7CallbackUrl,
  validateSep7Uri,
} from "./integration/sep7Handler";
export type {
  Sep7SigningRedirect,
  Sep7SigningRedirectOptions,
  Sep7OperationType,
  Sep7BaseParams,
  Sep7PayParams,
  Sep7TxParams,
  Sep7ChangeTrustParams,
  Sep7ManageOfferParams,
  Sep7PathPaymentParams,
  Sep7Params,
  Sep7ValidationResult,
  Sep7BuildOptions,
} from "./integration/sep7Handler";

// â”€â”€â”€ Smart Cache (#604) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  SmartCache,
  createSmartCache,
  generateCacheKey,
  hashParams,
} from "./shared/smartCache";
export type {
  CacheDataType,
  CacheMetrics,
  SmartCacheConfig,
  CacheKeyOptions,
  GetOrSetOptions,
  StateChangeNotification,
} from "./shared/smartCache";
/**
 * sorokit-core â€” public API
 *
 * Single entry point: createSorokitClient()
 * All functionality is accessed through the returned client object.
 */

// â”€â”€â”€ Entry point â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  initTelemetry,
  getTelemetryManager,
  getTelemetryData,
  isTelemetryInitialized,
  validateTelemetryInitialized,
  requireTelemetryManager,
  requireTelemetryData,
  shutdownTelemetry,
  resetTelemetry,
  traceSpan,
  traceWalletConnect,
  traceTransactionSubmit,
  traceAccountFetch,
  recordOperationDuration,
  recordOperationError,
  recordCacheHit,
  getTelemetryMetricsSummary,
  getTelemetrySpans,
  validateTelemetryConfig,
  resolveOpenTelemetryConfig,
  DatadogHttpTelemetryExporter,
} from "./performance/telemetry";
export type {
  TelemetryConfig,
  TelemetryData,
  TelemetryExporterType,
  TelemetrySpan,
} from "./performance/telemetry";

// â”€â”€â”€ Smart Cache (#604) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  generateKeypair,
  generateMnemonic,
  deriveFromMnemonic,
  encryptKey,
  decryptKey,
  exportKey,
} from "./security";
export type {
  GeneratedKeypair,
  DerivedKey,
  EncryptedKey,
  KeyExportFormat,
  ExportedKey,
} from "./security";
export {
  configurePrivacyMode,
  decryptSensitiveField,
  encryptSensitiveField,
  getPrivacyModeConfig,
  isPrivacyModeEnabled,
  maskSensitiveFields,
  maskSensitiveValue,
  resetPrivacyMode,
} from "./security/privacyMode";
export type { EncryptedField, PrivacyModeConfig } from "./security/privacyMode";

// â”€â”€â”€ Transaction scheduler (#453) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { createCache, CacheBuilder } from "./performance/cacheStrategy";
export type {
  CacheOptions,
  CachedData,
  CacheStats,
  CacheFetcher,
} from "./performance/cacheStrategy";

/**
 * sorokit-core â€” public API
 *
 * Single entry point: createSorokitClient()
 * All functionality is accessed through the returned client object.
 */

// â”€â”€â”€ Entry point â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export type { LazyModule, LazyModuleName } from "./lazy";

// â”€â”€â”€ On-chain governance (#686, #785, #788) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// The unrelated #456 stub module (src/governance/, permanent no-op
// placeholders that never implemented anything real) previously also
// exported a `getVotingPower`, forcing this implementation to use a
// different public name. #788 removed that stub module and
// consolidated governance into this one, real implementation, so the
// alternate name is no longer needed: this is exported unaliased, matching
// "sorokit-core/integration" and client.integration.
export {
  calculateVotingPowerFromStroops,
  configureGovernance,
  createHttpGovernanceProvider,
  getProposal,
  getProposals,
  getUserVotingHistory,
  getVotingPower,
  trackProposal,
  voteOnProposal,
  PROPOSAL_STATUSES,
  TERMINAL_PROPOSAL_STATUSES,
} from "./integration/governance";
export { getTrackedBridgeTransfer, initiateBridgeTransfer, monitorBridgeTransfer, trackBridgeTransfer } from "./integration/bridges";
export type { BridgeLeg, BridgeOptions, BridgeProvider, BridgeStatus, BridgeTransfer } from "./integration/bridges";
export type {
  GovernanceCallOptions,
  GovernanceNetwork,
  GovernanceProposal,
  GovernanceProvider,
  HttpGovernanceProviderOptions,
  ProposalId,
  ProposalStatus,
  ProposalTally,
  ProposalTracker,
  TrackProposalOptions,
  UserVoteRecord,
  VoteChoice,
  VoteReceipt,
  VotingPower,
} from "./integration/governance";
export {
  connectLedger,
  LedgerSession,
  ledgerAccountPath,
  STELLAR_LEDGER_BIP32_PATH_PREFIX,
} from "./wallet/adapters/ledgerAdapter";
export type {
  LedgerStellarApp,
  LedgerTransportKind,
  LedgerConnectOptions,
  LedgerAccount,
} from "./wallet/adapters/ledgerAdapter";
export {
  connectTrezor,
  TrezorSession,
  trezorAccountPath,
  STELLAR_TREZOR_BIP32_PATH_PREFIX,
} from "./wallet/adapters/trezorAdapter";
export type {
  TrezorStellarApi,
  TrezorTransportKind,
  TrezorConnectOptions,
  TrezorAccount,
} from "./wallet/adapters/trezorAdapter";
export {
  setContractSnapshotRetention,
  pruneContractSnapshots,
  getContractSnapshotCount,
  setContractSchemaCacheCapacity,
  getContractSchemaCacheSize,
  pruneSchemaCache,
  clearContractSchemaCache,
  pruneMetadataCache,
  getContractMetadataCacheStats,
  getActiveContractEventSubscriptionCount,
  unsubscribeAllContractEvents,
  resetContractEventSubscriptionTracking,
  sleepWithAbort,
  checkMemoryUsage,
  resetMemoryMonitorWarnings,
  estimateValueBytes,
} from "./soroban/contractMemory";
export type {
  ContractStateHistoryRetention,
  ContractStateHistoryStats,
} from "./soroban/contractStateHistory";
export type {
  MemoryUsageSample,
  MemoryMonitorOptions,
} from "./soroban/contractMemory";
// â”€â”€â”€ Real-time transaction status dashboard (#708) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  TransactionStatusAggregator,
  createTransactionStatusAggregator,
  categorizeTransaction,
  categoryFromOperationType,
  filterDashboardTransactions,
  streamTransactionStatus,
  attachTransactionStreamToDashboard,
  createWebSocketTransactionFeed,
  REACT_DASHBOARD_EXAMPLE,
  VUE_DASHBOARD_EXAMPLE,
} from "./transaction/transactionDashboard";
export type {
  TransactionCategory,
  DashboardTimeRange,
  DashboardEntryHints,
  DashboardTransactionEntry,
  DashboardFilter,
  DashboardMetrics,
  DashboardChartData,
  DashboardSnapshot,
  DashboardListener,
  TransactionStatusAggregatorOptions,
  TransactionStatusStreamOptions,
  TransactionStatusStreamHandle,
  WebSocketTransactionFeedOptions,
  WebSocketTransactionFeedHandle,
} from "./transaction/transactionDashboard";

// â”€â”€â”€ Connection Pooling & Adaptive Rate Limiter (#930) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  HorizonRateLimiter,
  createHorizonRateLimiter,
} from "./network/rateLimiter";
export type {
  HorizonRateLimiterConfig,
  EndpointRateLimitMetrics,
  RateLimiterQueueStats,
  RateLimitResponseMeta,
} from "./network/rateLimiter";

// â”€â”€â”€ Issues #979, #981, #983, #984 â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  initializeSignatureCollection,
  addSignature as addCollectedSignature,
  finalizeTransaction,
} from "./transaction/multiSigCoordinator";
export type { SignatureCollectionProgress } from "./transaction/multiSigCoordinator";
export { createAndFundAccount, FRIENDBOT_URLS } from "./account/fundingHelper";
export type { FundingOptions } from "./account/fundingHelper";
export { getAssetCreationSteps, prepareAssetForIssuing } from "./account/assetCreationHelper";
export type { AssetCreationStep, AssetIssuingPreset } from "./account/assetCreationHelper";
export { createOperationDebugger } from "./shared/operationDebug";
export type { OperationDebugger } from "./shared/operationDebug";

// â”€â”€â”€ Request deduplication (#971) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  RequestDeduplicator,
  createDeduplicator,
  buildRequestKey,
} from "./network";
export type { DeduplicationStats } from "./network";

// â”€â”€â”€ Event-invalidated cache (#972) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export { EventSmartCache, createEventSmartCache } from "./performance/smartCache";
export type { EventCacheStats } from "./performance/smartCache";

// â”€â”€â”€ Transaction polling (#973) & sponsorship builder (#974) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  waitForTransaction,
  DEFAULT_POLL_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  sponsorTransaction,
  sponsorOperation,
} from "./transaction";
export type { WaitForTransactionOptions } from "./transaction";

// â”€â”€â”€ Wallet State Manager & Version Check (#1005, #1006) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export {
  saveWalletState,
  loadWalletState,
  clearWalletState,
  WalletStateManager,
  createWalletStateManager,
  DEFAULT_STATE_KEY,
  checkWalletVersion,
  compareSemver,
  MINIMUM_WALLET_VERSIONS,
  WALLET_UPGRADE_URLS,
} from "./wallet";
export type {
  StateManagerOptions,
  VersionInfo,
  WalletVersionTarget,
} from "./wallet";

// ─── Transaction Comparator (#1003) ──────────────────────────────────────────
export {
  compareTxs,
} from "./utilities/transactionComparator";
export type {
  ComparisonResult,
  OperationDiff as TransactionDiffItem,
  TransactionSummary,
} from "./utilities/transactionComparator";

// ─── Tax lot & cost basis tracking (#1124) ──────────────────────────────────
export {
  adjustCostBasis,
  createTaxLotTracker,
  exportTaxReport,
  getTaxReportSummary,
  recordPurchase,
  sellLots,
} from "./utilities/taxLots";
export type {
  CostBasisMethod,
  ConsumedLot,
  RecordPurchaseInput,
  SaleResult,
  SellLotsInput,
  TaxLot,
  TaxLotTracker,
  TaxReportSummary,
} from "./utilities/taxLots";

export type {
  FundingNetwork,
  ProviderFundOutcome,
  FundingProvider,
  CustomFunderConfig,
  FundingAttemptRecord,
  FundingHistoryEntry,
  FundAccountResult,
  FundAccountOptions,
  AccountFundingConfig,
} from "./utility/accountFunding";

// Technical analysis indicators (#1167)
export {
  sma,
  ema,
  rsi,
  macd,
  stochastic,
  crossovers,
} from "./utilities/technicalAnalysis";
export type {
  Series,
  Candle,
  MacdResult,
  StochasticResult,
  CrossoverSignal,
} from "./utilities/technicalAnalysis";
// ─── DeFi Utilities: Liquidations, Price Monitoring, Market Making, Portfolio Insurance (#1154, #1155, #1156, #1158) ───
export {
  calculateLtv,
  calculateHealthFactor,
  evaluatePositionRisk,
  calculateLiquidationProfit,
  findLiquidatablePositions,
  buildLiquidationTransaction,
  executeLiquidationSafely,
  LiquidationTracker,
  createLiquidationTracker,
} from "./utilities/liquidations";
export type {
  LiquidationRiskLevel,
  CollateralPosition,
  PositionRiskAssessment,
  LiquidationOpportunity,
  LiquidationProfitOptions,
  LiquidationProfitEstimate,
  LiquidationTxParams,
  LiquidationOperationDescriptor,
  LiquidationTransactionPlan,
  LiquidationExecutionOptions,
  LiquidationExecutionResult,
  LiquidationRecord,
  LiquidationHistoryFilter,
  LiquidationStats,
} from "./utilities/liquidations";

export {
  PriceMonitor,
  createPriceMonitor,
  DEFAULT_PRICE_POLL_INTERVAL_MS,
  DEFAULT_PRICE_HISTORY_WINDOW_MS,
} from "./utilities/priceMonitoring";
export type {
  PriceAlertCondition,
  MonitoredPricePoint,
  PriceChangeEvent,
  AddPriceAlertInput,
  PriceAlertRule,
  PriceAlertEvent,
  PriceHistoryStats,
  PriceFetcher,
  PriceMonitorConfig,
  PriceUpdateListener,
  PriceChangeListener,
  PriceAlertListener,
  PriceMonitorErrorListener,
} from "./utilities/priceMonitoring";

export {
  MarketMaker,
  createMarketMaker,
  calculateMakerQuotes,
  isSpreadWithinTolerance,
  computeInventorySkew,
  buildMarketMakingSequence,
} from "./utilities/marketMaking";
export type {
  MakerAsset,
  MakerOrderSide,
  MarketMakingConfig,
  MakerQuote,
  MakerOrder,
  MarketMakingSequenceStep,
  MarketMakingSequence,
  OrderFillInput,
  MakerInventory,
  InventoryRebalanceAction,
  SpreadMetrics,
  MarketAdjustmentResult,
} from "./utilities/marketMaking";

export {
  PortfolioInsuranceTracker,
  createPortfolioInsuranceTracker,
  constructProtectivePut,
  constructProtectiveStrategy,
  calculateHedgeRatio,
  calculateInsuranceCost,
  evaluateHedgeEffectiveness,
} from "./utilities/portfolioInsurance";
export type {
  ProtectiveStrategyKind,
  OptionLeg,
  ProtectivePutInput,
  ProtectivePutStrategy,
  ProtectiveStrategyInput,
  ProtectiveStrategy,
  HedgeRatioInput,
  HedgeRatioResult,
  InsuranceCostInput,
  InsuranceCostBreakdown,
  HedgeSnapshotInput,
  HedgeEffectivenessReport,
  TrackedInsurancePosition,
} from "./utilities/portfolioInsurance";

// ─── Automated Investment Strategies (#1162, #1163, #1165, #1168) ─────────
export {
  DcaStrategy,
  createDcaStrategy,
  calculateDcaCostBasis,
  compareDcaToLumpSum,
} from "./utilities/dca";
export type { DcaPurchase, DcaStrategyConfig, DcaPerformance } from "./utilities/dca";
export {
  ProfitTakingStrategy,
  createProfitTakingStrategy,
  calculateRealizedGain,
} from "./utilities/profitTaking";
export type { ProfitTarget, ProfitTakingExecution, ProfitTakingExecutor, ProfitTakingConfig } from "./utilities/profitTaking";
export {
  TrailingStopStrategy,
  createTrailingStopStrategy,
  calculateTrailingStop,
} from "./utilities/trailingStop";
export type { TrailingStopPosition, TrailingStopExecution, TrailingStopExecutor, TrailingStopConfig } from "./utilities/trailingStop";
export {
  scoreSentiment,
  classifySentiment,
  analyzeSentiment,
  calculateCompositeSentiment,
  fetchAndAnalyzeSentiment,
  calculateSentimentPriceCorrelation,
} from "./utilities/sentimentAnalysis";
export type { SentimentLabel, SentimentSample, SentimentSource, SentimentSummary, PriceSentimentPoint } from "./utilities/sentimentAnalysis";
