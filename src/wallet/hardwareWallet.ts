import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import { toMessage } from "../shared/errors";
import type { SignTransactionInput } from "./types";
import {
  connectLedger,
  ledgerAccountPath,
  STELLAR_LEDGER_BIP32_PATH_PREFIX,
  type LedgerStellarApp,
  type LedgerTransportKind,
  type LedgerSession,
} from "./adapters/ledgerAdapter";
import {
  connectTrezor,
  trezorAccountPath,
  type TrezorStellarApi,
  type TrezorTransportKind,
  type TrezorSession,
} from "./adapters/trezorAdapter";

/** Supported physical / browser transports for hardware wallets. */
export type HardwareWalletTransportType = "usb" | "bluetooth" | "webusb" | "bridge";

/** Supported hardware wallet vendors. */
export type HardwareWalletVendor = "ledger" | "trezor" | "generic";

/** SLIP-44 coin type for Stellar (SEP-0005). */
export const STELLAR_BIP32_COIN_TYPE = 148;

/** Default SEP-0005 BIP-32 path prefix for Stellar accounts. */
export const STELLAR_BIP32_PREFIX = STELLAR_LEDGER_BIP32_PATH_PREFIX;

export interface HardwareWalletDevice {
  id: string;
  name?: string;
  model?: string;
  vendor?: HardwareWalletVendor;
  transport?: HardwareWalletTransportType;
  firmwareVersion?: string;
  appVersion?: string;
}

export interface HardwareWalletCapabilities {
  signTransaction: boolean;
  getPublicKey: boolean;
  supportsBlindSigning?: boolean;
  supportsContractData?: boolean;
  supportsBip32Derivation?: boolean;
  supportsMultiAccount?: boolean;
  supportsMessageSigning?: boolean;
  transports?: HardwareWalletTransportType[];
  provider?: string;
}

/** Minimal hardware transport handle for setup and cleanup management. */
export interface HardwareWalletTransport {
  readonly kind: HardwareWalletTransportType;
  isOpen(): boolean;
  close(): Promise<void> | void;
}

/** Factory used to open a hardware transport (e.g. @ledgerhq/hw-transport-*). */
export interface HardwareWalletTransportFactory {
  readonly kind: HardwareWalletTransportType;
  isSupported(): boolean;
  open(): Promise<HardwareWalletTransport>;
}

/** Managed transport wrapper returned by {@link openHardwareTransport}. */
export interface ManagedHardwareTransport {
  readonly kind: HardwareWalletTransportType;
  readonly transport: HardwareWalletTransport;
  close(): Promise<SorokitResult<undefined>>;
}

/** Options for BIP-32 key derivation on hardware wallets. */
export interface Bip32DerivationOptions {
  /** Non-negative SEP-0005 account index (defaults to 0). */
  accountIndex?: number;
  /** Optional explicit BIP-32 derivation path (overrides accountIndex). */
  path?: string;
  /** Whether to prefix with `m/` (used by Trezor Connect). */
  includeMasterPrefix?: boolean;
  /** Request on-device address verification if supported. */
  verify?: boolean;
}

/** Derived key metadata returned by hardware wallet key derivation helpers. */
export interface DerivedHardwareKey {
  path: string;
  accountIndex: number;
  publicKey: string;
  deviceId?: string;
  vendor?: HardwareWalletVendor;
}

/** Options for connecting to a hardware wallet via {@link connectHardwareWallet}. */
export interface HardwareWalletConnectOptions {
  /** Preferred device ID when multiple devices are discovered. */
  deviceId?: string;
  /** Preferred transport kind. */
  transport?: HardwareWalletTransportType;
}

