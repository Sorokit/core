/**
 * Wallet Session Persistence, Encryption, Multi-Backend Storage & Revocation (#671, #1117)
 *
 * Persists wallet sessions locally with encryption, TTL enforcement (24h default),
 * revocation tracking, secure logout cleanup, and pluggable storage backends
 * (localStorage, IndexedDB, or custom async/sync adapters).
 */

import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";
import type { WalletType } from "./types";

export interface WalletState {
  accountId: string;
  connectedAt: number;
  expiresAt: number;
  network: string;
}

export interface SessionData {
  sessionId?: string;
  publicKey: string;
  walletType?: WalletType | string;
  network?: string;
  connectedAt: number;
  expiresAt: number;
  revoked?: boolean;
  metadata?: Record<string, unknown>;
}

export interface WalletConnection {
  publicKey: string;
  walletType?: WalletType | string;
  network?: string;
  metadata?: Record<string, unknown>;
}

export type SessionStorageBackendType = "localStorage" | "indexedDB" | "custom";

export interface SessionStorageBackend {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  remove(key: string): Promise<void> | void;
}

export interface IndexedDBSessionBackendOptions {
  dbName?: string;
  storeName?: string;
}

export interface SessionPersistenceOptions {
  ttlMs?: number;
  encryptionKey?: string;
  storage?: Storage;
  storageBackend?: SessionStorageBackendType | SessionStorageBackend;
  indexedDBOptions?: IndexedDBSessionBackendOptions;
  storageKey?: string;
}

export interface EncryptedSessionPayload {
  __sorokit_encrypted: true;
  version: 1;
  iv: string;
  ciphertext: string;
  expiresAt: number;
}

export const DEFAULT_SESSION_KEY = "sorokit_wallet_session";
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_ENCRYPTION_SECRET = "sorokit_session_encryption_secret_v1";
const DEFAULT_IDB_NAME = "sorokit_wallet_sessions";
const DEFAULT_IDB_STORE = "sessions";

// Track explicitly revoked session IDs in memory
const revokedSessionIds = new Set<string>();

function generateSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

// ─── Storage Backends ─────────────────────────────────────────────────────────

/**
 * Create a SessionStorageBackend backed by browser localStorage.
 * Returns null if localStorage is unavailable.
 */
export function createLocalStorageSessionBackend(
  storage?: Storage,
): SessionStorageBackend | null {
  const target =
    storage ??
    (typeof window !== "undefined" && window.localStorage
      ? window.localStorage
      : typeof globalThis !== "undefined" &&
          (globalThis as unknown as { localStorage?: Storage }).localStorage
        ? (globalThis as unknown as { localStorage: Storage }).localStorage
        : null);

  if (!target) return null;

  return {
    get(key: string): string | null {
      return target.getItem(key);
    },
    set(key: string, value: string): void {
      target.setItem(key, value);
    },
    remove(key: string): void {
      target.removeItem(key);
    },
  };
}

/**
 * Create a SessionStorageBackend backed by IndexedDB.
 * Returns null if indexedDB is unavailable in the current environment.
 */
export function createIndexedDBSessionBackend(
  options?: IndexedDBSessionBackendOptions,
): SessionStorageBackend | null {
  const idb =
    typeof globalThis !== "undefined"
      ? (globalThis as unknown as { indexedDB?: IDBFactory }).indexedDB
      : undefined;

  if (!idb) return null;

  const dbName = options?.dbName ?? DEFAULT_IDB_NAME;
  const storeName = options?.storeName ?? DEFAULT_IDB_STORE;

  const openDb = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const request = idb.open(dbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("Failed to open IndexedDB session store"));
    });

  return {
    async get(key: string): Promise<string | null> {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        const req = store.get(key);
        req.onsuccess = () => {
          resolve(typeof req.result === "string" ? req.result : null);
        };
        req.onerror = () => reject(req.error ?? new Error("IndexedDB get failed"));
      });
    },
    async set(key: string, value: string): Promise<void> {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const req = store.put(value, key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error("IndexedDB set failed"));
      });
    },
    async remove(key: string): Promise<void> {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const req = store.delete(key);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error("IndexedDB remove failed"));
      });
    },
  };
}

/**
 * Create an in-memory SessionStorageBackend (useful for SSR, Node, or testing).
 */
export function createMemorySessionBackend(): SessionStorageBackend {
  const store = new Map<string, string>();
  return {
    get(key: string): string | null {
      return store.get(key) ?? null;
    },
    set(key: string, value: string): void {
      store.set(key, value);
    },
    remove(key: string): void {
      store.delete(key);
    },
  };
}

