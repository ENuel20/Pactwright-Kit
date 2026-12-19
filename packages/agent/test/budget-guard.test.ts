import { describe, expect, it } from "vitest";
import type { Mode } from "@pactwright-kit/core";
import { BudgetExceededError, BudgetGuard } from "../src/budget-guard.ts";

const SELLER_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SELLER_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBR2V";

describe("BudgetGuard (#276)", () => {
  describe("maxPerPurchase exact stroop boundaries", () => {
    it("allows purchase equal to maxPerPurchase and blocks 1 stroop over", () => {
      const guard = new BudgetGuard({ maxPerPurchase: "1.5" });

      const exact = guard.check({ amount: "1.5000000", seller: SELLER_A, mode: "escrow" });
      expect(exact.allowed).toBe(true);
      if (exact.allowed) {
        expect(exact.amountStroops).toBe(15_000_000n);
      }

      const overByOneStroop = guard.check({
        amount: "1.5000001",
        seller: SELLER_A,
        mode: "escrow",
      });
      expect(overByOneStroop.allowed).toBe(false);
      if (!overByOneStroop.allowed) {
        expect(overByOneStroop.code).toBe("EXCEEDS_MAX_PER_PURCHASE");
      }
    });
  });

  describe("maxPerWindow rolling window with fake clock", () => {
    it("blocks second rapid purchase when sum exceeds maxPerWindow by 1 stroop", () => {
      let now = 1_000_000;
      const guard = new BudgetGuard({
        maxPerWindow: "1.00",
        windowMs: 60_000,
        now: () => now,
      });

      const first = guard.authorize({ amount: "0.6", seller: SELLER_A, mode: "escrow" });
      expect(first.allowed).toBe(true);
      expect(guard.getWindowSpentStroops()).toBe(6_000_000n);
      expect(guard.getWindowRemaining()).toBe("0.4");

      // Advance 100ms (still inside 60s window) and try 0.4000001 (+1 stroop over 1.00)
      now += 100;
      const secondBlocked = guard.authorize({
        amount: "0.4000001",
        seller: SELLER_A,
        mode: "escrow",
      });
      expect(secondBlocked.allowed).toBe(false);
      if (!secondBlocked.allowed) {
        expect(secondBlocked.code).toBe("EXCEEDS_MAX_PER_WINDOW");
      }
      // Rejected spend must NOT have been recorded
      expect(guard.getWindowSpentStroops()).toBe(6_000_000n);

      // Exact remaining 0.4000000 succeeds
      const secondExact = guard.authorize({
        amount: "0.4",
        seller: SELLER_A,
        mode: "escrow",
      });
      expect(secondExact.allowed).toBe(true);
      expect(guard.getWindowSpentStroops()).toBe(10_000_000n);
      expect(guard.getWindowRemaining()).toBe("0");
    });

    it("expires old spends once the rolling window elapses", () => {
      let now = 10_000;
      const guard = new BudgetGuard({
        maxPerWindow: "2.00",
        windowMs: 1_000,
        now: () => now,
      });

      guard.assertAllowed({ amount: "1.50", seller: SELLER_A, mode: "exact-refund" });
      now += 500;
      guard.assertAllowed({ amount: "0.50", seller: SELLER_A, mode: "exact-refund" });

      // Window is full (2.00 spent)
      expect(
        guard.check({ amount: "0.0000001", seller: SELLER_A, mode: "exact-refund" }).allowed,
      ).toBe(false);

      // Advance 499ms (t=10999): first entry at t=10000 is still active (delta 999 < 1000)
      now += 499;
      expect(guard.getWindowSpent()).toBe("2");

      // Advance 1ms (t=11000): first entry expires (delta 1000 >= 1000), 1.50 freed
      now += 1;
      expect(guard.getWindowSpent()).toBe("0.5");
      expect(guard.getWindowRemaining()).toBe("1.5");

      const next = guard.authorize({ amount: "1.50", seller: SELLER_A, mode: "exact-refund" });
      expect(next.allowed).toBe(true);
    });
  });

  describe("seller allow/block lists and mode restrictions", () => {
    it("enforces allowedSellers and gives blockedSellers precedence", () => {
      const guard = new BudgetGuard({
        allowedSellers: [SELLER_A, SELLER_B],
        blockedSellers: [SELLER_B],
      });

      expect(guard.check({ amount: "1.00", seller: SELLER_A, mode: "escrow" }).allowed).toBe(true);

      const blocked = guard.check({ amount: "1.00", seller: SELLER_B, mode: "escrow" });
      expect(blocked.allowed).toBe(false);
      if (!blocked.allowed) expect(blocked.code).toBe("SELLER_BLOCKED");

      const unlisted = guard.check({
        amount: "1.00",
        seller: "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC727M",
        mode: "escrow",
      });
      expect(unlisted.allowed).toBe(false);
      if (!unlisted.allowed) expect(unlisted.code).toBe("SELLER_NOT_ALLOWED");
    });

    it("enforces allowedModes and rejects disallowed modes", () => {
      const guard = new BudgetGuard({ allowedModes: ["escrow"] });
      expect(guard.check({ amount: "1.00", seller: SELLER_A, mode: "escrow" }).allowed).toBe(true);

      const denied = guard.check({ amount: "1.00", seller: SELLER_A, mode: "exact-refund" });
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) expect(denied.code).toBe("MODE_NOT_ALLOWED");
    });
  });

  describe("fail-closed negative / invalid input tests", () => {
    it("rejects invalid amounts in check() without throwing", () => {
      const guard = new BudgetGuard({ maxPerPurchase: "10" });
      for (const bad of ["0", "-1", "1.12345678", "abc", "", "NaN", "1e2"]) {
        const res = guard.check({ amount: bad, seller: SELLER_A, mode: "escrow" });
        expect(res.allowed).toBe(false);
        if (!res.allowed) expect(res.code).toBe("INVALID_AMOUNT");
      }
    });

    it("rejects invalid seller and unsupported mode (e.g. M1 upto) in check()", () => {
      const guard = new BudgetGuard();
      const badSeller = guard.check({ amount: "1", seller: "   ", mode: "escrow" });
      expect(badSeller.allowed).toBe(false);
      if (!badSeller.allowed) expect(badSeller.code).toBe("INVALID_SELLER");

      const badMode = guard.check({
        amount: "1",
        seller: SELLER_A,
        mode: "upto" as unknown as Mode,
      });
      expect(badMode.allowed).toBe(false);
      if (!badMode.allowed) expect(badMode.code).toBe("INVALID_MODE");
    });

    it("throws BudgetExceededError from assertAllowed on violation", () => {
      const guard = new BudgetGuard({ maxPerPurchase: "1.00" });
      expect(() =>
        guard.assertAllowed({ amount: "2.00", seller: SELLER_A, mode: "escrow" }),
      ).toThrow(BudgetExceededError);
    });

    it("fails closed in constructor on invalid config values", () => {
      expect(() => new BudgetGuard({ maxPerPurchase: "-5" })).toThrow(/invalid amount/);
      expect(() => new BudgetGuard({ maxPerWindow: "1.12345678" })).toThrow(/invalid amount/);
      expect(() => new BudgetGuard({ windowMs: 0 })).toThrow(/invalid windowMs/);
      expect(() => new BudgetGuard({ windowMs: -100 })).toThrow(/invalid windowMs/);
      expect(() => new BudgetGuard({ allowedSellers: [""] })).toThrow(/invalid allowedSellers/);
      expect(() => new BudgetGuard({ blockedSellers: ["   "] })).toThrow(/invalid blockedSellers/);
      expect(() => new BudgetGuard({ allowedModes: ["upto" as unknown as Mode] })).toThrow(
        /invalid allowedModes/,
      );
    });

    it("supports recordSpend and reset", () => {
      const guard = new BudgetGuard({ maxPerWindow: "5.00" });
      expect(guard.recordSpend("2.25")).toBe(22_500_000n);
      expect(guard.getWindowSpent()).toBe("2.25");
      expect(() => guard.recordSpend("0")).toThrow(/must be greater than 0/);
      guard.reset();
      expect(guard.getWindowSpent()).toBe("0");
    });
  });
});