/** Provider adapter contract; device communication stays outside Sorokit core. */
export interface HardwareWalletAdapter {
  readonly provider: string;
  readonly vendor?: HardwareWalletVendor;
  readonly supportedTransports?: HardwareWalletTransportType[];
  discoverDevices(): Promise<SorokitResult<HardwareWalletDevice[]>>;
  getPublicKey(device: HardwareWalletDevice): Promise<SorokitResult<string>>;
  signTransaction(device: HardwareWalletDevice, input: SignTransactionInput): Promise<SorokitResult<string>>;
  getCapabilities?(device?: HardwareWalletDevice): HardwareWalletCapabilities;
  connect?(
    device?: HardwareWalletDevice,
    transport?: HardwareWalletTransportType,
  ): Promise<SorokitResult<HardwareWalletDevice>>;
  disconnect?(device?: HardwareWalletDevice): Promise<SorokitResult<undefined>>;
  derivePublicKey?(
    device: HardwareWalletDevice,
    path: string,
    verify?: boolean,
  ): Promise<SorokitResult<DerivedHardwareKey>>;
}

// ─── BIP-32 derivation helpers ────────────────────────────────────────────────

const BIP32_PATH_REGEX = /^(m\/)?(\d+'?\/)*\d+'?$/;
const STELLAR_PATH_INDEX_REGEX = /^(?:m\/)?44'\/148'\/(\d+)'(?:\/.*)?$/;

/**
 * Build a SEP-0005 Stellar BIP-32 derivation path (`44'/148'/<index>'` or `m/44'/148'/<index>'`).
 */
export function buildStellarBip32Path(
  accountIndex = 0,
  options?: { includeMasterPrefix?: boolean },
): string {
  if (!Number.isInteger(accountIndex) || accountIndex < 0) {
    throw new Error("Hardware wallet account index must be a non-negative integer.");
  }
  return options?.includeMasterPrefix
    ? trezorAccountPath(accountIndex)
    : ledgerAccountPath(accountIndex);
}

/** Validate that a string is a syntactically valid BIP-32 derivation path. */
export function validateBip32Path(path: string): boolean {
  if (typeof path !== "string") return false;
  const trimmed = path.trim();
  if (trimmed.length === 0) return false;
  return BIP32_PATH_REGEX.test(trimmed);
}

/** Extract the SEP-0005 Stellar account index from a BIP-32 path, or `null` if non-standard. */
export function parseStellarBip32AccountIndex(path: string): number | null {
  const match = STELLAR_PATH_INDEX_REGEX.exec(path.trim());
  if (!match || match[1] === undefined) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

// ─── Transport lifecycle helpers ──────────────────────────────────────────────

/**
 * Open a hardware wallet transport using a consumer-provided factory (USB, Bluetooth, WebUSB, Bridge).
 */
export async function openHardwareTransport(
  factory: HardwareWalletTransportFactory,
): Promise<SorokitResult<ManagedHardwareTransport>> {
  if (!factory.isSupported()) {
    return err(
      SorokitErrorCode.WALLET_NOT_FOUND,
      `Hardware wallet transport "${factory.kind}" is not supported in this environment.`,
    );
  }

  try {
    const transport = await factory.open();
    return ok({
      kind: factory.kind,
      transport,
      close: () => closeHardwareTransport(transport),
    });
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Failed to open ${factory.kind} hardware wallet transport: ${toMessage(cause)}`,
      cause,
    );
  }
}

/** Safely close an open hardware wallet transport. */
export async function closeHardwareTransport(
  transport: HardwareWalletTransport,
): Promise<SorokitResult<undefined>> {
  try {
    if (transport.isOpen()) {
      await transport.close();
    }
    return ok(undefined);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Failed to close ${transport.kind} hardware wallet transport: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Execute an operation with a hardware transport and guarantee cleanup in a `finally` block.
 */
export async function withHardwareTransport<T>(
  factory: HardwareWalletTransportFactory,
  operation: (transport: HardwareWalletTransport) => Promise<SorokitResult<T>>,
): Promise<SorokitResult<T>> {
  const openResult = await openHardwareTransport(factory);
  if (openResult.status === "error") return openResult;

  const { transport } = openResult.data;
  try {
    return await operation(transport);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Hardware wallet operation failed on ${transport.kind} transport: ${toMessage(cause)}`,
      cause,
    );
  } finally {
    await closeHardwareTransport(transport);
  }
}

// ─── Core hardware wallet operations ──────────────────────────────────────────

export async function discoverHardwareWallets(
  adapter: HardwareWalletAdapter,
): Promise<SorokitResult<HardwareWalletDevice[]>> {
  try {
    return await adapter.discoverDevices();
  } catch (cause) {
    return err(SorokitErrorCode.WALLET_NOT_FOUND, `Unable to discover ${adapter.provider} hardware wallets.`, cause);
  }
}

export async function connectHardwareWallet(
  adapter: HardwareWalletAdapter,
  options?: HardwareWalletConnectOptions,
): Promise<SorokitResult<HardwareWalletDevice>> {
  if (
    options?.transport &&
    adapter.supportedTransports &&
    !adapter.supportedTransports.includes(options.transport)
  ) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `${adapter.provider} does not support the "${options.transport}" transport.`,
    );
  }

  try {
    if (typeof adapter.connect === "function") {
      const targetDevice: HardwareWalletDevice | undefined = options?.deviceId
        ? {
            id: options.deviceId,
            ...(options.transport !== undefined ? { transport: options.transport } : {}),
          }
        : undefined;
      return await adapter.connect(targetDevice, options?.transport);
    }

    const discovered = await discoverHardwareWallets(adapter);
    if (discovered.status === "error") return discovered;

    const devices = discovered.data;
    if (devices.length === 0) {
      return err(
        SorokitErrorCode.WALLET_NOT_FOUND,
        `No ${adapter.provider} hardware wallet devices found.`,
      );
    }

    const selected = options?.deviceId
      ? devices.find((d) => d.id === options.deviceId)
      : devices[0];

    if (!selected) {
      return err(
        SorokitErrorCode.WALLET_NOT_FOUND,
        `${adapter.provider} device "${options?.deviceId}" not found.`,
      );
    }

    return ok(selected);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Unable to connect to ${adapter.provider} hardware wallet: ${toMessage(cause)}`,
      cause,
    );
  }
}

export async function disconnectHardwareWallet(
  adapter: HardwareWalletAdapter,
  device?: HardwareWalletDevice,
): Promise<SorokitResult<undefined>> {
  if (typeof adapter.disconnect !== "function") {
    return ok(undefined);
  }

  try {
    return await adapter.disconnect(device);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Unable to disconnect ${adapter.provider} hardware wallet: ${toMessage(cause)}`,
      cause,
    );
  }
}

