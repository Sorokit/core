/**
 * Account alias and contact management (#1121).
 *
 * Provides local persistence (browser localStorage or Node in-memory/pluggable storage),
 * duplicate-free alias validation, contact metadata storage, search by name/alias,
 * and JSON import/export.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { ok, err, SorokitErrorCode } from "../shared/response";
import type { SorokitResult } from "../shared/response";

export type ContactType =
  | "personal"
  | "business"
  | "exchange"
  | "contract"
  | "multisig"
  | "other";

export interface AccountContact {
  id: string;
  publicKey: string;
  alias: string;
  name: string;
  type: ContactType;
  notes?: string;
  tags?: string[];
  metadata?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export interface CreateContactInput {
  publicKey: string;
  alias: string;
  name: string;
  type?: ContactType;
  notes?: string;
  tags?: string[];
  metadata?: Record<string, string>;
}

export interface UpdateContactInput {
  alias?: string;
  name?: string;
  type?: ContactType;
  notes?: string;
  tags?: string[];
  metadata?: Record<string, string>;
}

export interface ContactSearchOptions {
  query?: string;
  type?: ContactType;
  tag?: string;
  limit?: number;
}

export interface ContactExportPayload {
  version: 1;
  exportedAt: number;
  contacts: AccountContact[];
}

export interface ContactImportOptions {
  /** "merge" preserves existing contacts (default); "replace" clears existing contacts first. */
  mode?: "merge" | "replace";
  /** When merging, overwrite existing entries that share the same publicKey. Defaults to false. */
  overwriteExisting?: boolean;
}

export interface ContactImportResult {
  imported: number;
  updated: number;
  skipped: number;
  errors: string[];
}

/** Pluggable persistence backend for contacts (browser localStorage, Node file, or in-memory). */
export interface ContactStorageAdapter {
  load(): string | null;
  save(serialized: string): void;
  clear(): void;
}

export interface ContactManagerOptions {
  storage?: ContactStorageAdapter;
  storageKey?: string;
  /** Skip Stellar StrKey validation (useful for custom/test addresses). Defaults to false. */
  skipAddressValidation?: boolean;
}

export const DEFAULT_CONTACTS_STORAGE_KEY = "sorokit:contacts:v1";

const ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\-\s]{0,63}$/;
const VALID_CONTACT_TYPES = new Set<ContactType>([
  "personal",
  "business",
  "exchange",
  "contract",
  "multisig",
  "other",
]);

/** Normalize an alias for case-insensitive uniqueness checks and lookups. */
export function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

/** Validate an account alias (non-empty, max 64 chars, safe characters). */
export function validateAlias(alias: string): SorokitResult<string> {
  if (typeof alias !== "string") {
    return err(SorokitErrorCode.VALIDATION, "Alias must be a string.");
  }
  const trimmed = alias.trim();
  if (trimmed.length === 0) {
    return err(SorokitErrorCode.VALIDATION, "Alias must not be empty.");
  }
  if (trimmed.length > 64) {
    return err(SorokitErrorCode.VALIDATION, "Alias must be 64 characters or fewer.");
  }
  if (!ALIAS_PATTERN.test(trimmed)) {
    return err(
      SorokitErrorCode.VALIDATION,
      "Alias must start with an alphanumeric character and contain only letters, numbers, spaces, dots, underscores, or hyphens.",
    );
  }
  return ok(trimmed);
}

/** Validate a Stellar public key (G...), muxed account (M...), or contract address (C...). */
export function isValidContactAddress(address: string): boolean {
  if (typeof address !== "string") return false;
  const trimmed = address.trim();
  return (
    StrKey.isValidEd25519PublicKey(trimmed) ||
    StrKey.isValidMed25519PublicKey(trimmed) ||
    StrKey.isValidContract(trimmed)
  );
}

/** In-memory storage adapter suitable for Node.js and unit tests. */
export class InMemoryContactStorage implements ContactStorageAdapter {
  private value: string | null = null;

  load(): string | null {
    return this.value;
  }

  save(serialized: string): void {
    this.value = serialized;
  }

  clear(): void {
    this.value = null;
  }
}

/**
 * Create a browser `localStorage`-backed {@link ContactStorageAdapter}.
 * Returns `null` when `localStorage` is unavailable (e.g. Node.js).
 */
