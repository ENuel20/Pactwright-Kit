import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { usageMessage } from "@pactwright-kit/core";
import { createMeterHook, type StoredMeterVoucher } from "../src/hooks/meter.ts";
import {
  FileMeterVoucherStore,
  MemoryMeterVoucherStore,
  MeterVoucherStoreError,
  assertValidMeterVoucher,
} from "../src/hooks/meter-store.ts";

const PACT_A = "aa".repeat(32);
const PACT_B = "bb".repeat(32);
const BUYER = Keypair.random();

function makeVoucher(pactId: string, units: number): StoredMeterVoucher {
  const signature = BUYER.sign(Buffer.from(usageMessage({ pactId, units }))).toString("base64");
  return {
    pactId,
    units,
    signature,
    buyerPublicKey: BUYER.publicKey(),
    receivedAt: 1_700_000_000_000 + units,
  };
}

const tempDirs: string[] = [];

function createTempPath(filename = "vouchers.json"): string {
  const dir = mkdtempSync(join(tmpdir(), "pactwright-meter-store-"));
  tempDirs.push(dir);
  return join(dir, filename);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MeterVoucherStore & monotonicity/cap guards (#244)", () => {
  it("keeps the highest voucher and cleanly rejects out-of-order and duplicate vouchers", () => {
    const store = new MemoryMeterVoucherStore();
    const terms = { unitPrice: "0.10", cap: "1.00" };

    const v5 = store.save(makeVoucher(PACT_A, 5), terms);
    expect(v5.units).toBe(5);
    expect(store.get(PACT_A)?.units).toBe(5);

    // Out-of-order lower voucher rejected; highest voucher (5) stays intact.
    expect(() => store.save(makeVoucher(PACT_A, 3), terms)).toThrow(MeterVoucherStoreError);
    try {
      store.save(makeVoucher(PACT_A, 3), terms);
    } catch (err) {
      expect((err as MeterVoucherStoreError).code).toBe("NON_MONOTONIC_UNITS");
    }
    expect(store.get(PACT_A)?.units).toBe(5);

    // Equal units rejected; highest voucher stays intact.
    expect(() => store.save(makeVoucher(PACT_A, 5), terms)).toThrow(/must strictly increase/);
    expect(store.get(PACT_A)?.units).toBe(5);

    // Exact cap boundary (10 * 0.10 = 1.00 <= 1.00) succeeds.
    const v10 = store.save(makeVoucher(PACT_A, 10), terms);
    expect(v10.units).toBe(10);
    expect(store.list()).toHaveLength(1);
    expect(store.delete(PACT_A)).toBe(true);
    expect(store.get(PACT_A)).toBeNull();
  });

  it("enforces exact stroop cap limits (newUnits * unitPrice > cap)", () => {
    const store = new MemoryMeterVoucherStore();
    // 0.3333333 * 3 = 0.9999999 <= 1.00, 0.3333333 * 4 = 1.3333332 > 1.00
    const terms = { unitPrice: "0.3333333", cap: "1.00" };

    expect(store.save(makeVoucher(PACT_A, 3), terms).units).toBe(3);

    try {
      store.save(makeVoucher(PACT_A, 4), terms);
      expect.unreachable("should have rejected over-cap voucher");
    } catch (err) {
      expect(err).toBeInstanceOf(MeterVoucherStoreError);
      expect((err as MeterVoucherStoreError).code).toBe("CAP_EXCEEDED");
    }
    expect(store.get(PACT_A)?.units).toBe(3);
  });

  it("persists highest vouchers across simulated restarts in FileMeterVoucherStore", async () => {
    const filePath = createTempPath("nested/meter-vouchers.json");
    const terms = { unitPrice: "0.05", cap: "2.00" };

    const store1 = new FileMeterVoucherStore(filePath);
    const hook1 = createMeterHook({ store: store1, terms });

    const v10 = makeVoucher(PACT_A, 10);
    await hook1.onUsageVoucher(PACT_A, { units: 10, signature: v10.signature }, BUYER.publicKey());

    const v25 = makeVoucher(PACT_A, 25);
    await hook1.onUsageVoucher(PACT_A, { units: 25, signature: v25.signature }, BUYER.publicKey());

    const v7 = makeVoucher(PACT_B, 7);
    await hook1.onUsageVoucher(PACT_B, { units: 7, signature: v7.signature }, BUYER.publicKey());

    // Simulate process restart with a fresh FileMeterVoucherStore & MeterHook.
    const store2 = new FileMeterVoucherStore(filePath);
    expect(store2.get(PACT_A)?.units).toBe(25);
    expect(store2.get(PACT_B)?.units).toBe(7);
    expect(store2.list()).toHaveLength(2);

    const hook2 = createMeterHook({
      store: store2,
      terms,
      facilitatorUrl: "https://facilitator.test",
      fetchImpl: async () =>
        new Response(JSON.stringify({ tx_hash: "tx_after_restart" }), { status: 200 }),
    });

    // Stale voucher after restart is rejected.
    const stale20 = makeVoucher(PACT_A, 20);
    await expect(
      hook2.onUsageVoucher(PACT_A, { units: 20, signature: stale20.signature }, BUYER.publicKey()),
    ).rejects.toThrow(/must strictly increase/);

    // Over-cap voucher (41 * 0.05 = 2.05 > 2.00) is rejected.
    const overCap = makeVoucher(PACT_A, 41);
    await expect(
      hook2.onUsageVoucher(PACT_A, { units: 41, signature: overCap.signature }, BUYER.publicKey()),
    ).rejects.toThrow(/exceeds cap/);

    // Close meter uses the persisted voucher (25 units).
    const closed = await hook2.closeMeter(PACT_A);
    expect(closed).toEqual({
      closed: true,
      pactId: PACT_A,
      units: 25,
      txHash: "tx_after_restart",
    });

    expect(store2.delete(PACT_B)).toBe(true);
    expect(store2.delete(PACT_B)).toBe(false);
    const store3 = new FileMeterVoucherStore(filePath);
    expect(store3.get(PACT_B)).toBeNull();
    expect(store3.get(PACT_A)?.units).toBe(25);
  });

  it("fails closed on invalid vouchers, invalid cap terms, empty filePath, and corrupt store files", () => {
    const valid = makeVoucher(PACT_A, 1);

    // Invalid voucher fields.
    for (const bad of [
      { ...valid, pactId: "short" },
      { ...valid, units: 0 },
      { ...valid, units: -5 },
      { ...valid, units: 1.5 },
      { ...valid, units: 4_294_967_296 },
      { ...valid, signature: "" },
      { ...valid, buyerPublicKey: "   " },
      { ...valid, receivedAt: Number.NaN },
    ]) {
      expect(() => assertValidMeterVoucher(bad, null)).toThrow(MeterVoucherStoreError);
    }

    // Invalid cap terms.
    for (const badTerms of [
      { unitPrice: "-0.01", cap: "1.00" },
      { unitPrice: "0", cap: "1.00" },
      { unitPrice: "0.01", cap: "0" },
      { unitPrice: "abc", cap: "1.00" },
    ]) {
      expect(() => assertValidMeterVoucher(valid, null, badTerms)).toThrow(MeterVoucherStoreError);
    }

    // Empty filePath fails closed.
    expect(() => new FileMeterVoucherStore("")).toThrow(MeterVoucherStoreError);

    // Corrupt JSON fails closed.
    const corruptJsonPath = createTempPath("corrupt.json");
    writeFileSync(corruptJsonPath, "{not-valid-json", "utf8");
    expect(() => new FileMeterVoucherStore(corruptJsonPath)).toThrow(/not valid JSON/);

    // Non-array JSON fails closed.
    const nonArrayPath = createTempPath("non-array.json");
    writeFileSync(nonArrayPath, JSON.stringify({ pactId: PACT_A }), "utf8");
    expect(() => new FileMeterVoucherStore(nonArrayPath)).toThrow(/JSON array/);

    // Array with invalid item fails closed.
    const badItemPath = createTempPath("bad-item.json");
    writeFileSync(badItemPath, JSON.stringify([null]), "utf8");
    expect(() => new FileMeterVoucherStore(badItemPath)).toThrow(/non-object/);
  });
});