export async function getHardwareWalletPublicKey(
  adapter: HardwareWalletAdapter,
  device: HardwareWalletDevice,
): Promise<SorokitResult<string>> {
  try {
    return await adapter.getPublicKey(device);
  } catch (cause) {
    return err(SorokitErrorCode.WALLET_CONNECT_FAILED, `Unable to connect to ${adapter.provider} device ${device.id}.`, cause);
  }
}

/**
 * Derive a Stellar public key on a hardware wallet using a SEP-0005 BIP-32 path.
 */
export async function deriveHardwareWalletKey(
  adapter: HardwareWalletAdapter,
  device: HardwareWalletDevice,
  options?: Bip32DerivationOptions,
): Promise<SorokitResult<DerivedHardwareKey>> {
  const accountIndex = options?.accountIndex ?? 0;
  let path: string;

  if (options?.path !== undefined) {
    if (!validateBip32Path(options.path)) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Invalid BIP-32 derivation path: "${options.path}".`,
      );
    }
    path = options.path.trim();
  } else {
    try {
      path = buildStellarBip32Path(accountIndex, {
        ...(options?.includeMasterPrefix !== undefined
          ? { includeMasterPrefix: options.includeMasterPrefix }
          : {}),
      });
    } catch (cause) {
      return err(SorokitErrorCode.VALIDATION, toMessage(cause), cause);
    }
  }

  try {
    if (typeof adapter.derivePublicKey === "function") {
      return await adapter.derivePublicKey(device, path, options?.verify ?? false);
    }

    const keyResult = await adapter.getPublicKey(device);
    if (keyResult.status === "error") return keyResult;

    const resolvedIndex = parseStellarBip32AccountIndex(path) ?? accountIndex;
    return ok({
      path,
      accountIndex: resolvedIndex,
      publicKey: keyResult.data,
      deviceId: device.id,
      ...(adapter.vendor !== undefined ? { vendor: adapter.vendor } : {}),
    });
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      `Unable to derive key at path ${path} from ${adapter.provider} device ${device.id}: ${toMessage(cause)}`,
      cause,
    );
  }
}

/**
 * Derive multiple consecutive SEP-0005 BIP-32 keys from a hardware wallet.
 */
export async function deriveHardwareWalletKeys(
  adapter: HardwareWalletAdapter,
  device: HardwareWalletDevice,
  count: number,
  startIndex = 0,
  options?: Pick<Bip32DerivationOptions, "includeMasterPrefix" | "verify">,
): Promise<SorokitResult<DerivedHardwareKey[]>> {
  if (!Number.isInteger(count) || count <= 0) {
    return err(SorokitErrorCode.VALIDATION, "count must be a positive integer.");
  }
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    return err(SorokitErrorCode.VALIDATION, "startIndex must be a non-negative integer.");
  }

  const keys: DerivedHardwareKey[] = [];
  for (let i = 0; i < count; i += 1) {
    const derived = await deriveHardwareWalletKey(adapter, device, {
      accountIndex: startIndex + i,
      ...(options?.includeMasterPrefix !== undefined
        ? { includeMasterPrefix: options.includeMasterPrefix }
        : {}),
      ...(options?.verify !== undefined ? { verify: options.verify } : {}),
    });
    if (derived.status === "error") return derived;
    keys.push(derived.data);
  }

  return ok(keys);
}

export async function signTransactionWithHardwareWallet(
  adapter: HardwareWalletAdapter,
  device: HardwareWalletDevice,
  input: SignTransactionInput,
): Promise<SorokitResult<string>> {
  try {
    return await adapter.signTransaction(device, input);
  } catch (cause) {
    return err(SorokitErrorCode.WALLET_SIGN_FAILED, `Hardware wallet ${adapter.provider} failed to sign the transaction.`, cause);
  }
}

// ─── Built-in Ledger & Trezor HardwareWalletAdapter factories ─────────────────

export interface LedgerHardwareAdapterOptions {
  /** Physical transport used to open the Stellar app (usb, bluetooth, or webusb). */
  transportKind?: LedgerTransportKind;
  /** Optional device label for discovery results. */
  deviceName?: string;
  /** Optional device model (e.g. "Nano X", "Nano S Plus", "Stax"). */
  deviceModel?: string;
  /** Default SEP-0005 account index used by getPublicKey/signTransaction. */
  defaultAccountIndex?: number;
}

/**
 * Create a {@link HardwareWalletAdapter} backed by a consumer-provided
 * `@ledgerhq/hw-app-str` Stellar app opener (supporting USB, Bluetooth, and WebUSB transports).
 */
export function createLedgerHardwareWalletAdapter(
  openApp: (transportKind: LedgerTransportKind) => Promise<LedgerStellarApp>,
  options?: LedgerHardwareAdapterOptions,
): HardwareWalletAdapter {
  const defaultTransport: LedgerTransportKind = options?.transportKind ?? "usb";
  const defaultAccountIndex = options?.defaultAccountIndex ?? 0;
  let activeSession: LedgerSession | null = null;
  let activeDevice: HardwareWalletDevice | null = null;

  async function ensureSession(
    transportKind: LedgerTransportKind = defaultTransport,
  ): Promise<SorokitResult<LedgerSession>> {
    if (activeSession) return ok(activeSession);
    const result = await connectLedger(() => openApp(transportKind), { transportKind });
    if (result.status === "error") return result;
    activeSession = result.data;
    return ok(activeSession);
  }

  const deviceDescriptor = (transport: LedgerTransportKind): HardwareWalletDevice => ({
    id: `ledger-${transport}-0`,
    name: options?.deviceName ?? "Ledger Stellar",
    model: options?.deviceModel ?? "Ledger",
    vendor: "ledger",
    transport,
  });

  return {
    provider: "LEDGER",
    vendor: "ledger",
    supportedTransports: ["usb", "bluetooth", "webusb"],

    async discoverDevices(): Promise<SorokitResult<HardwareWalletDevice[]>> {
      const sessionResult = await ensureSession(defaultTransport);
      if (sessionResult.status === "error") return sessionResult;
      activeDevice = deviceDescriptor(sessionResult.data.transportKind);
      return ok([activeDevice]);
    },

    async connect(
      _device?: HardwareWalletDevice,
      transport?: HardwareWalletTransportType,
    ): Promise<SorokitResult<HardwareWalletDevice>> {
      const ledgerTransport: LedgerTransportKind =
        transport === "bluetooth" || transport === "webusb" || transport === "usb"
          ? transport
          : defaultTransport;
      const sessionResult = await ensureSession(ledgerTransport);
      if (sessionResult.status === "error") return sessionResult;
      activeDevice = deviceDescriptor(ledgerTransport);
      return ok(activeDevice);
    },

    async disconnect(): Promise<SorokitResult<undefined>> {
      if (!activeSession) return ok(undefined);
      const session = activeSession;
      activeSession = null;
      activeDevice = null;
      return session.disconnect();
    },

    async getPublicKey(device: HardwareWalletDevice): Promise<SorokitResult<string>> {
      const sessionResult = await ensureSession(
        device.transport === "bluetooth" || device.transport === "webusb" || device.transport === "usb"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      const account = await sessionResult.data.getLedgerAccount(defaultAccountIndex, false);
      if (account.status === "error") return account;
      return ok(account.data.publicKey);
    },

    async derivePublicKey(
      device: HardwareWalletDevice,
      path: string,
      verify = false,
    ): Promise<SorokitResult<DerivedHardwareKey>> {
      const index = parseStellarBip32AccountIndex(path);
      if (index === null) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Ledger Stellar app requires a SEP-0005 path (44'/148'/<index>'), received "${path}".`,
        );
      }
      const sessionResult = await ensureSession(
        device.transport === "bluetooth" || device.transport === "webusb" || device.transport === "usb"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      const account = await sessionResult.data.getLedgerAccount(index, verify);
      if (account.status === "error") return account;
      return ok({
        path: account.data.path,
        accountIndex: account.data.index,
        publicKey: account.data.publicKey,
        deviceId: device.id,
        vendor: "ledger",
      });
    },

    async signTransaction(
      device: HardwareWalletDevice,
      input: SignTransactionInput & { accountIndex?: number },
    ): Promise<SorokitResult<string>> {
      const sessionResult = await ensureSession(
        device.transport === "bluetooth" || device.transport === "webusb" || device.transport === "usb"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      return sessionResult.data.signTransaction({
        ...input,
        accountIndex: input.accountIndex ?? defaultAccountIndex,
      });
    },

    getCapabilities(): HardwareWalletCapabilities {
      return {
        provider: "LEDGER",
        signTransaction: true,
        getPublicKey: true,
        supportsBlindSigning: true,
        supportsContractData: true,
        supportsBip32Derivation: true,
        supportsMultiAccount: true,
        supportsMessageSigning: false,
        transports: ["usb", "bluetooth", "webusb"],
      };
    },
  };
}

