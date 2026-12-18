/**
 * Wallet Event Emitter and Connection State Change Notifications (#613, #1118)
 *
 * Named multi-event emitter for wallet lifecycle & connection state transitions:
 * - "connect": wallet transitioned into a connected state (with before/after context)
 * - "disconnect": wallet transitioned into a disconnected state (with before/after context)
 * - "accountSwitch": active account changed while connected (with before/after context)
 * - "connected": legacy/client notification when a wallet connects
 * - "disconnected": legacy/client notification when a wallet disconnects
 * - "accountChanged": legacy/client notification when active account changes
 * - "networkChanged": connected wallet reported switching networks
 */

import type { WalletState, WalletType } from "./types";
import type { AccountData } from "./accountManager";

export interface WalletConnectionStateSnapshot {
  connected: boolean;
  publicKey: string | null;
  walletType: WalletType | string | null;
  network?: string | null;
}

export interface WalletConnectEvent {
  before: WalletConnectionStateSnapshot;
  after: WalletConnectionStateSnapshot;
  timestamp: number;
}

export interface WalletDisconnectEvent {
  before: WalletConnectionStateSnapshot;
  after: WalletConnectionStateSnapshot;
  timestamp: number;
  reason?: string;
}

export interface WalletAccountSwitchEvent {
  before: WalletConnectionStateSnapshot;
  after: WalletConnectionStateSnapshot;
  previousPublicKey: string | null;
  newPublicKey: string | null;
  timestamp: number;
}

export interface WalletConnectedEvent {
  walletType: WalletType;
  publicKey: string;
}

export interface WalletDisconnectedEvent {
  walletType: WalletType;
}

export interface WalletAccountChangedEvent {
  activeAccount: AccountData | null;
  previousAccount: AccountData | null;
}

export interface WalletNetworkChangedEvent {
  walletType: WalletType;
  previousNetwork: string;
  network: string;
}

/** Map of every named wallet event to its payload type. */
export interface WalletEventMap {
  connect: WalletConnectEvent;
  disconnect: WalletDisconnectEvent;
  accountSwitch: WalletAccountSwitchEvent;
  connected: WalletConnectedEvent;
  disconnected: WalletDisconnectedEvent;
  accountChanged: WalletAccountChangedEvent;
  networkChanged: WalletNetworkChangedEvent;
}

export type WalletEventName = keyof WalletEventMap;

export type WalletEventListener<E extends WalletEventName> = (
  payload: WalletEventMap[E],
) => void;

/** Function returned by {@link WalletEventEmitter.on} to remove that listener. */
export type WalletEventUnsubscribe = () => void;

/**
 * Named multi-event emitter for wallet lifecycle and connection transition notifications.
 *
 * @example
 * const emitter = createWalletEventEmitter();
 * const unsubscribe = emitter.on("accountSwitch", ({ before, after }) => {
 *   console.log("Switched from", before.publicKey, "to", after.publicKey);
 * });
 * unsubscribe();
 */
export class WalletEventEmitter {
  private listeners: { [K in WalletEventName]: Set<WalletEventListener<K>> } = {
    connect: new Set(),
    disconnect: new Set(),
    accountSwitch: new Set(),
    connected: new Set(),
    disconnected: new Set(),
    accountChanged: new Set(),
    networkChanged: new Set(),
  };

  /** Subscribe to a named wallet event. Returns an unsubscribe callback. */
  on<E extends WalletEventName>(
    event: E,
    listener: WalletEventListener<E>,
  ): WalletEventUnsubscribe {
    this.listeners[event].add(listener);
    return () => {
      this.listeners[event].delete(listener);
    };
  }

  /** Subscribe to a named wallet event for a single invocation only. */
  once<E extends WalletEventName>(
    event: E,
    listener: WalletEventListener<E>,
  ): WalletEventUnsubscribe {
    const wrapper: WalletEventListener<E> = (payload) => {
      this.off(event, wrapper);
      listener(payload);
    };
    return this.on(event, wrapper);
  }

  /** Remove a previously registered listener for a named wallet event. */
  off<E extends WalletEventName>(event: E, listener: WalletEventListener<E>): void {
    this.listeners[event].delete(listener);
  }

  /** Return the number of registered listeners for a given event, or across all events. */
  listenerCount(event?: WalletEventName): number {
    if (event) {
      return this.listeners[event].size;
    }
    let total = 0;
    for (const set of Object.values(this.listeners)) {
      total += set.size;
    }
    return total;
  }

  /** Remove every listener, optionally scoped to a single event. */
  removeAllListeners(event?: WalletEventName): void {
    if (event) {
      this.listeners[event].clear();
      return;
    }
    for (const set of Object.values(this.listeners)) set.clear();
  }

  /**
   * Emit a named wallet event to every current subscriber.
   *
   * A throwing listener is caught and ignored so one bad handler cannot
   * break emission to the rest, matching WalletAccountManager's
   * notifySwitch behavior.
   */
  emit<E extends WalletEventName>(event: E, payload: WalletEventMap[E]): void {
    // Snapshot listeners so once() removals during iteration remain deterministic
    for (const listener of [...this.listeners[event]]) {
      try {
        listener(payload);
      } catch {
        // Prevent listener errors from breaking execution
      }
    }
  }

  /** Emit a "connect" transition event with before/after connection context. */
  emitConnect(
    before: WalletConnectionStateSnapshot,
    after: WalletConnectionStateSnapshot,
  ): void {
    this.emit("connect", {
      before: { ...before },
      after: { ...after },
      timestamp: Date.now(),
    });
  }

  /** Emit a "disconnect" transition event with before/after connection context. */
  emitDisconnect(
    before: WalletConnectionStateSnapshot,
    after: WalletConnectionStateSnapshot,
    reason?: string,
  ): void {
    this.emit("disconnect", {
      before: { ...before },
      after: { ...after },
      timestamp: Date.now(),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** Emit an "accountSwitch" transition event with before/after connection context. */
  emitAccountSwitch(
    before: WalletConnectionStateSnapshot,
    after: WalletConnectionStateSnapshot,
  ): void {
    this.emit("accountSwitch", {
      before: { ...before },
      after: { ...after },
      previousPublicKey: before.publicKey,
      newPublicKey: after.publicKey,
      timestamp: Date.now(),
    });
  }

  /**
   * Inspect a state transition (before -> after) and emit the matching
   * connection lifecycle event ("connect", "disconnect", or "accountSwitch").
   * Returns the emitted event name or null if no transition occurred.
   */
  emitStateTransition(
    before: WalletConnectionStateSnapshot,
    after: WalletConnectionStateSnapshot,
    reason?: string,
  ): "connect" | "disconnect" | "accountSwitch" | null {
    if (!before.connected && after.connected) {
      this.emitConnect(before, after);
      return "connect";
    }
    if (before.connected && !after.connected) {
      this.emitDisconnect(before, after, reason);
      return "disconnect";
    }
    if (
      before.connected &&
      after.connected &&
      before.publicKey !== after.publicKey
    ) {
      this.emitAccountSwitch(before, after);
      return "accountSwitch";
    }
    return null;
  }
}

/** Create a standalone WalletEventEmitter instance. */
export function createWalletEventEmitter(): WalletEventEmitter {
  return new WalletEventEmitter();
}

/** Derive the WalletConnectedEvent payload from a successful connect's WalletState. */
export function toConnectedEvent(state: WalletState): WalletConnectedEvent | null {
  if (!state.connected || state.publicKey === null || state.walletType === null) {
    return null;
  }
  return { walletType: state.walletType, publicKey: state.publicKey };
}
