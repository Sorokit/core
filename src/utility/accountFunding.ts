/**
 * Account funding automation (#1093).
 *
 * Testnet and futurenet development workflows need funded accounts, but a
 * single Friendbot endpoint is unreliable under load. This module funds
 * accounts through an ordered provider chain — Friendbot first, custom
 * funder endpoints as fallbacks — and only reports success after the account
 * is confirmed to exist on Horizon.
 *
 * Every attempt (successful or not) is recorded in a per-account funding
 * history so applications can audit how an account was funded.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { createHorizonServer } from "../shared/serverFactory";
import { sleep } from "../shared";
import { err, ok, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Testnet Friendbot endpoint (primary provider). */
export const FRIENDBOT_TESTNET_URL = "https://friendbot.stellar.org";

/** Futurenet Friendbot endpoint. */
export const FRIENDBOT_FUTURENET_URL = "https://friendbot-futurenet.stellar.org";

export const DEFAULT_FUNDING_CONFIRMATION_TIMEOUT_MS = 30_000;
export const DEFAULT_FUNDING_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_FUNDING_HISTORY_LIMIT = 100;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Funding network selector; mainnet has no faucet. */
export type FundingNetwork = "mainnet" | "testnet" | "futurenet";

/** Outcome of a single provider funding attempt. */
export interface ProviderFundOutcome {
  /** Whether the provider accepted the funding request. */
  ok: boolean;
  /** Provider-supplied transaction hash, when available. */
  txHash?: string;
  /** Human-readable failure/success detail for history records. */
  detail?: string;
}

/**
 * A funding provider. Built-ins: {@link createFriendbotProvider} and
 * {@link createCustomFunderProvider}; tests and applications can supply
 * their own implementations.
 */
export interface FundingProvider {
  /** Provider name recorded in funding history. */
  readonly name: string;
  /** Attempt to fund the given account. Must resolve, never reject. */
  fund(accountId: string): Promise<ProviderFundOutcome>;
}

export interface CustomFunderConfig {
  /** Provider name recorded in history. */
  name: string;
  /**
   * Fully-qualified funder endpoint. `{accountId}` in the URL is replaced
   * with the target account (URL-encoded); otherwise the account is sent as
   * a JSON body field `accountId` for non-GET methods.
   */
  url: string;
  /** HTTP method (default GET). */
  method?: string;
  /** Optional extra headers merged onto the request. */
  headers?: Record<string, string>;
  /** Optional JSON body sent for non-GET requests. */
  body?: Record<string, unknown>;
  /** Additional HTTP status codes treated as success (200–299 always are). */
  successStatuses?: number[];
}

/** One recorded provider attempt for an account. */
export interface FundingAttemptRecord {
  provider: string;
  ok: boolean;
  txHash?: string;
  detail?: string;
  startedAt: number;
  finishedAt: number;
}

/** Per-account funding history entry. */
export interface FundingHistoryEntry {
  accountId: string;
  /** True once an attempt has been confirmed on Horizon. */
  funded: boolean;
  /** Name of the provider whose attempt was confirmed. */
  fundedBy?: string;
  /** Confirmation timestamp (Unix ms). */
  fundedAt?: number;
  /** Every provider attempt ever made for this account, oldest first. */
  attempts: FundingAttemptRecord[];
}

/** Result of a fund() call. */
export interface FundAccountResult {
  accountId: string;
  /** True only after Horizon confirmed the account exists. */
  funded: boolean;
  /** Provider whose attempt was confirmed (present when funded). */
  fundedBy?: string;
  txHash?: string;
  /** Attempts made during this fund() call only. */
  attempts: FundingAttemptRecord[];
  durationMs: number;
}

export interface FundAccountOptions {
  /**
   * Wait until Horizon reports the account before returning (default true).
   * When false, provider-reported success is trusted immediately.
   */
  waitForConfirmation?: boolean;
  /** Confirmation deadline (default 30s). */
  confirmationTimeoutMs?: number;
  /** Horizon poll interval while waiting (default 1s). */
  pollIntervalMs?: number;
  /** Provider chain override for this call only. */
  providers?: FundingProvider[];
}

export interface AccountFundingConfig {
  /** Horizon base URL used for existence confirmation. */
  horizonUrl: string;
  /** Provider chain, tried in order. Defaults to testnet Friendbot only. */
  providers?: FundingProvider[];
  /** Network gate: funding via faucets is refused on mainnet. */
  network?: FundingNetwork;
  /** Maximum history entries retained per account (default 100). */
  historyLimit?: number;
}

// ─── Provider helpers ──────────────────────────────────────────────────────────

/** Friendbot base URL for a network, or null when the network has none. */
export function friendbotUrlForNetwork(network: FundingNetwork): string | null {
  if (network === "testnet") return FRIENDBOT_TESTNET_URL;
  if (network === "futurenet") return FRIENDBOT_FUTURENET_URL;
  return null; // mainnet has no faucet
}

