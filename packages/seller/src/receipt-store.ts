/** Pluggable delivery-receipt stores: bounded in-memory LRU and file-backed persistence. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface StoredDeliveryReceipt {
  pactId: string;
  receipt: string;
  storedAt: number;
  expiresAt?: number;
}

export interface DeliveryReceiptStore {
  get(pactId: string): Promise<StoredDeliveryReceipt | null> | StoredDeliveryReceipt | null;
  set(record: StoredDeliveryReceipt): Promise<void> | void;
  delete(pactId: string): Promise<void> | void;
}

export interface MemoryReceiptStoreOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

export class MemoryReceiptStore implements DeliveryReceiptStore {
  private readonly entries = new Map<string, StoredDeliveryReceipt>();
  private readonly maxEntries: number;
  private readonly ttlMs: number | undefined;
  private readonly now: () => number;

  constructor(options: MemoryReceiptStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? 1000;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error("maxEntries must be a positive integer");
    if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs < 0)) throw new Error("ttlMs must be non-negative");
    this.maxEntries = maxEntries;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
  }

  get(pactId: string): StoredDeliveryReceipt | null {
    const key = pactId.toLowerCase();
    const record = this.entries.get(key);
    if (!record) return null;
    if (record.expiresAt !== undefined && record.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    // Refresh recency for LRU.
    this.entries.delete(key);
    this.entries.set(key, record);
    return record;
  }

  set(record: StoredDeliveryReceipt): void {
    const key = record.pactId.toLowerCase();
    if (!key) throw new Error("pactId is required");
    if (typeof record.receipt !== "string" || record.receipt.length === 0) throw new Error("receipt is required");
    const expiresAt = record.expiresAt ?? (this.ttlMs !== undefined ? this.now() + this.ttlMs : undefined);
    this.entries.delete(key);
    this.entries.set(key, { ...record, pactId: key, expiresAt });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(pactId: string): void {
    this.entries.delete(pactId.toLowerCase());
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface FileReceiptStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

export class FileReceiptStore implements DeliveryReceiptStore {
  private readonly filePath: string;
  private readonly ttlMs: number | undefined;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredDeliveryReceipt>();

  constructor(filePath: string, options: FileReceiptStoreOptions = {}) {
    if (!filePath) throw new Error("filePath is required");
    if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs < 0)) throw new Error("ttlMs must be non-negative");
    this.filePath = filePath;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`receipt store file is not valid JSON: ${this.filePath}`);
    }
    if (!Array.isArray(parsed)) throw new Error("receipt store file must contain an array");
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Partial<StoredDeliveryReceipt>;
      if (typeof r.pactId !== "string" || typeof r.receipt !== "string" || typeof r.storedAt !== "number") continue;
      const key = r.pactId.toLowerCase();
      if (r.expiresAt !== undefined && r.expiresAt <= this.now()) continue;
      this.entries.set(key, { pactId: key, receipt: r.receipt, storedAt: r.storedAt, ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt } : {}) });
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.entries.values()], null, 2));
    renameSync(tmp, this.filePath);
  }

  get(pactId: string): StoredDeliveryReceipt | null {
    const key = pactId.toLowerCase();
    const record = this.entries.get(key);
    if (!record) return null;
    if (record.expiresAt !== undefined && record.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.persist();
      return null;
    }
    return record;
  }

  set(record: StoredDeliveryReceipt): void {
    const key = record.pactId.toLowerCase();
    if (!key) throw new Error("pactId is required");
    if (typeof record.receipt !== "string" || record.receipt.length === 0) throw new Error("receipt is required");
    const expiresAt = record.expiresAt ?? (this.ttlMs !== undefined ? this.now() + this.ttlMs : undefined);
    this.entries.set(key, { ...record, pactId: key, expiresAt });
    this.persist();
  }

  delete(pactId: string): void {
    if (this.entries.delete(pactId.toLowerCase())) this.persist();
  }
}