/**
 * Wrap a user-supplied custom storage adapter as a SessionStorageBackend.
 */
export function createCustomSessionBackend(
  adapter: SessionStorageBackend,
): SessionStorageBackend {
  if (
    !adapter ||
    typeof adapter.get !== "function" ||
    typeof adapter.set !== "function" ||
    typeof adapter.remove !== "function"
  ) {
    throw new TypeError(
      "Custom session backend must implement get, set, and remove methods",
    );
  }
  return adapter;
}

function isCustomBackend(
  backend: SessionPersistenceOptions["storageBackend"],
): backend is SessionStorageBackend {
  return (
    typeof backend === "object" &&
    backend !== null &&
    typeof backend.get === "function" &&
    typeof backend.set === "function" &&
    typeof backend.remove === "function"
  );
}

// ─── Crypto Helpers ───────────────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey(
    "raw",
    keyMaterial,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptSessionPayload(
  plaintext: string,
  secret: string,
  expiresAt: number,
): Promise<EncryptedSessionPayload> {
  if (typeof crypto !== "undefined" && crypto.subtle && crypto.getRandomValues) {
    const key = await deriveAesKey(secret);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);
    const encryptedBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      encoded,
    );
    return {
      __sorokit_encrypted: true,
      version: 1,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(encryptedBuf)),
      expiresAt,
    };
  }

  // Fallback cipher for environments without WebCrypto
  const enc = new TextEncoder();
  const bytes = enc.encode(plaintext);
  const secretBytes = enc.encode(secret);
  const xorBytes = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    xorBytes[i] = bytes[i]! ^ (secretBytes[i % secretBytes.length] ?? 0);
  }
  return {
    __sorokit_encrypted: true,
    version: 1,
    iv: "fallback",
    ciphertext: bytesToBase64(xorBytes),
    expiresAt,
  };
}

export async function decryptSessionPayload(
  payload: EncryptedSessionPayload,
  secret: string,
): Promise<string> {
  if (payload.iv !== "fallback" && typeof crypto !== "undefined" && crypto.subtle) {
    const key = await deriveAesKey(secret);
    const iv = base64ToBytes(payload.iv);
    const ciphertext = base64ToBytes(payload.ciphertext);
    const decryptedBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer,
      },
      key,
      ciphertext.buffer.slice(
        ciphertext.byteOffset,
        ciphertext.byteOffset + ciphertext.byteLength,
      ) as ArrayBuffer,
    );
    return new TextDecoder().decode(decryptedBuf);
  }

  const xorBytes = base64ToBytes(payload.ciphertext);
  const enc = new TextEncoder();
  const secretBytes = enc.encode(secret);
  const plainBytes = new Uint8Array(xorBytes.length);
  for (let i = 0; i < xorBytes.length; i++) {
    plainBytes[i] = xorBytes[i]! ^ (secretBytes[i % secretBytes.length] ?? 0);
  }
  return new TextDecoder().decode(plainBytes);
}

function resolveStorage(options?: SessionPersistenceOptions): Storage | null {
  if (options?.storage) return options.storage;
  if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
  if (
    typeof globalThis !== "undefined" &&
    (globalThis as unknown as { localStorage?: Storage }).localStorage
  ) {
    return (globalThis as unknown as { localStorage: Storage }).localStorage;
  }
  return null;
}

function resolveStorageBackend(
  options?: SessionPersistenceOptions,
): SessionStorageBackend | null {
  if (isCustomBackend(options?.storageBackend)) {
    return options.storageBackend;
  }
  if (options?.storageBackend === "indexedDB") {
    return createIndexedDBSessionBackend(options.indexedDBOptions);
  }
  if (options?.storageBackend === "localStorage" || options?.storage) {
    return createLocalStorageSessionBackend(options?.storage);
  }
  return createLocalStorageSessionBackend();
}

// ─── Validation & Revocation ──────────────────────────────────────────────────

/** Check whether a session ID has been revoked. */
export function isSessionRevoked(sessionId: string): boolean {
  return revokedSessionIds.has(sessionId);
}

/** Clear the in-memory revoked session ID registry (primarily for testing). */
export function clearRevokedSessions(): void {
  revokedSessionIds.clear();
}

/**
 * Check whether a session is valid, not revoked, and not expired.
 */
export function isSessionValid(session: SessionData | null | undefined): boolean {
  if (!session || typeof session !== "object") return false;
  if (!session.publicKey || typeof session.publicKey !== "string") return false;
  if (typeof session.expiresAt !== "number") return false;
  if (session.revoked === true) return false;
  if (session.sessionId && revokedSessionIds.has(session.sessionId)) return false;
  return Date.now() < session.expiresAt;
}