/** Extract `txHash` from a funder response body when the provider includes one. */
function readTxHashFromBody(body: unknown): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const candidate = record.hash ?? record.tx_hash ?? record.transactionHash;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

async function parseBodyJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/**
 * Build a Friendbot provider for a base URL.
 * Uses the `?addr=` query convention this SDK's e2e suite already relies on.
 */
export function createFriendbotProvider(baseUrl = FRIENDBOT_TESTNET_URL): FundingProvider {
  return {
    name: "friendbot",
    async fund(accountId: string): Promise<ProviderFundOutcome> {
      const url = `${baseUrl}?addr=${encodeURIComponent(accountId)}`;
      try {
        const response = await fetch(url, { method: "GET" });
        const body = await parseBodyJson(response).catch(() => undefined);
        if (response.ok) {
          const outcome: ProviderFundOutcome = { ok: true };
          const txHash = readTxHashFromBody(body);
          if (txHash) outcome.txHash = txHash;
          return outcome;
        }
        return {
          ok: false,
          detail: `Friendbot responded with HTTP ${response.status}${response.statusText ? ` (${response.statusText})` : ""}.`,
        };
      } catch (cause) {
        return {
          ok: false,
          detail: `Friendbot request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        };
      }
    },
  };
}

/**
 * Build a custom funder provider against an arbitrary HTTP endpoint.
 * Treats 2xx (plus configured `successStatuses`) as accepted funding
 * requests and records any `hash` field from the JSON response.
 */
export function createCustomFunderProvider(config: CustomFunderConfig): FundingProvider {
  const successStatuses = new Set<number>(config.successStatuses ?? []);
  return {
    name: config.name,
    async fund(accountId: string): Promise<ProviderFundOutcome> {
      const url = config.url.includes("{accountId}")
        ? config.url.replace("{accountId}", encodeURIComponent(accountId))
        : config.url;
      const method = (config.method ?? "GET").toUpperCase();
      const headers: Record<string, string> = { ...config.headers };
      let body: string | undefined;
      if (method !== "GET" && method !== "HEAD") {
        headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
        body = JSON.stringify({ accountId, ...(config.body ?? {}) });
      }
      try {
        const response = await fetch(url, {
          method,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          ...(body !== undefined ? { body } : {}),
        });
        const parsed = await parseBodyJson(response).catch(() => undefined);
        if (response.ok || successStatuses.has(response.status)) {
          const outcome: ProviderFundOutcome = { ok: true };
          const txHash = readTxHashFromBody(parsed);
          if (txHash) outcome.txHash = txHash;
          return outcome;
        }
        return {
          ok: false,
          detail: `Custom funder "${config.name}" responded with HTTP ${response.status}.`,
        };
      } catch (cause) {
        return {
          ok: false,
          detail: `Custom funder "${config.name}" request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        };
      }
    },
  };
}

// ─── Confirmation polling ──────────────────────────────────────────────────────

