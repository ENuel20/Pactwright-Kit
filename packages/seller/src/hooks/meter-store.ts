/**
 * Monotonicity guard, cap-limit enforcement, and pluggable persistence stores
 * for cumulative metered `UsageVoucher`s used by `close_meter` (ROADMAP P7-03).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import type { StoredMeterVoucher } from "./meter.ts";

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const U32_MAX = 4_294_967_295;

export type MeterVoucherErrorCode =
  | "INVALID_VOUCHER"
  | "NON_MONOTONIC_UNITS"
  | "CAP_EXCEEDED"
  | "CORRUPT_STORE";

export class MeterVoucherStoreError extends Error {
  constructor(
    public readonly code: MeterVoucherErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MeterVoucherStoreError";
  }
}

export interface MeterCapTerms {
  /** Decimal USDC price per usage unit (e.g. `"0.05"`). */
  unitPrice: string;
  /** Decimal USDC pact cap (e.g. `"1.00"`). */
  cap: string;
}

export interface MeterVoucherStore {
  get(pactId: string): Promise<StoredMeterVoucher | null> | StoredMeterVoucher | null;
  /**
   * Atomically validates monotonicity (`newUnits > highestUnits`) and cap limit
   * (`newUnits * unitPrice <= cap`) before persisting the voucher.
   * Throws {@link MeterVoucherStoreError} without overwriting any existing higher voucher.
   */
  save(
    voucher: StoredMeterVoucher,
    terms?: MeterCapTerms,
  ): Promise<StoredMeterVoucher> | StoredMeterVoucher;
  delete(pactId: string): Promise<boolean> | boolean;
  list(): Promise<StoredMeterVoucher[]> | StoredMeterVoucher[];
}

function normalizePactId(pactId: string): string {
  if (typeof pactId !== "string" || !HEX64_RE.test(pactId)) {
    throw new MeterVoucherStoreError(
      "INVALID_VOUCHER",
      `invalid pactId ${JSON.stringify(pactId)}: expected 64-char hex string`,
    );
  }
  return pactId.toLowerCase();
}

function validateVoucherShape(voucher: StoredMeterVoucher): StoredMeterVoucher {
  const pactId = normalizePactId(voucher.pactId);
  if (!Number.isInteger(voucher.units) || voucher.units <= 0 || voucher.units > U32_MAX) {
    throw new MeterVoucherStoreError(
      "INVALID_VOUCHER",
      `invalid voucher units ${String(voucher.units)}: expected positive u32 integer`,
    );
  }
  if (typeof voucher.signature !== "string" || voucher.signature.trim().length === 0) {
    throw new MeterVoucherStoreError("INVALID_VOUCHER", "voucher signature is required");
  }
  if (typeof voucher.buyerPublicKey !== "string" || voucher.buyerPublicKey.trim().length === 0) {
    throw new MeterVoucherStoreError("INVALID_VOUCHER", "voucher buyerPublicKey is required");
  }
  if (typeof voucher.receivedAt !== "number" || !Number.isFinite(voucher.receivedAt)) {
    throw new MeterVoucherStoreError("INVALID_VOUCHER", "voucher receivedAt must be a finite number");
  }
  return {
    pactId,
    units: voucher.units,
    signature: voucher.signature,
    buyerPublicKey: voucher.buyerPublicKey,
    receivedAt: voucher.receivedAt,
  };
}

/**
 * Validates a candidate voucher against the current highest voucher (if any)
 * and optional meter cap terms (`newUnits * unitPrice <= cap` in exact stroops).
 */