// ─── Core Persistence Functions ───────────────────────────────────────────────

/**
 * Persist wallet connection session to the configured storage backend with encryption and TTL.
 */
export async function saveSession(
  connection: WalletConnection,
  options?: SessionPersistenceOptions,
): Promise<SorokitResult<SessionData>> {
  try {
    if (!connection || !connection.publicKey) {
      return err(
        SorokitErrorCode.WALLET_CONNECT_FAILED,
        "Cannot persist session without a valid publicKey",
      );
    }

    const ttlMs = options?.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    if (typeof ttlMs !== "number" || ttlMs <= 0) {
      return err(
        SorokitErrorCode.WALLET_CONNECT_FAILED,
        "Session ttlMs must be a positive number",
      );
    }

    const now = Date.now();
    const sessionData: SessionData = {
      sessionId: generateSessionId(),
      publicKey: connection.publicKey,
      ...(connection.walletType ? { walletType: connection.walletType } : {}),
      ...(connection.network ? { network: connection.network } : {}),
      connectedAt: now,
      expiresAt: now + ttlMs,
      revoked: false,
      ...(connection.metadata ? { metadata: connection.metadata } : {}),
    };

    const backend = resolveStorageBackend(options);
    if (!backend) {
      return err(
        SorokitErrorCode.WALLET_CONNECT_FAILED,
        "No storage mechanism available for session persistence",
      );
    }

    const storageKey = options?.storageKey ?? DEFAULT_SESSION_KEY;
    const secret = options?.encryptionKey ?? DEFAULT_ENCRYPTION_SECRET;
    const encrypted = await encryptSessionPayload(
      JSON.stringify(sessionData),
      secret,
      sessionData.expiresAt,
    );

    await backend.set(storageKey, JSON.stringify(encrypted));
    return ok(sessionData);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Failed to persist wallet session",
      cause,
    );
  }
}

/**
 * Restore persisted wallet session from storage, decrypting and enforcing TTL & revocation.
 */
export async function restoreSession(
  options?: SessionPersistenceOptions,
): Promise<SorokitResult<SessionData>> {
  try {
    const backend = resolveStorageBackend(options);
    if (!backend) {
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        "No storage mechanism available for session persistence",
      );
    }

    const storageKey = options?.storageKey ?? DEFAULT_SESSION_KEY;
    const raw = await backend.get(storageKey);
    if (!raw) {
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        "No saved wallet session found in storage",
      );
    }

    const secret = options?.encryptionKey ?? DEFAULT_ENCRYPTION_SECRET;
    let sessionData: SessionData;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && parsed.__sorokit_encrypted) {
        const decryptedJson = await decryptSessionPayload(
          parsed as unknown as EncryptedSessionPayload,
          secret,
        );
        sessionData = JSON.parse(decryptedJson) as SessionData;
      } else {
        // Fallback for unencrypted / legacy sessions
        sessionData = {
          publicKey:
            typeof parsed.publicKey === "string"
              ? parsed.publicKey
              : typeof parsed.accountId === "string"
                ? parsed.accountId
                : "",
          ...(typeof parsed.sessionId === "string"
            ? { sessionId: parsed.sessionId }
            : {}),
          ...(parsed.walletType !== undefined
            ? { walletType: parsed.walletType as WalletType | string }
            : {}),
          ...(typeof parsed.network === "string" ? { network: parsed.network } : {}),
          connectedAt:
            typeof parsed.connectedAt === "number" ? parsed.connectedAt : Date.now(),
          expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
          ...(parsed.revoked === true ? { revoked: true } : {}),
          ...(parsed.metadata !== undefined
            ? { metadata: parsed.metadata as Record<string, unknown> }
            : {}),
        };
      }
    } catch (cause) {
      return err(
        SorokitErrorCode.WALLET_CONNECT_FAILED,
        "Failed to decrypt or parse saved wallet session",
        cause,
      );
    }

    if (
      sessionData.revoked === true ||
      (sessionData.sessionId !== undefined &&
        revokedSessionIds.has(sessionData.sessionId))
    ) {
      await clearSessionAsync(options);
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        "Saved wallet session has been revoked",
      );
    }

    if (!isSessionValid(sessionData)) {
      await clearSessionAsync(options);
      return err(
        SorokitErrorCode.WALLET_NOT_CONNECTED,
        "Saved wallet session has expired",
      );
    }

    return ok(sessionData);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Failed to restore wallet session",
      cause,
    );
  }
}

/**
 * Clear persisted wallet session synchronously (for localStorage / Storage adapters).
 */