/** Poll Horizon until the account exists, the deadline passes, or it errors fatally. */
async function waitForAccountConfirmation(
  horizonUrl: string,
  accountId: string,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<SorokitResult<true>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await createHorizonServer(horizonUrl).loadAccount(accountId);
      return ok(true);
    } catch (cause) {
      // 404-style misses are expected right after funding; keep polling.
      // Anything else (network failure) is surfaced transparently.
      const status = (cause as Record<string, any> | null)?.response?.status;
      const isMiss = status === 404 || status === undefined;
      if (!isMiss) {
        return err(
          SorokitErrorCode.ACCOUNT_FETCH_FAILED,
          `Funding confirmation failed while loading account ${accountId} from Horizon: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        );
      }
    }
    if (Date.now() + pollIntervalMs > deadline) {
      return err(
        SorokitErrorCode.OPERATION_TIMEOUT,
        `Funding was requested for ${accountId} but the account was not visible on Horizon within ${timeoutMs}ms.`,
      );
    }
    await sleep(pollIntervalMs);
  }
}

// ─── Funding manager ───────────────────────────────────────────────────────────

/**
 * Funds accounts through a provider chain with fallbacks, history tracking,
 * and Horizon-confirmed success.
 *
 * ```ts
 * const funder = createAccountFundingManager({
 *   horizonUrl: "https://horizon-testnet.stellar.org",
 *   network: "testnet",
 *   providers: [
 *     createFriendbotProvider(),
 *     createCustomFunderProvider({ name: "internal-faucet", url: "https://faucet.internal/{accountId}" }),
 *   ],
 * });
 * const result = await funder.fund(publicKey);
 * ```
 */
export class AccountFundingManager {
  private readonly _horizonUrl: string;
  private readonly _network: FundingNetwork | undefined;
  private readonly _providers: FundingProvider[];
  private readonly _historyLimit: number;
  private readonly _history = new Map<string, FundingHistoryEntry>();

  constructor(config: AccountFundingConfig) {
    if (!config.horizonUrl) {
      throw new RangeError("AccountFundingManager: horizonUrl is required");
    }
    this._horizonUrl = config.horizonUrl;
    this._network = config.network;
    this._providers = config.providers ?? [createFriendbotProvider()];
    if (this._providers.length === 0) {
      throw new RangeError("AccountFundingManager: at least one funding provider is required");
    }
    this._historyLimit =
      config.historyLimit !== undefined && Number.isFinite(config.historyLimit) && config.historyLimit > 0
        ? Math.floor(config.historyLimit)
        : DEFAULT_FUNDING_HISTORY_LIMIT;
  }

  /** Provider chain used when `fund` receives no override. */
  get providers(): readonly FundingProvider[] {
    return this._providers;
  }

  /** History entry for one account (a detached copy), or undefined. */
  getHistory(accountId?: string): FundingHistoryEntry[] {
    if (accountId !== undefined) {
      const entry = this._history.get(accountId);
      return entry ? [{ ...entry, attempts: [...entry.attempts] }] : [];
    }
    return [...this._history.values()].map((entry) => ({
      ...entry,
      attempts: [...entry.attempts],
    }));
  }

  /** Clear history for one account (or everything when omitted). */
  clearHistory(accountId?: string): void {
    if (accountId !== undefined) this._history.delete(accountId);
    else this._history.clear();
  }

  private recordAttempt(accountId: string, record: FundingAttemptRecord): void {
    let entry = this._history.get(accountId);
    if (!entry) {
      entry = { accountId, funded: false, attempts: [] };
      this._history.set(accountId, entry);
    }
    entry.attempts.push(record);
    if (entry.attempts.length > this._historyLimit) {
      entry.attempts.splice(0, entry.attempts.length - this._historyLimit);
    }
  }

  private markFunded(accountId: string, provider: string, txHash?: string): void {
    const entry = this._history.get(accountId);
    if (!entry) return;
    entry.funded = true;
    entry.fundedBy = provider;
    entry.fundedAt = Date.now();
    if (txHash !== undefined) {
      const last = entry.attempts[entry.attempts.length - 1];
      if (last) last.txHash = txHash;
    }
  }

  /**
   * Fund an account, trying each provider in order until one is accepted
   * *and* Horizon confirms the account exists. Every attempt — including
   * fallbacks and confirmation timeouts — is appended to the account's
   * funding history before returning.
   */
  async fund(
    accountId: string,
    options: FundAccountOptions = {},
  ): Promise<SorokitResult<FundAccountResult>> {
    if (!StrKey.isValidEd25519PublicKey(accountId)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `Invalid account address: ${accountId}`,
      );
    }
    if (this._network === "mainnet") {
      return err(
        SorokitErrorCode.MAINNET_SAFETY_LIMIT,
        "Account funding is only available on testnet/futurenet; mainnet accounts cannot be faucet-funded.",
      );
    }

    const providers = options.providers ?? this._providers;
    if (providers.length === 0) {
      return err(
        SorokitErrorCode.INVALID_CONFIG,
        "No funding providers configured.",
      );
    }

    const waitForConfirmation = options.waitForConfirmation ?? true;
    const timeoutMs =
      options.confirmationTimeoutMs ?? DEFAULT_FUNDING_CONFIRMATION_TIMEOUT_MS;
    const pollIntervalMs =
      options.pollIntervalMs ?? DEFAULT_FUNDING_POLL_INTERVAL_MS;

    const startedAt = Date.now();
    const attempts: FundingAttemptRecord[] = [];

    for (const provider of providers) {
      const attemptStartedAt = Date.now();
      const outcome = await provider.fund(accountId);
      const record: FundingAttemptRecord = {
        provider: provider.name,
        ok: outcome.ok,
        ...(outcome.txHash !== undefined ? { txHash: outcome.txHash } : {}),
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
        startedAt: attemptStartedAt,
        finishedAt: Date.now(),
      };
      attempts.push(record);
      this.recordAttempt(accountId, record);

      if (!outcome.ok) continue;

      // Provider accepted the request — confirm before declaring success.
      if (waitForConfirmation) {
        const confirmed = await waitForAccountConfirmation(
          this._horizonUrl,
          accountId,
          timeoutMs,
          pollIntervalMs,
        );
        if (confirmed.status === "error") {
          // Transparent failure: provider accepted, chain never confirmed.
          return err(
            confirmed.error.code,
            confirmed.error.message,
            confirmed.error.cause,
          );
        }
      }

      this.markFunded(accountId, provider.name, outcome.txHash);

      return ok({
        accountId,
        funded: true,
        fundedBy: provider.name,
        ...(outcome.txHash !== undefined ? { txHash: outcome.txHash } : {}),
        attempts,
        durationMs: Date.now() - startedAt,
      });
    }

    return ok({
      accountId,
      funded: false,
      attempts,
      durationMs: Date.now() - startedAt,
    });
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────────

/** Create an {@link AccountFundingManager}. */
export function createAccountFundingManager(
  config: AccountFundingConfig,
): AccountFundingManager {
  return new AccountFundingManager(config);
}