export function assertValidMeterVoucher(
  voucher: StoredMeterVoucher,
  existing: StoredMeterVoucher | null | undefined,
  terms?: MeterCapTerms,
): StoredMeterVoucher {
  const normalized = validateVoucherShape(voucher);

  if (existing && normalized.units <= existing.units) {
    throw new MeterVoucherStoreError(
      "NON_MONOTONIC_UNITS",
      `Voucher units must strictly increase: received ${normalized.units}, current is ${existing.units}`,
    );
  }

  if (terms) {
    let unitPriceStroops: bigint;
    let capStroops: bigint;
    try {
      unitPriceStroops = toStroops(terms.unitPrice);
      capStroops = toStroops(terms.cap);
    } catch (err) {
      throw new MeterVoucherStoreError(
        "INVALID_VOUCHER",
        `invalid meter cap terms: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (unitPriceStroops <= 0n || capStroops <= 0n) {
      throw new MeterVoucherStoreError(
        "INVALID_VOUCHER",
        "meter unitPrice and cap must be greater than zero",
      );
    }
    const totalStroops = BigInt(normalized.units) * unitPriceStroops;
    if (totalStroops > capStroops) {
      throw new MeterVoucherStoreError(
        "CAP_EXCEEDED",
        `Voucher units (${normalized.units}) * unitPrice (${terms.unitPrice}) exceeds cap (${terms.cap})`,
      );
    }
  }

  return normalized;
}

/** In-memory voucher store enforcing monotonicity and cap checks. */
export class MemoryMeterVoucherStore implements MeterVoucherStore {
  private readonly entries = new Map<string, StoredMeterVoucher>();

  get(pactId: string): StoredMeterVoucher | null {
    return this.entries.get(pactId.toLowerCase()) ?? null;
  }

  save(voucher: StoredMeterVoucher, terms?: MeterCapTerms): StoredMeterVoucher {
    const key = typeof voucher.pactId === "string" ? voucher.pactId.toLowerCase() : "";
    const existing = key ? this.entries.get(key) : undefined;
    const validated = assertValidMeterVoucher(voucher, existing, terms);
    this.entries.set(validated.pactId, validated);
    return validated;
  }

  delete(pactId: string): boolean {
    return this.entries.delete(pactId.toLowerCase());
  }

  list(): StoredMeterVoucher[] {
    return [...this.entries.values()];
  }
}

/**
 * File-backed voucher store with atomic write-and-rename persistence so metered
 * sellers retain the highest cumulative voucher across server restarts.
 */
export class FileMeterVoucherStore implements MeterVoucherStore {
  private readonly filePath: string;
  private readonly entries = new Map<string, StoredMeterVoucher>();

  constructor(filePath: string) {
    if (!filePath || filePath.trim().length === 0) {
      throw new MeterVoucherStoreError("INVALID_VOUCHER", "filePath is required");
    }
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new MeterVoucherStoreError(
        "CORRUPT_STORE",
        `failed to read meter voucher store: ${this.filePath}`,
        { cause: err },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new MeterVoucherStoreError(
        "CORRUPT_STORE",
        `meter voucher store file is not valid JSON: ${this.filePath}`,
        { cause: err },
      );
    }

    if (!Array.isArray(parsed)) {
      throw new MeterVoucherStoreError(
        "CORRUPT_STORE",
        `meter voucher store file must contain a JSON array: ${this.filePath}`,
      );
    }

    for (const item of parsed) {
      if (typeof item !== "object" || item === null) {
        throw new MeterVoucherStoreError(
          "CORRUPT_STORE",
          `meter voucher store contains a non-object entry: ${this.filePath}`,
        );
      }
      const validated = validateVoucherShape(item as StoredMeterVoucher);
      const existing = this.entries.get(validated.pactId);
      if (!existing || validated.units > existing.units) {
        this.entries.set(validated.pactId, validated);
      }
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.entries.values()], null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  get(pactId: string): StoredMeterVoucher | null {
    return this.entries.get(pactId.toLowerCase()) ?? null;
  }

  save(voucher: StoredMeterVoucher, terms?: MeterCapTerms): StoredMeterVoucher {
    const key = typeof voucher.pactId === "string" ? voucher.pactId.toLowerCase() : "";
    const existing = key ? this.entries.get(key) : undefined;
    const validated = assertValidMeterVoucher(voucher, existing, terms);
    this.entries.set(validated.pactId, validated);
    this.persist();
    return validated;
  }

  delete(pactId: string): boolean {
    const removed = this.entries.delete(pactId.toLowerCase());
    if (removed) this.persist();
    return removed;
  }

  list(): StoredMeterVoucher[] {
    return [...this.entries.values()];
  }
}