export function createLocalStorageContactStorage(
  storageKey = DEFAULT_CONTACTS_STORAGE_KEY,
): ContactStorageAdapter | null {
  if (
    typeof globalThis.localStorage === "undefined" ||
    globalThis.localStorage === null
  ) {
    return null;
  }

  return {
    load(): string | null {
      try {
        return globalThis.localStorage.getItem(storageKey);
      } catch {
        return null;
      }
    },
    save(serialized: string): void {
      try {
        globalThis.localStorage.setItem(storageKey, serialized);
      } catch {
        // Ignore quota / security errors
      }
    },
    clear(): void {
      try {
        globalThis.localStorage.removeItem(storageKey);
      } catch {
        // Ignore storage errors
      }
    },
  };
}

/**
 * Return a `localStorage` adapter in browser environments or an in-memory adapter in Node.
 */
export function createDefaultContactStorage(
  storageKey = DEFAULT_CONTACTS_STORAGE_KEY,
): ContactStorageAdapter {
  return createLocalStorageContactStorage(storageKey) ?? new InMemoryContactStorage();
}

function generateContactId(): string {
  return `contact_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function cloneContact(contact: AccountContact): AccountContact {
  const copy: AccountContact = {
    id: contact.id,
    publicKey: contact.publicKey,
    alias: contact.alias,
    name: contact.name,
    type: contact.type,
    createdAt: contact.createdAt,
    updatedAt: contact.updatedAt,
  };
  if (contact.notes !== undefined) copy.notes = contact.notes;
  if (contact.tags !== undefined) copy.tags = [...contact.tags];
  if (contact.metadata !== undefined) copy.metadata = { ...contact.metadata };
  return copy;
}

/**
 * Manages Stellar account aliases and contacts with local persistence,
 * duplicate alias prevention, metadata search, and JSON import/export.
 */
export class ContactManager {
  private readonly storage: ContactStorageAdapter;
  private readonly skipAddressValidation: boolean;
  private readonly contacts = new Map<string, AccountContact>();
  private readonly aliasIndex = new Map<string, string>(); // normalizedAlias -> contact.id
  private readonly keyIndex = new Map<string, string>(); // publicKey -> contact.id

  constructor(options?: ContactManagerOptions) {
    this.storage =
      options?.storage ??
      createDefaultContactStorage(options?.storageKey ?? DEFAULT_CONTACTS_STORAGE_KEY);
    this.skipAddressValidation = options?.skipAddressValidation ?? false;
    this.hydrate();
  }

  private hydrate(): void {
    const raw = this.storage.load();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<ContactExportPayload>;
      if (!Array.isArray(parsed.contacts)) return;
      for (const item of parsed.contacts) {
        if (
          item &&
          typeof item.id === "string" &&
          typeof item.publicKey === "string" &&
          typeof item.alias === "string" &&
          typeof item.name === "string"
        ) {
          const normalized = normalizeAlias(item.alias);
          if (this.aliasIndex.has(normalized) || this.keyIndex.has(item.publicKey)) {
            continue;
          }
          const contact: AccountContact = {
            id: item.id,
            publicKey: item.publicKey,
            alias: item.alias,
            name: item.name,
            type: VALID_CONTACT_TYPES.has(item.type as ContactType)
              ? (item.type as ContactType)
              : "other",
            createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
            updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
          };
          if (typeof item.notes === "string") contact.notes = item.notes;
          if (Array.isArray(item.tags)) {
            contact.tags = item.tags.filter((t): t is string => typeof t === "string");
          }
          if (item.metadata && typeof item.metadata === "object") {
            contact.metadata = { ...item.metadata };
          }
          this.contacts.set(contact.id, contact);
          this.aliasIndex.set(normalized, contact.id);
          this.keyIndex.set(contact.publicKey, contact.id);
        }
      }
    } catch {
      // Ignore corrupt persisted data
    }
  }

  private persist(): void {
    const payload: ContactExportPayload = {
      version: 1,
      exportedAt: Date.now(),
      contacts: Array.from(this.contacts.values()).map(cloneContact),
    };
    this.storage.save(JSON.stringify(payload));
  }

  private findId(idOrKeyOrAlias: string): string | undefined {
    if (this.contacts.has(idOrKeyOrAlias)) return idOrKeyOrAlias;
    const byKey = this.keyIndex.get(idOrKeyOrAlias.trim());
    if (byKey !== undefined) return byKey;
    return this.aliasIndex.get(normalizeAlias(idOrKeyOrAlias));
  }

  /** Add a new contact with a unique alias and public key. */
  addContact(input: CreateContactInput): SorokitResult<AccountContact> {
    const publicKey = typeof input.publicKey === "string" ? input.publicKey.trim() : "";
    if (!publicKey) {
      return err(SorokitErrorCode.INVALID_ADDRESS, "publicKey must not be empty.");
    }
    if (!this.skipAddressValidation && !isValidContactAddress(publicKey)) {
      return err(
        SorokitErrorCode.INVALID_ADDRESS,
        `Invalid Stellar address: "${publicKey}".`,
      );
    }

    const aliasResult = validateAlias(input.alias);
    if (aliasResult.status === "error") return aliasResult;
    const alias = aliasResult.data;
    const normalized = normalizeAlias(alias);

    if (this.aliasIndex.has(normalized)) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Alias "${alias}" is already assigned to another contact.`,
      );
    }
    if (this.keyIndex.has(publicKey)) {
      return err(
        SorokitErrorCode.VALIDATION,
        `Contact with public key "${publicKey}" already exists.`,
      );
    }

    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) {
      return err(SorokitErrorCode.VALIDATION, "Contact name must not be empty.");
    }

    const type: ContactType = input.type ?? "personal";
    if (!VALID_CONTACT_TYPES.has(type)) {
      return err(SorokitErrorCode.VALIDATION, `Unsupported contact type: "${type}".`);
    }

    const now = Date.now();
    const contact: AccountContact = {
      id: generateContactId(),
      publicKey,
      alias,
      name,
      type,
      createdAt: now,
      updatedAt: now,
    };
    if (input.notes !== undefined) contact.notes = input.notes;
    if (input.tags !== undefined) contact.tags = [...input.tags];
    if (input.metadata !== undefined) contact.metadata = { ...input.metadata };

    this.contacts.set(contact.id, contact);
    this.aliasIndex.set(normalized, contact.id);
    this.keyIndex.set(publicKey, contact.id);
    this.persist();

    return ok(cloneContact(contact));
  }

  /** Update an existing contact by ID, public key, or current alias. */
  updateContact(
    idOrKeyOrAlias: string,
    updates: UpdateContactInput,
  ): SorokitResult<AccountContact> {
    const id = this.findId(idOrKeyOrAlias);
    if (id === undefined) {
      return err(
        SorokitErrorCode.ACCOUNT_NOT_FOUND,
        `Contact "${idOrKeyOrAlias}" not found.`,
      );
    }

    const existing = this.contacts.get(id);
    if (!existing) {
      return err(
        SorokitErrorCode.ACCOUNT_NOT_FOUND,
        `Contact "${idOrKeyOrAlias}" not found.`,
      );
    }

    let nextAlias = existing.alias;
    const oldNormalized = normalizeAlias(existing.alias);
    let nextNormalized = oldNormalized;

    if (updates.alias !== undefined) {
      const aliasResult = validateAlias(updates.alias);
      if (aliasResult.status === "error") return aliasResult;
      nextAlias = aliasResult.data;
      nextNormalized = normalizeAlias(nextAlias);

      const ownerId = this.aliasIndex.get(nextNormalized);
      if (ownerId !== undefined && ownerId !== existing.id) {
        return err(
          SorokitErrorCode.VALIDATION,
          `Alias "${nextAlias}" is already assigned to another contact.`,
        );
      }
    }

    let nextName = existing.name;
    if (updates.name !== undefined) {
      const trimmedName = updates.name.trim();
      if (!trimmedName) {
        return err(SorokitErrorCode.VALIDATION, "Contact name must not be empty.");
      }
      nextName = trimmedName;
    }

    const nextType = updates.type ?? existing.type;
    if (!VALID_CONTACT_TYPES.has(nextType)) {
      return err(SorokitErrorCode.VALIDATION, `Unsupported contact type: "${nextType}".`);
    }

    const updated: AccountContact = {
      id: existing.id,
      publicKey: existing.publicKey,
      alias: nextAlias,
      name: nextName,
      type: nextType,
      createdAt: existing.createdAt,
      updatedAt: Date.now(),
    };

    const notes = updates.notes !== undefined ? updates.notes : existing.notes;
    if (notes !== undefined) updated.notes = notes;
    const tags = updates.tags !== undefined ? [...updates.tags] : existing.tags;
    if (tags !== undefined) updated.tags = [...tags];
    const metadata =
      updates.metadata !== undefined ? { ...updates.metadata } : existing.metadata;
    if (metadata !== undefined) updated.metadata = { ...metadata };

    if (oldNormalized !== nextNormalized) {
      this.aliasIndex.delete(oldNormalized);
      this.aliasIndex.set(nextNormalized, updated.id);
    }

    this.contacts.set(updated.id, updated);
    this.persist();

    return ok(cloneContact(updated));
  }

  /** Save or update an alias for an account public key. */
  setAlias(
    publicKey: string,
    alias: string,
    name?: string,
  ): SorokitResult<AccountContact> {
    const existingId = this.keyIndex.get(publicKey.trim());
    if (existingId !== undefined) {
      const update: UpdateContactInput = { alias };
      if (name !== undefined) update.name = name;
      return this.updateContact(existingId, update);
    }
    return this.addContact({
      publicKey,
      alias,
      name: name ?? alias,
      type: "personal",
    });
  }

  /** Retrieve the alias for a given public key, or `null` if none is saved. */
  getAlias(publicKey: string): string | null {
    const contact = this.getByPublicKey(publicKey);
    return contact ? contact.alias : null;
  }

  /** Resolve a saved alias (case-insensitive) to its Stellar public key. */
  resolveAlias(alias: string): string | null {
    const contact = this.getByAlias(alias);
    return contact ? contact.publicKey : null;
  }

  /** Retrieve a contact by ID. */
  getContact(id: string): AccountContact | null {
    const found = this.contacts.get(id);
    return found ? cloneContact(found) : null;
  }

  /** Retrieve a contact by alias (case-insensitive). */
  getByAlias(alias: string): AccountContact | null {
    const id = this.aliasIndex.get(normalizeAlias(alias));
    if (id === undefined) return null;
    return this.getContact(id);
  }

  /** Retrieve a contact by Stellar public key. */
  getByPublicKey(publicKey: string): AccountContact | null {
    const id = this.keyIndex.get(publicKey.trim());
    if (id === undefined) return null;
    return this.getContact(id);
  }

  /** Remove a contact by ID, public key, or alias. */
  removeContact(idOrKeyOrAlias: string): SorokitResult<boolean> {
    const id = this.findId(idOrKeyOrAlias);
    if (id === undefined) {
      return ok(false);
    }
    const existing = this.contacts.get(id);
    if (!existing) return ok(false);

    this.contacts.delete(existing.id);
    this.aliasIndex.delete(normalizeAlias(existing.alias));
    this.keyIndex.delete(existing.publicKey);
    this.persist();
    return ok(true);
  }

  /** List all contacts, optionally filtered by type or tag. */
  listContacts(filter?: { type?: ContactType; tag?: string }): AccountContact[] {
    let items = Array.from(this.contacts.values());
    if (filter?.type !== undefined) {
      items = items.filter((c) => c.type === filter.type);
    }
    if (filter?.tag !== undefined) {
      const targetTag = filter.tag.trim().toLowerCase();
      items = items.filter(
        (c) => c.tags?.some((t) => t.toLowerCase() === targetTag) ?? false,
      );
    }
    return items.map(cloneContact);
  }

  /**
   * Search contacts by name, alias, public key, notes, or tags (case-insensitive).
   */
  searchContacts(queryOrOptions: string | ContactSearchOptions): AccountContact[] {
    const opts: ContactSearchOptions =
      typeof queryOrOptions === "string" ? { query: queryOrOptions } : queryOrOptions;

    const term = opts.query?.trim().toLowerCase() ?? "";
    const targetTag = opts.tag?.trim().toLowerCase();

    let matches = Array.from(this.contacts.values()).filter((contact) => {
      if (opts.type !== undefined && contact.type !== opts.type) return false;
      if (
        targetTag !== undefined &&
        !(contact.tags?.some((t) => t.toLowerCase() === targetTag) ?? false)
      ) {
        return false;
      }
      if (!term) return true;

      if (contact.name.toLowerCase().includes(term)) return true;
      if (contact.alias.toLowerCase().includes(term)) return true;
      if (contact.publicKey.toLowerCase().includes(term)) return true;
      if (contact.notes !== undefined && contact.notes.toLowerCase().includes(term)) {
        return true;
      }
      if (contact.tags?.some((t) => t.toLowerCase().includes(term))) return true;
      return false;
    });

    if (opts.limit !== undefined && opts.limit >= 0) {
      matches = matches.slice(0, opts.limit);
    }

    return matches.map(cloneContact);
  }

  /** Serialize all contacts to a versioned JSON string for backup or transfer. */
  exportContacts(): string {
    const payload: ContactExportPayload = {
      version: 1,
      exportedAt: Date.now(),
      contacts: Array.from(this.contacts.values()).map(cloneContact),
    };
    return JSON.stringify(payload, null, 2);
  }

  /** Import contacts from a JSON payload exported by {@link exportContacts}. */
  importContacts(
    json: string,
    options?: ContactImportOptions,
  ): SorokitResult<ContactImportResult> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (cause) {
      return err(
        SorokitErrorCode.VALIDATION,
        "Invalid JSON payload provided to importContacts.",
        cause,
      );
    }

    const rawContacts = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as ContactExportPayload).contacts)
        ? (parsed as ContactExportPayload).contacts
        : null;

    if (!rawContacts) {
      return err(
        SorokitErrorCode.VALIDATION,
        "Import payload must contain a contacts array.",
      );
    }

    const mode = options?.mode ?? "merge";
    const overwriteExisting = options?.overwriteExisting ?? false;

    if (mode === "replace") {
      this.contacts.clear();
      this.aliasIndex.clear();
      this.keyIndex.clear();
    }

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const raw of rawContacts) {
      if (!raw || typeof raw !== "object") {
        skipped += 1;
        errors.push("Skipped non-object contact entry.");
        continue;
      }
      const entry = raw as Partial<CreateContactInput>;
      const publicKey = typeof entry.publicKey === "string" ? entry.publicKey.trim() : "";
      const existingByKey = publicKey ? this.keyIndex.get(publicKey) : undefined;

      if (existingByKey !== undefined) {
        if (!overwriteExisting) {
          skipped += 1;
          continue;
        }
        const updatePayload: UpdateContactInput = {};
        if (entry.alias !== undefined) updatePayload.alias = entry.alias;
        if (entry.name !== undefined) updatePayload.name = entry.name;
        if (entry.type !== undefined) updatePayload.type = entry.type;
        if (entry.notes !== undefined) updatePayload.notes = entry.notes;
        if (entry.tags !== undefined) updatePayload.tags = entry.tags;
        if (entry.metadata !== undefined) updatePayload.metadata = entry.metadata;

        const updateRes = this.updateContact(existingByKey, updatePayload);
        if (updateRes.status === "ok") {
          updated += 1;
        } else {
          skipped += 1;
          errors.push(updateRes.error.message);
        }
        continue;
      }

      const addPayload: CreateContactInput = {
        publicKey,
        alias: typeof entry.alias === "string" ? entry.alias : "",
        name: typeof entry.name === "string" ? entry.name : "",
      };
      if (entry.type !== undefined) addPayload.type = entry.type;
      if (entry.notes !== undefined) addPayload.notes = entry.notes;
      if (entry.tags !== undefined) addPayload.tags = entry.tags;
      if (entry.metadata !== undefined) addPayload.metadata = entry.metadata;

      const addRes = this.addContact(addPayload);
      if (addRes.status === "ok") {
        imported += 1;
      } else {
        skipped += 1;
        errors.push(addRes.error.message);
      }
    }

    this.persist();
    return ok({ imported, updated, skipped, errors });
  }

  /** Remove all contacts and clear persisted storage. */
  clear(): void {
    this.contacts.clear();
    this.aliasIndex.clear();
    this.keyIndex.clear();
    this.storage.clear();
  }

  /** Total number of stored contacts. */
  size(): number {
    return this.contacts.size;
  }
}

/** Factory helper to create a {@link ContactManager}. */
export function createContactManager(options?: ContactManagerOptions): ContactManager {
  return new ContactManager(options);
}
