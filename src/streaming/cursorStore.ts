export interface CursorStore {
  save(key: string, cursor: string): Promise<void>;
  load(key: string): Promise<string | undefined>;
  clear(key?: string): Promise<void>;
}

/** In-memory implementation for SSR, tests, and applications without storage. */
export class MemoryCursorStore implements CursorStore {
  private readonly cursors = new Map<string, string>();
  async save(key: string, cursor: string): Promise<void> { this.cursors.set(key, cursor); }
  async load(key: string): Promise<string | undefined> { return this.cursors.get(key); }
  async clear(key?: string): Promise<void> { key === undefined ? this.cursors.clear() : this.cursors.delete(key); }
}

/**
 * localStorage-backed cursor store.
 *
 * It fails fast when storage is unavailable: constructing it without a usable
 * Storage implementation throws a descriptive Error instead of silently holding
 * an `undefined` reference that makes every later call reject with a TypeError.
 */
export class LocalStorageCursorStore implements CursorStore {
  private readonly storage: Storage;

  constructor(storage: Storage | null | undefined = globalThis.localStorage, private readonly prefix = "sorokit:cursor:") {
    if (storage === null || storage === undefined) {
      throw new Error("LocalStorageCursorStore requires a Storage implementation: localStorage is unavailable in this environment. Pass a Storage instance explicitly, or use createCursorStore() / MemoryCursorStore instead.");
    }
    for (const method of ["getItem", "setItem", "removeItem", "key"] as const) {
      const candidate: unknown = storage[method];
      if (typeof candidate !== "function") {
        throw new Error(`LocalStorageCursorStore requires a Storage implementation exposing ${method}(); received ${typeof candidate}.`);
      }
    }
    const length: unknown = storage.length;
    if (typeof length !== "number" || !Number.isFinite(length) || length < 0) {
      throw new Error(`LocalStorageCursorStore requires a Storage implementation whose length is a finite, non-negative number; received ${typeof length} ${String(length)}.`);
    }
    this.storage = storage;
  }
  async save(key: string, cursor: string): Promise<void> { this.storage.setItem(this.prefix + key, cursor); }
  async load(key: string): Promise<string | undefined> { return this.storage.getItem(this.prefix + key) ?? undefined; }
  async clear(key?: string): Promise<void> {
    if (key !== undefined) { this.storage.removeItem(this.prefix + key); return; }
    const keys: string[] = [];
    for (let i = 0; i < this.storage.length; i++) { const item = this.storage.key(i); if (item?.startsWith(this.prefix)) keys.push(item); }
    keys.forEach((item) => this.storage.removeItem(item));
  }
}

/** Creates localStorage persistence in browsers and memory persistence elsewhere. */
export function createCursorStore(storage?: Storage): CursorStore {
  if (storage) return new LocalStorageCursorStore(storage);
  try {
    if (typeof globalThis.localStorage !== "undefined") return new LocalStorageCursorStore(globalThis.localStorage);
  } catch {
    // Reading localStorage can itself throw (a privacy-mode getter raising
    // SecurityError, for example). Fall through to the in-memory store.
  }
  return new MemoryCursorStore();
}