export function clearSession(
  options?: Pick<SessionPersistenceOptions, "storage" | "storageKey">,
): SorokitResult<void> {
  try {
    const storage = resolveStorage(options as SessionPersistenceOptions);
    if (storage) {
      const storageKey = options?.storageKey ?? DEFAULT_SESSION_KEY;
      // Overwrite before removal for secure cleanup
      storage.setItem(storageKey, "");
      storage.removeItem(storageKey);
    }
    return ok(undefined);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Failed to clear wallet session",
      cause,
    );
  }
}

/**
 * Clear persisted wallet session asynchronously across any storage backend
 * (localStorage, IndexedDB, or custom), overwriting before removal.
 */
export async function clearSessionAsync(
  options?: SessionPersistenceOptions,
): Promise<SorokitResult<void>> {
  try {
    const backend = resolveStorageBackend(options);
    if (backend) {
      const storageKey = options?.storageKey ?? DEFAULT_SESSION_KEY;
      await backend.set(storageKey, "");
      await backend.remove(storageKey);
    }
    return ok(undefined);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Failed to clear wallet session",
      cause,
    );
  }
}

/**
 * Revoke the currently persisted session (or a specific sessionId) and securely
 * wipe it from storage on logout.
 */
export async function revokeSession(
  options?: SessionPersistenceOptions & { sessionId?: string },
): Promise<SorokitResult<void>> {
  try {
    if (options?.sessionId) {
      revokedSessionIds.add(options.sessionId);
    } else {
      const existing = await restoreSession(options);
      if (existing.status === "ok" && existing.data.sessionId) {
        revokedSessionIds.add(existing.data.sessionId);
      }
    }

    return await clearSessionAsync(options);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Failed to revoke wallet session",
      cause,
    );
  }
}

// ─── Session Manager Class ────────────────────────────────────────────────────

/**
 * High-level manager for wallet session persistence with configured backend,
 * encryption key, TTL, and logout/revocation lifecycle.
 */
export class WalletSessionManager {
  private readonly defaultOptions: SessionPersistenceOptions;

  constructor(options: SessionPersistenceOptions = {}) {
    this.defaultOptions = { ...options };
  }

  private mergeOptions(
    overrides?: SessionPersistenceOptions,
  ): SessionPersistenceOptions {
    return { ...this.defaultOptions, ...overrides };
  }

  async save(
    connection: WalletConnection,
    overrides?: SessionPersistenceOptions,
  ): Promise<SorokitResult<SessionData>> {
    return saveSession(connection, this.mergeOptions(overrides));
  }

  async restore(
    overrides?: SessionPersistenceOptions,
  ): Promise<SorokitResult<SessionData>> {
    return restoreSession(this.mergeOptions(overrides));
  }

  async revoke(
    sessionId?: string,
    overrides?: SessionPersistenceOptions,
  ): Promise<SorokitResult<void>> {
    return revokeSession({
      ...this.mergeOptions(overrides),
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
  }

  async logout(
    overrides?: SessionPersistenceOptions,
  ): Promise<SorokitResult<void>> {
    return revokeSession(this.mergeOptions(overrides));
  }

  isValid(session: SessionData | null | undefined): boolean {
    return isSessionValid(session);
  }

  isRevoked(sessionId: string): boolean {
    return isSessionRevoked(sessionId);
  }
}

/** Create a configured WalletSessionManager instance. */
export function createWalletSessionManager(
  options?: SessionPersistenceOptions,
): WalletSessionManager {
  return new WalletSessionManager(options);
}

// ─── Legacy compatibility functions (preserves existing tests) ───────────────

export function saveWalletSession(state: WalletState): SorokitResult<void> {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(DEFAULT_SESSION_KEY, JSON.stringify(state));
    }
    return ok(undefined);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Unable to save wallet session",
      cause,
    );
  }
}

export function loadWalletSession(): SorokitResult<WalletState | null> {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(DEFAULT_SESSION_KEY);
      if (!raw) return ok(null);
      const state = JSON.parse(raw) as WalletState;
      if (Date.now() > state.expiresAt) {
        clearWalletSession();
        return ok(null);
      }
      return ok(state);
    }
    return ok(null);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Unable to load wallet session",
      cause,
    );
  }
}

export function clearWalletSession(): SorokitResult<void> {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(DEFAULT_SESSION_KEY);
    }
    return ok(undefined);
  } catch (cause) {
    return err(
      SorokitErrorCode.WALLET_CONNECT_FAILED,
      cause instanceof Error ? cause.message : "Unable to clear wallet session",
      cause,
    );
  }
}
