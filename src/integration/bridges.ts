import { SorokitErrorCode, err, ok } from "../shared/response";
import type { SorokitError, SorokitResult } from "../shared/response";

export type BridgeStatus = "pending" | "confirming" | "completed" | "failed";
export interface BridgeLeg {
  chain: string;
  txId: string;
  confirmations?: number;
}
export interface BridgeTransfer {
  id: string;
  bridge: string;
  source: BridgeLeg;
  destination?: BridgeLeg;
  status: BridgeStatus;
  error?: string;
  updatedAt: number;
}
export interface BridgeProvider {
  initiate(input: { bridge: string; sourceChain: string; destinationChain: string; asset: string; amount: string; sender: string; recipient: string }): Promise<{ txId: string }>;
  getStatus(input: { bridge: string; transferId: string; source: BridgeLeg; destination?: BridgeLeg }): Promise<BridgeTransfer | BridgeStatus>;
}
export interface BridgeOptions {
  provider: BridgeProvider;
  onStatus?: (transfer: BridgeTransfer) => void;
  intervalMs?: number;
  maxPolls?: number;
  signal?: AbortSignal;
}

const FINAL: BridgeStatus[] = ["completed", "failed"];
const transferIds = new Map<string, BridgeTransfer>();

function validText(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function emit(options: BridgeOptions, transfer: BridgeTransfer): BridgeTransfer {
  transferIds.set(transfer.id, transfer);
  options.onStatus?.(transfer);
  return transfer;
}

/** Start a cross-chain transfer using an implementation-specific bridge adapter. */
export async function initiateBridgeTransfer(input: {
  bridge: string; sourceChain: string; destinationChain: string; asset: string; amount: string; sender: string; recipient: string;
}, options: BridgeOptions): Promise<SorokitResult<BridgeTransfer>> {
  if (!options?.provider || ![input.bridge, input.sourceChain, input.destinationChain, input.asset, input.amount, input.sender, input.recipient].every(validText)) {
    return err(SorokitErrorCode.VALIDATION, "Bridge provider and all transfer fields must be provided");
  }
  if (input.sourceChain === input.destinationChain || !Number.isFinite(Number(input.amount)) || Number(input.amount) <= 0) {
    return err(SorokitErrorCode.VALIDATION, "Bridge transfer requires distinct chains and a positive amount");
  }
  try {
    const initiated = await options.provider.initiate(input);
    if (!validText(initiated?.txId)) return err(SorokitErrorCode.VALIDATION, "Bridge adapter did not return a transaction ID");
    const transfer: BridgeTransfer = {
      id: `${input.sourceChain}:${initiated.txId}`, bridge: input.bridge,
      source: { chain: input.sourceChain, txId: initiated.txId }, status: "pending", updatedAt: Date.now(),
    };
    return ok(emit(options, transfer));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return err(SorokitErrorCode.TX_SUBMIT_FAILED, `Failed to initiate bridge transfer: ${message}`, cause);
  }
}

/** Poll transfer status until terminal, aborted, or the poll limit is reached. */
export async function trackBridgeTransfer(transfer: BridgeTransfer, options: BridgeOptions): Promise<SorokitResult<BridgeTransfer>> {
  const intervalMs = options.intervalMs ?? 5_000;
  const maxPolls = options.maxPolls ?? 60;
  if (!options?.provider || !transfer || !validText(transfer.id) || !Number.isFinite(intervalMs) || intervalMs < 0 || !Number.isInteger(maxPolls) || maxPolls < 1) {
    return err(SorokitErrorCode.VALIDATION, "Invalid bridge tracking options or transfer");
  }
  let current = transfer;
  for (let poll = 0; poll < maxPolls && !FINAL.includes(current.status); poll += 1) {
    if (options.signal?.aborted) return err(SorokitErrorCode.NETWORK_ERROR, "Bridge tracking was aborted");
    try {
      const response = await options.provider.getStatus({ bridge: current.bridge, transferId: current.id, source: current.source, ...(current.destination ? { destination: current.destination } : {}) });
      const next: BridgeTransfer = typeof response === "string" ? { ...current, status: response, updatedAt: Date.now() } : { ...current, ...response, updatedAt: Date.now() };
      if (!["pending", "confirming", "completed", "failed"].includes(next.status)) throw new Error(`Unknown bridge status: ${String(next.status)}`);
      current = emit(options, next);
      if (FINAL.includes(current.status)) break;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      current = emit(options, { ...current, status: "failed", error: message, updatedAt: Date.now() });
      return err(SorokitErrorCode.NETWORK_ERROR, `Failed to track bridge transfer: ${message}`, cause);
    }
    if (poll + 1 < maxPolls && intervalMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
  if (!FINAL.includes(current.status)) return err(SorokitErrorCode.NETWORK_ERROR, `Bridge transfer ${current.id} did not reach a final status after ${maxPolls} polls`);
  if (current.status === "failed") return err(SorokitErrorCode.TX_SUBMIT_FAILED, current.error ?? `Bridge transfer ${current.id} failed`);
  return ok(current);
}

/** Retrieve the latest transfer state observed in this process. */
export function getTrackedBridgeTransfer(id: string): BridgeTransfer | undefined { return transferIds.get(id); }

/** Create a polling tracker; error callbacks receive recoverable polling errors. */
export async function monitorBridgeTransfer(transfer: BridgeTransfer, options: BridgeOptions & { onError?: (error: SorokitError) => void }): Promise<SorokitResult<BridgeTransfer>> {
  const result = await trackBridgeTransfer(transfer, options);
  if (result.status === "error") options.onError?.(result.error);
  return result;
}