export interface TrezorHardwareAdapterOptions {
  /** Transport configured in Trezor Connect (usb, webusb, or bridge). */
  transportKind?: TrezorTransportKind;
  /** Optional device label for discovery results. */
  deviceName?: string;
  /** Optional device model (e.g. "Model T", "Safe 3"). */
  deviceModel?: string;
  /** Default SEP-0005 account index used by getPublicKey/signTransaction. */
  defaultAccountIndex?: number;
}

/**
 * Create a {@link HardwareWalletAdapter} backed by a consumer-provided
 * Trezor Connect Stellar API opener (supporting USB, WebUSB, and Bridge transports).
 */
export function createTrezorHardwareWalletAdapter(
  openApi: (transportKind: TrezorTransportKind) => Promise<TrezorStellarApi>,
  options?: TrezorHardwareAdapterOptions,
): HardwareWalletAdapter {
  const defaultTransport: TrezorTransportKind = options?.transportKind ?? "bridge";
  const defaultAccountIndex = options?.defaultAccountIndex ?? 0;
  let activeSession: TrezorSession | null = null;

  async function ensureSession(
    transportKind: TrezorTransportKind = defaultTransport,
  ): Promise<SorokitResult<TrezorSession>> {
    if (activeSession) return ok(activeSession);
    const result = await connectTrezor(() => openApi(transportKind), { transportKind });
    if (result.status === "error") return result;
    activeSession = result.data;
    return ok(activeSession);
  }

  const deviceDescriptor = (transport: TrezorTransportKind): HardwareWalletDevice => ({
    id: `trezor-${transport}-0`,
    name: options?.deviceName ?? "Trezor Stellar",
    model: options?.deviceModel ?? "Trezor",
    vendor: "trezor",
    transport,
  });

  return {
    provider: "TREZOR",
    vendor: "trezor",
    supportedTransports: ["usb", "webusb", "bridge"],

    async discoverDevices(): Promise<SorokitResult<HardwareWalletDevice[]>> {
      const sessionResult = await ensureSession(defaultTransport);
      if (sessionResult.status === "error") return sessionResult;
      return ok([deviceDescriptor(sessionResult.data.transportKind)]);
    },

    async connect(
      _device?: HardwareWalletDevice,
      transport?: HardwareWalletTransportType,
    ): Promise<SorokitResult<HardwareWalletDevice>> {
      const trezorTransport: TrezorTransportKind =
        transport === "usb" || transport === "webusb" || transport === "bridge"
          ? transport
          : defaultTransport;
      const sessionResult = await ensureSession(trezorTransport);
      if (sessionResult.status === "error") return sessionResult;
      return ok(deviceDescriptor(trezorTransport));
    },

    async disconnect(): Promise<SorokitResult<undefined>> {
      if (!activeSession) return ok(undefined);
      const session = activeSession;
      activeSession = null;
      return session.disconnect();
    },

    async getPublicKey(device: HardwareWalletDevice): Promise<SorokitResult<string>> {
      const sessionResult = await ensureSession(
        device.transport === "usb" || device.transport === "webusb" || device.transport === "bridge"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      const account = await sessionResult.data.getTrezorAccount(defaultAccountIndex, false);
      if (account.status === "error") return account;
      return ok(account.data.publicKey);
    },

    async derivePublicKey(
      device: HardwareWalletDevice,
      path: string,
      verify = false,
    ): Promise<SorokitResult<DerivedHardwareKey>> {
      const index = parseStellarBip32AccountIndex(path);
      if (index === null) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Trezor Stellar app requires a SEP-0005 path (m/44'/148'/<index>'), received "${path}".`,
        );
      }
      const sessionResult = await ensureSession(
        device.transport === "usb" || device.transport === "webusb" || device.transport === "bridge"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      const account = await sessionResult.data.getTrezorAccount(index, verify);
      if (account.status === "error") return account;
      return ok({
        path: account.data.path,
        accountIndex: account.data.index,
        publicKey: account.data.publicKey,
        deviceId: device.id,
        vendor: "trezor",
      });
    },

    async signTransaction(
      device: HardwareWalletDevice,
      input: SignTransactionInput & { accountIndex?: number },
    ): Promise<SorokitResult<string>> {
      const sessionResult = await ensureSession(
        device.transport === "usb" || device.transport === "webusb" || device.transport === "bridge"
          ? device.transport
          : defaultTransport,
      );
      if (sessionResult.status === "error") return sessionResult;
      return sessionResult.data.signTransaction({
        ...input,
        accountIndex: input.accountIndex ?? defaultAccountIndex,
      });
    },

    getCapabilities(): HardwareWalletCapabilities {
      return {
        provider: "TREZOR",
        signTransaction: true,
        getPublicKey: true,
        supportsBlindSigning: false,
        supportsContractData: false,
        supportsBip32Derivation: true,
        supportsMultiAccount: true,
        supportsMessageSigning: false,
        transports: ["usb", "webusb", "bridge"],
      };
    },
  };
}

// ─── Multi-adapter HardwareWalletManager ──────────────────────────────────────

/**
 * Coordinates multiple hardware wallet adapters (Ledger, Trezor, custom) with
 * unified connection, BIP-32 key derivation, signing, and transport cleanup.
 */
export class HardwareWalletManager {
  private readonly adapters = new Map<string, HardwareWalletAdapter>();
  private readonly connectedDevices = new Map<string, HardwareWalletDevice>();

  constructor(adapters: HardwareWalletAdapter[] = []) {
    for (const adapter of adapters) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: HardwareWalletAdapter): void {
    this.adapters.set(adapter.provider.toUpperCase(), adapter);
  }

  unregisterAdapter(provider: string): boolean {
    const key = provider.toUpperCase();
    this.connectedDevices.delete(key);
    return this.adapters.delete(key);
  }

  getAdapter(provider: string): HardwareWalletAdapter | undefined {
    return this.adapters.get(provider.toUpperCase());
  }

  listProviders(): string[] {
    return Array.from(this.adapters.keys());
  }

  getConnectedDevice(provider: string): HardwareWalletDevice | undefined {
    return this.connectedDevices.get(provider.toUpperCase());
  }

  async connect(
    provider: string,
    options?: HardwareWalletConnectOptions,
  ): Promise<SorokitResult<HardwareWalletDevice>> {
    const key = provider.toUpperCase();
    const adapter = this.adapters.get(key);
    if (!adapter) {
      return err(
        SorokitErrorCode.WALLET_NOT_FOUND,
        `No hardware wallet adapter registered for provider "${provider}".`,
      );
    }
    const result = await connectHardwareWallet(adapter, options);
    if (result.status === "ok") {
      this.connectedDevices.set(key, result.data);
    }
    return result;
  }

  async deriveKey(
    provider: string,
    options?: Bip32DerivationOptions,
  ): Promise<SorokitResult<DerivedHardwareKey>> {
    const key = provider.toUpperCase();
    const adapter = this.adapters.get(key);
    if (!adapter) {
      return err(
        SorokitErrorCode.WALLET_NOT_FOUND,
        `No hardware wallet adapter registered for provider "${provider}".`,
      );
    }
    const device = this.connectedDevices.get(key);
    if (!device) {
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        `Hardware wallet "${provider}" is not connected.`,
      );
    }
    return deriveHardwareWalletKey(adapter, device, options);
  }

  async signTransaction(
    provider: string,
    input: SignTransactionInput,
  ): Promise<SorokitResult<string>> {
    const key = provider.toUpperCase();
    const adapter = this.adapters.get(key);
    if (!adapter) {
      return err(
        SorokitErrorCode.WALLET_NOT_FOUND,
        `No hardware wallet adapter registered for provider "${provider}".`,
      );
    }
    const device = this.connectedDevices.get(key);
    if (!device) {
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        `Hardware wallet "${provider}" is not connected.`,
      );
    }
    return signTransactionWithHardwareWallet(adapter, device, input);
  }

  async disconnect(provider: string): Promise<SorokitResult<undefined>> {
    const key = provider.toUpperCase();
    const adapter = this.adapters.get(key);
    if (!adapter) {
      return ok(undefined);
    }
    const device = this.connectedDevices.get(key);
    this.connectedDevices.delete(key);
    return disconnectHardwareWallet(adapter, device);
  }

  async disconnectAll(): Promise<SorokitResult<undefined>> {
    for (const [key, adapter] of this.adapters.entries()) {
      const device = this.connectedDevices.get(key);
      this.connectedDevices.delete(key);
      const res = await disconnectHardwareWallet(adapter, device);
      if (res.status === "error") return res;
    }
    return ok(undefined);
  }
}
