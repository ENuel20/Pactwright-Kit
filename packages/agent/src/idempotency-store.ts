/**
 * Pluggable idempotency store for the agent (ROADMAP K-33, issue #275).
 *
 * Persists `idempotencyKey -> pactId` so an agent that crashes after funding a pact can resume
 * awaiting/settling the same pact instead of opening a duplicate one. The file-backed store
 * writes atomically (temp file + rename) and refuses a corrupted file instead of overwriting it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export class IdempotencyStoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "IdempotencyStoreError";
  }
}

export interface IdempotencySetOptions {
  /** Time-to-live in milliseconds. Overrides the store's default. */
  ttlMs?: number;
}

export interface IdempotencyStore {
  /** The pact id for `key`, or undefined when absent or expired. */
  get(key: string): Promise<string | undefined>;
  set(key: string, pactId: string, options?: IdempotencySetOptions): Promise<void>;
  /** Removes the entry. Returns whether it existed. */
  delete(key: string): Promise<boolean>;
  /** Removes expired entries. Returns how many were removed. */
  prune(): Promise<number>;
}

export interface IdempotencyStoreOptions {
  /** Default time-to-live for entries, in milliseconds. No expiry when omitted. */
  ttlMs?: number;
  /** Clock injection for tests. Default: `Date.now`. */
  now?: () => number;
}

interface IdempotencyEntry {
  pactId: string;
  expiresAt?: number;
}

interface StoreFile {
  version: 1;
  entries: Record<string, IdempotencyEntry>;
}

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0) {
    throw new IdempotencyStoreError("idempotency key must be a non-empty string");
  }
}

function assertPactId(pactId: unknown): asserts pactId is string {
  if (typeof pactId !== "string" || pactId.length === 0) {
    throw new IdempotencyStoreError("pactId must be a non-empty string");
  }
}

function assertTtl(ttlMs: unknown): asserts ttlMs is number {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new IdempotencyStoreError("ttlMs must be a positive finite number");
  }
}

function resolveExpiry(ttlMs: number | undefined, now: number): number | undefined {
  if (ttlMs === undefined) return undefined;
  assertTtl(ttlMs);
  return now + ttlMs;
}

function readNow(now: () => number): number {
  const value = now();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new IdempotencyStoreError("clock must return a finite number");
  }
  return value;
}

function isExpired(entry: IdempotencyEntry, now: number): boolean {
  return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

function validateStoreFile(parsed: unknown, filePath: string): Record<string, IdempotencyEntry> {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new IdempotencyStoreError(`idempotency store at ${filePath} is not an object`);
  }
  const data = parsed as Partial<StoreFile>;
  if (data.version !== 1) {
    throw new IdempotencyStoreError(`idempotency store at ${filePath} has an unsupported version`);
  }
  if (data.entries === null || typeof data.entries !== "object" || Array.isArray(data.entries)) {
    throw new IdempotencyStoreError(`idempotency store at ${filePath} has no entries object`);
  }
  const entries: Record<string, IdempotencyEntry> = {};
  for (const [key, value] of Object.entries(data.entries)) {
    if (key.length === 0) {
      throw new IdempotencyStoreError(`idempotency store at ${filePath} has an empty key`);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new IdempotencyStoreError(`idempotency store at ${filePath} has an invalid entry for ${JSON.stringify(key)}`);
    }
    const entry = value as Partial<IdempotencyEntry>;
    if (typeof entry.pactId !== "string" || entry.pactId.length === 0) {
      throw new IdempotencyStoreError(`idempotency store at ${filePath} has an invalid pactId for ${JSON.stringify(key)}`);
    }
    if (entry.expiresAt !== undefined && (typeof entry.expiresAt !== "number" || !Number.isFinite(entry.expiresAt))) {
      throw new IdempotencyStoreError(`idempotency store at ${filePath} has an invalid expiry for ${JSON.stringify(key)}`);
    }
    entries[key] = {
      pactId: entry.pactId,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    };
  }
  return entries;
}

