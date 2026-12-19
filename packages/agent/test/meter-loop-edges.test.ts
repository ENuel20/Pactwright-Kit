import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { toStroops, usageMessage } from "@pactwright-kit/core";
import { startMeterLoop, type SignedUsageVoucher } from "../src/meter-loop.ts";

describe("startMeterLoop edge cases (issue #280)", () => {
  const pactId = "22".repeat(32);
  const keypair = Keypair.random();

  function assertNoCapOverrun(
    vouchers: SignedUsageVoucher[],
    unitPrice: string,
    cap: string,
  ): void {
    const unitStroops = toStroops(unitPrice);
    const capStroops = toStroops(cap);
    for (const v of vouchers) {
      expect(BigInt(v.voucher.units) * unitStroops <= capStroops).toBe(true);
    }
  }

  it("handles exact cap exhaustion and rejects any subsequent unit without signing", async () => {
    const signed: SignedUsageVoucher[] = [];
    const errors: Error[] = [];
    const loop = startMeterLoop(pactId, "0.25", "1.00", {
      signerKeypair: keypair,
      onVoucher: (v) => {
        signed.push(v);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    await loop.tick(1);
    await loop.tick(1);
    await loop.tick(2); // exact 4 * 0.25 = 1.00
    expect(loop.getUnits()).toBe(4);
    expect(signed).toHaveLength(3);

    await expect(loop.tick(1)).rejects.toThrow(/Meter cap exceeded/);
    expect(loop.getUnits()).toBe(4);
    expect(signed).toHaveLength(3);
    expect(errors).toHaveLength(1);
    expect(loop.getLatestVoucher()?.voucher.units).toBe(4);
    assertNoCapOverrun(signed, "0.25", "1.00");
    loop.stop();
  });

  it("handles cap not evenly divisible by unitPrice without ever signing above cap", async () => {
    const signed: SignedUsageVoucher[] = [];
    // 0.30 per unit, 1.00 cap -> max 3 units (0.90), 4th unit (1.20) must be rejected
    const loop = startMeterLoop(pactId, "0.30", "1.00", {
      signerKeypair: keypair,
      onVoucher: (v) => {
        signed.push(v);
      },
    });

    const v1 = await loop.tick(1);
    const v2 = await loop.tick(1);
    const v3 = await loop.tick(1);
    expect([v1.voucher.units, v2.voucher.units, v3.voucher.units]).toEqual([1, 2, 3]);

    // Verify cryptographic signature on the highest affordable voucher
    const digest = usageMessage(v3.voucher);
    expect(keypair.verify(Buffer.from(digest), Buffer.from(v3.signature, "base64"))).toBe(true);

    // 4th unit would be 1.20 > 1.00
    await expect(loop.tick(1)).rejects.toThrow(/Meter cap exceeded/);
    expect(loop.getUnits()).toBe(3);
    expect(signed).toHaveLength(3);
    assertNoCapOverrun(signed, "0.30", "1.00");
    loop.stop();
  });

  it("cap < unitPrice (0 units affordable) exits cleanly without signing a 1-unit voucher", async () => {
    const signed: SignedUsageVoucher[] = [];
    const errors: Error[] = [];
    const loop = startMeterLoop(pactId, "1.50", "1.00", {
      signerKeypair: keypair,
      onVoucher: (v) => {
        signed.push(v);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    await expect(loop.tick(1)).rejects.toThrow(/Meter cap exceeded/);
    expect(loop.getUnits()).toBe(0);
    expect(loop.getLatestVoucher()).toBeNull();
    expect(signed).toHaveLength(0);
    expect(errors).toHaveLength(1);
    assertNoCapOverrun(signed, "1.50", "1.00");
    loop.stop();
    expect(loop.isActive()).toBe(false);
  });

  it("handles AbortSignal mid-session and refuses further ticks after abort", async () => {
    const controller = new AbortController();
    const signed: SignedUsageVoucher[] = [];

    const loop = startMeterLoop(pactId, "0.10", "1.00", {
      signerKeypair: keypair,
      intervalMs: 10,
      onVoucher: (v) => {
        signed.push(v);
        if (v.voucher.units >= 2) {
          controller.abort();
        }
      },
    });
    controller.signal.addEventListener("abort", () => loop.stop(), { once: true });

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(controller.signal.aborted).toBe(true);
    expect(loop.isActive()).toBe(false);
    const unitsAtAbort = loop.getUnits();
    expect(unitsAtAbort).toBeGreaterThanOrEqual(2);

    // Further ticks after abort must fail closed
    await expect(loop.tick(1)).rejects.toThrow(/MeterLoop has already stopped/);
    expect(loop.getUnits()).toBe(unitsAtAbort);
    assertNoCapOverrun(signed, "0.10", "1.00");
  });

  it("handles seller voucher rejection, tracks consecutive retries, resets on success, and stops at maxRetries", async () => {
    let attempt = 0;
    const onVoucher = vi.fn(async () => {
      attempt++;
      // Fail attempts 1 and 2, succeed on 3 (resets retry counter), then fail 4, 5, 6 (hits maxRetries=3)
      if (attempt === 1 || attempt === 2 || attempt >= 4) {
        throw new Error(`seller rejected voucher on attempt ${attempt}`);
      }
    });

    const loop = startMeterLoop(pactId, "0.05", "1.00", {
      signerKeypair: keypair,
      maxRetries: 3,
      onVoucher,
    });

    await expect(loop.tick(1)).rejects.toThrow(/attempt 1/);
    expect(loop.isActive()).toBe(true);

    await expect(loop.tick(1)).rejects.toThrow(/attempt 2/);
    expect(loop.isActive()).toBe(true);

    // 3rd attempt succeeds and resets consecutive retry counter
    const okVoucher = await loop.tick(1);
    expect(okVoucher.voucher.units).toBe(3);
    expect(loop.isActive()).toBe(true);

    // Now 3 consecutive seller rejections must auto-stop the loop
    await expect(loop.tick(1)).rejects.toThrow(/attempt 4/);
    expect(loop.isActive()).toBe(true);
    await expect(loop.tick(1)).rejects.toThrow(/attempt 5/);
    expect(loop.isActive()).toBe(true);
    await expect(loop.tick(1)).rejects.toThrow(/attempt 6/);
    expect(loop.isActive()).toBe(false);

    // Once stopped by maxRetries, further ticks fail closed
    await expect(loop.tick(1)).rejects.toThrow(/MeterLoop has already stopped/);
  });

  it("never exceeds cap under rapid periodic interval ticks", async () => {
    const signed: SignedUsageVoucher[] = [];
    const errors: Error[] = [];
    const loop = startMeterLoop(pactId, "0.35", "1.00", {
      signerKeypair: keypair,
      intervalMs: 5,
      onVoucher: (v) => {
        signed.push(v);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 45));
    loop.stop();

    // Floor(1.00 / 0.35) = 2 units max
    expect(loop.getUnits()).toBeLessThanOrEqual(2);
    expect(signed.length).toBeLessThanOrEqual(2);
    assertNoCapOverrun(signed, "0.35", "1.00");
  });

  describe("negative / fail-closed inputs", () => {
    it("rejects negative or malformed unitPrice and cap at startup", () => {
      expect(() => startMeterLoop(pactId, "-0.10", "1.00")).toThrow(/invalid amount/);
      expect(() => startMeterLoop(pactId, "0.10", "-1.00")).toThrow(/invalid amount/);
      expect(() => startMeterLoop(pactId, "not-a-price", "1.00")).toThrow(/invalid amount/);
      expect(() => startMeterLoop(pactId, "0.10", "1.12345678")).toThrow(/invalid amount/);
    });

    it("rejects invalid signerSecret at startup", () => {
      expect(() =>
        startMeterLoop(pactId, "0.10", "1.00", { signerSecret: "INVALID_SECRET_KEY" }),
      ).toThrow();
    });

    it("fails closed on non-integer unitsToAdd and zero cap during tick", async () => {
      const zeroCapLoop = startMeterLoop(pactId, "0.01", "0", { signerKeypair: keypair });
      await expect(zeroCapLoop.tick(1)).rejects.toThrow(/Meter cap exceeded/);
      expect(zeroCapLoop.getUnits()).toBe(0);
      expect(zeroCapLoop.getLatestVoucher()).toBeNull();
      zeroCapLoop.stop();

      const validLoop = startMeterLoop(pactId, "0.10", "1.00", { signerKeypair: keypair });
      await expect(validLoop.tick(1.5)).rejects.toThrow(RangeError);
      await expect(validLoop.tick(Number.NaN)).rejects.toThrow(RangeError);
      await expect(validLoop.tick(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
      expect(validLoop.getUnits()).toBe(0);
      expect(validLoop.getLatestVoucher()).toBeNull();
      validLoop.stop();
    });
  });
});