export interface EventDeduplicationStore {
  has(id: string): Promise<boolean>;
  add(id: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * Persistence contract for event IDs. `load` returns entries from oldest to
 * newest; custom adapters should retain that order when enforcing size limits.
 */
export interface EventDeduplicationStorageAdapter {
  /** Return stored IDs oldest-first so the store can enforce its maximum size. */
  load(): Promise<Array<{ id: string; timestamp: number }>>;
  /** Persist or replace an ID and its insertion timestamp. */
  save(id: string, timestamp: number): Promise<void>;
  /** Remove one expired or over-limit ID. */
  delete(id: string): Promise<void>;
  /** Remove all IDs owned by this adapter. */
  clear(): Promise<void>;
}

/** In-memory adapter used by default and suitable for tests or ephemeral use. */
export class MemoryEventDeduplicationStorageAdapter implements EventDeduplicationStorageAdapter {
  private readonly entries = new Map<string, number>();

  async load(): Promise<Array<{ id: string; timestamp: number }>> {
    return Array.from(this.entries, ([id, timestamp]) => ({ id, timestamp })).sort((a, b) => a.timestamp - b.timestamp);
  }
  async save(id: string, timestamp: number): Promise<void> {
    this.entries.delete(id);
    this.entries.set(id, timestamp);
  }
  async delete(id: string): Promise<void> { this.entries.delete(id); }
  async clear(): Promise<void> { this.entries.clear(); }
}

/** Browser localStorage adapter; custom adapters can implement the same four methods. */
export class LocalStorageEventDeduplicationStorageAdapter implements EventDeduplicationStorageAdapter {
  private readonly storage: Storage;
  private readonly prefix: string;

  constructor(storage: Storage | undefined = globalThis.localStorage, prefix = "sorokit:event-dedup:") {
    if (storage === undefined) throw new Error("LocalStorageEventDeduplicationStorageAdapter requires localStorage or an explicit Storage implementation.");
    this.storage = storage;
    this.prefix = prefix;
  }

  async load(): Promise<Array<{ id: string; timestamp: number }>> {
    const entries: Array<{ id: string; timestamp: number }> = [];
    const invalidKeys: string[] = [];
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index);
      if (!key?.startsWith(this.prefix)) continue;
      const id = key.slice(this.prefix.length);
      const value = this.storage.getItem(key);
      const timestamp = value === null ? Number.NaN : Number(value);
      if (!Number.isFinite(timestamp)) {
        invalidKeys.push(key);
      } else {
        entries.push({ id, timestamp });
      }
    }
    for (const key of invalidKeys) this.storage.removeItem(key);
    return entries.sort((a, b) => a.timestamp - b.timestamp);
  }
  async save(id: string, timestamp: number): Promise<void> { this.storage.setItem(this.prefix + id, String(timestamp)); }
  async delete(id: string): Promise<void> { this.storage.removeItem(this.prefix + id); }
  async clear(): Promise<void> {
    const keys: string[] = [];
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index);
      if (key?.startsWith(this.prefix)) keys.push(key);
    }
    for (const key of keys) this.storage.removeItem(key);
  }
}

/**
 * Bounded event IDs prevent duplicate delivery after reconnects. Pass a
 * persistent EventDeduplicationStorageAdapter as the fourth argument to retain
 * IDs across process restarts; the default adapter remains in-memory.
 */
export class PersistentEventDeduplicationStore implements EventDeduplicationStore {
  constructor(
    private readonly maxSize = 10_000,
    private readonly ttlMs = 60 * 60 * 1000,
    private readonly now = Date.now,
    private readonly storage: EventDeduplicationStorageAdapter = new MemoryEventDeduplicationStorageAdapter(),
  ) {}

  async has(id: string): Promise<boolean> {
    const entries = await this.loadAndEvict();
    return entries.has(id);
  }

  async add(id: string): Promise<void> {
    const entries = await this.loadAndEvict();
    const timestamp = this.now();
    entries.set(id, timestamp);
    await this.storage.save(id, timestamp);
    await this.evict(entries);
  }

  async clear(): Promise<void> { await this.storage.clear(); }

  private async loadAndEvict(): Promise<Map<string, number>> {
    const entries = new Map<string, number>();
    for (const { id, timestamp } of await this.storage.load()) entries.set(id, timestamp);
    await this.evict(entries);
    return entries;
  }

  private async evict(entries: Map<string, number>): Promise<void> {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, timestamp] of entries) {
      if (timestamp < cutoff) {
        entries.delete(id);
        await this.storage.delete(id);
      }
    }
    while (entries.size > this.maxSize) {
      const oldest = entries.keys().next().value as string;
      entries.delete(oldest);
      await this.storage.delete(oldest);
    }
  }
}

export default CursorStore;