/** In-memory idempotency store. Entries can expire through a default or per-write TTL. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly now: () => number;

  constructor(private readonly options: IdempotencyStoreOptions = {}) {
    if (options.ttlMs !== undefined) assertTtl(options.ttlMs);
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new IdempotencyStoreError("now must be a function");
    }
    this.now = options.now ?? Date.now;
  }

  async get(key: string): Promise<string | undefined> {
    assertKey(key);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (isExpired(entry, readNow(this.now))) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.pactId;
  }

  async set(key: string, pactId: string, options?: IdempotencySetOptions): Promise<void> {
    assertKey(key);
    assertPactId(pactId);
    const expiresAt = resolveExpiry(options?.ttlMs ?? this.options.ttlMs, readNow(this.now));
    this.entries.set(key, { pactId, ...(expiresAt !== undefined ? { expiresAt } : {}) });
  }

  async delete(key: string): Promise<boolean> {
    assertKey(key);
    return this.entries.delete(key);
  }

  async prune(): Promise<number> {
    const now = readNow(this.now);
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (isExpired(entry, now)) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }
}

/**
 * File-backed idempotency store. It reloads from disk when first used, so a restarted process
 * finds its mappings. Writes use a temp file in the same directory and an atomic rename, and a
 * corrupted file throws `IdempotencyStoreError` without being overwritten.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  private entries: Record<string, IdempotencyEntry> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly filePath: string;
  private readonly now: () => number;

  constructor(filePath: string, private readonly options: IdempotencyStoreOptions = {}) {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new IdempotencyStoreError("filePath must be a non-empty path");
    }
    if (options.ttlMs !== undefined) assertTtl(options.ttlMs);
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new IdempotencyStoreError("now must be a function");
    }
    this.filePath = filePath;
    this.now = options.now ?? Date.now;
  }

  private async load(): Promise<Record<string, IdempotencyEntry>> {
    if (this.entries) return this.entries;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.entries = {};
        return this.entries;
      }
      throw new IdempotencyStoreError(
        `could not read idempotency store at ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new IdempotencyStoreError(`idempotency store at ${this.filePath} is not valid JSON`, { cause: err });
    }
    this.entries = validateStoreFile(parsed, this.filePath);
    return this.entries;
  }

  private async persist(entries: Record<string, IdempotencyEntry>): Promise<void> {
    const data: StoreFile = { version: 1, entries };
    const json = `${JSON.stringify(data, null, 2)}\n`;
    const dir = dirname(this.filePath);
    const temp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(temp, json, { encoding: "utf8", mode: 0o600 });
      await rename(temp, this.filePath);
    } catch (err) {
      await rm(temp, { force: true }).catch(() => {});
      throw new IdempotencyStoreError(
        `could not write idempotency store at ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }

  /** Serializes every operation that may read or write the file. */
  private mutate<T>(operation: (entries: Record<string, IdempotencyEntry>) => Promise<T> | T): Promise<T> {
    const run = this.writeChain.then(async () => operation(await this.load()));
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async get(key: string): Promise<string | undefined> {
    assertKey(key);
    return this.mutate(async (entries) => {
      const entry = entries[key];
      if (!entry) return undefined;
      if (isExpired(entry, readNow(this.now))) {
        delete entries[key];
        await this.persist(entries);
        return undefined;
      }
      return entry.pactId;
    });
  }

  async set(key: string, pactId: string, options?: IdempotencySetOptions): Promise<void> {
    assertKey(key);
    assertPactId(pactId);
    const ttlMs = options?.ttlMs ?? this.options.ttlMs;
    if (ttlMs !== undefined) assertTtl(ttlMs);
    await this.mutate(async (entries) => {
      const expiresAt = resolveExpiry(ttlMs, readNow(this.now));
      entries[key] = { pactId, ...(expiresAt !== undefined ? { expiresAt } : {}) };
      await this.persist(entries);
    });
  }

  async delete(key: string): Promise<boolean> {
    assertKey(key);
    return this.mutate(async (entries) => {
      if (!(key in entries)) return false;
      delete entries[key];
      await this.persist(entries);
      return true;
    });
  }

  async prune(): Promise<number> {
    return this.mutate(async (entries) => {
      const now = readNow(this.now);
      let removed = 0;
      for (const [key, entry] of Object.entries(entries)) {
        if (isExpired(entry, now)) {
          delete entries[key];
          removed++;
        }
      }
      if (removed > 0) await this.persist(entries);
      return removed;
    });
  }
}
