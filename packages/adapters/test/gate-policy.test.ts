import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { GatePolicy, GateManual, type BudgetRequest, type Gate } from "../src/index.ts";

const AGENT = Keypair.random().publicKey();
const ALLOWED_SELLER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const OTHER_SELLER = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO";

function request(overrides: Partial<BudgetRequest> = {}): BudgetRequest {
  return { agent: AGENT, amount: "1.00", asset: "USDC", seller: ALLOWED_SELLER, mode: "exact-refund", ...overrides };
}

function fallbackGate(approved: boolean): Gate & { approveBudget: ReturnType<typeof vi.fn> } {
  return { approveBudget: vi.fn(async () => (approved ? { approved: true, fundingTx: "fallback_tx" } : { approved: false })) };
}

describe("GatePolicy: amount rule", () => {
  const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00" });

  it("approves below the cap without a funding transaction", async () => {
    const res = await gate.approveBudget(request({ amount: "4.99" }));
    expect(res).toEqual({ approved: true });
  });

  it("approves an amount exactly equal to the cap", async () => {
    expect((await gate.approveBudget(request({ amount: "5.00" }))).approved).toBe(true);
    // The same value written differently is still equal.
    expect((await gate.approveBudget(request({ amount: "5" }))).approved).toBe(true);
    expect((await gate.approveBudget(request({ amount: "05.0000000" }))).approved).toBe(true);
  });

  it("denies one stroop above the cap when there is no fallback", async () => {
    expect(await gate.approveBudget(request({ amount: "5.0000001" }))).toEqual({ approved: false });
  });

  it("approves zero", async () => {
    expect((await gate.approveBudget(request({ amount: "0" }))).approved).toBe(true);
  });

  it("compares in stroops, not floating point", async () => {
    // 0.1 + 0.2 style cases: parseFloat would call these equal.
    const tight = new GatePolicy({ autoApproveMaxUsdc: "0.3000000" });
    expect((await tight.approveBudget(request({ amount: "0.3000000" }))).approved).toBe(true);
    expect((await tight.approveBudget(request({ amount: "0.3000001" }))).approved).toBe(false);
    const huge = new GatePolicy({ autoApproveMaxUsdc: "922337203685.4775807" });
    expect((await huge.approveBudget(request({ amount: "922337203685.4775807" }))).approved).toBe(true);
    expect((await huge.approveBudget(request({ amount: "922337203685.4775808" }))).approved).toBe(false);
  });

  it("with a cap of zero approves only a zero amount", async () => {
    const zero = new GatePolicy({ autoApproveMaxUsdc: "0" });
    expect((await zero.approveBudget(request({ amount: "0" }))).approved).toBe(true);
    expect((await zero.approveBudget(request({ amount: "0.0000001" }))).approved).toBe(false);
  });
});

describe("GatePolicy: seller and mode rules", () => {
  it("approves an allowlisted seller and denies any other", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedSellers: [ALLOWED_SELLER] });
    expect((await gate.approveBudget(request())).approved).toBe(true);
    expect((await gate.approveBudget(request({ seller: OTHER_SELLER }))).approved).toBe(false);
  });

  it("matches a seller exactly, not by case or prefix", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedSellers: [ALLOWED_SELLER] });
    expect((await gate.approveBudget(request({ seller: ALLOWED_SELLER.toLowerCase() }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ seller: ALLOWED_SELLER.slice(0, 20) }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ seller: `${ALLOWED_SELLER} ` }))).approved).toBe(false);
  });

  it("does not approve when a seller rule applies and the request names no seller", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedSellers: [ALLOWED_SELLER] });
    expect((await gate.approveBudget(request({ seller: undefined }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ seller: "" }))).approved).toBe(false);
  });

  it("approves an allowed mode and denies any other", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedModes: ["exact-refund"] });
    expect((await gate.approveBudget(request({ mode: "exact-refund" }))).approved).toBe(true);
    expect((await gate.approveBudget(request({ mode: "escrow" }))).approved).toBe(false);
  });

  it("does not approve when a mode rule applies and the request names no mode", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedModes: ["escrow", "exact-refund"] });
    expect((await gate.approveBudget(request({ mode: undefined }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ mode: "upto" as never }))).approved).toBe(false);
  });

  it("approves only when every rule passes", async () => {
    const gate = new GatePolicy({
      autoApproveMaxUsdc: "5.00",
      allowedSellers: [ALLOWED_SELLER],
      allowedModes: ["exact-refund"],
    });
    expect((await gate.approveBudget(request())).approved).toBe(true);
    expect((await gate.approveBudget(request({ amount: "5.0000001" }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ seller: OTHER_SELLER }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ mode: "escrow" }))).approved).toBe(false);
  });

  it("ignores the seller and mode of a request when no such rule is configured", async () => {
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00" });
    expect((await gate.approveBudget(request({ seller: undefined, mode: undefined }))).approved).toBe(true);
    expect((await gate.approveBudget(request({ seller: OTHER_SELLER, mode: "escrow" }))).approved).toBe(true);
  });

  it("an empty allowlist approves nobody", async () => {
    const noSellers = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedSellers: [] });
    expect((await noSellers.approveBudget(request())).approved).toBe(false);
    const noModes = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedModes: [] });
    expect((await noModes.approveBudget(request())).approved).toBe(false);
  });
});

describe("GatePolicy: fallback", () => {
  it("is not asked about a request the rules approve", async () => {
    const fallback = fallbackGate(false);
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", fallback });
    expect((await gate.approveBudget(request())).approved).toBe(true);
    expect(fallback.approveBudget).not.toHaveBeenCalled();
  });

  it("is asked, with the request unchanged, about one stroop above the cap, and its answer is returned", async () => {
    const approving = fallbackGate(true);
    const above = request({ amount: "5.0000001" });
    expect(await new GatePolicy({ autoApproveMaxUsdc: "5.00", fallback: approving }).approveBudget(above)).toEqual({
      approved: true,
      fundingTx: "fallback_tx",
    });
    expect(approving.approveBudget).toHaveBeenCalledExactlyOnceWith(above);

    const denying = fallbackGate(false);
    expect(await new GatePolicy({ autoApproveMaxUsdc: "5.00", fallback: denying }).approveBudget(above)).toEqual({ approved: false });
    expect(denying.approveBudget).toHaveBeenCalledOnce();
  });

  it("is asked about a seller or mode the rules do not allow", async () => {
    const fallback = fallbackGate(true);
    const gate = new GatePolicy({
      autoApproveMaxUsdc: "5.00",
      allowedSellers: [ALLOWED_SELLER],
      allowedModes: ["exact-refund"],
      fallback,
    });
    expect((await gate.approveBudget(request({ seller: OTHER_SELLER }))).approved).toBe(true);
    expect((await gate.approveBudget(request({ mode: "escrow" }))).approved).toBe(true);
    expect((await gate.approveBudget(request({ seller: undefined }))).approved).toBe(true);
    expect(fallback.approveBudget).toHaveBeenCalledTimes(3);
  });

  it("lets a fallback failure propagate instead of approving", async () => {
    const fallback: Gate = {
      approveBudget: vi.fn(async () => {
        throw new Error("vespi unreachable");
      }),
    };
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", fallback });
    await expect(gate.approveBudget(request({ amount: "6.00" }))).rejects.toThrow("vespi unreachable");
  });

  it("composes with GateManual as the human-in-the-loop fallback", async () => {
    const promptHandler = vi.fn(async () => true);
    const gate = new GatePolicy({ autoApproveMaxUsdc: "1.00", fallback: new GateManual({ promptHandler }) });
    expect((await gate.approveBudget(request({ amount: "0.50" }))).approved).toBe(true);
    expect(promptHandler).not.toHaveBeenCalled();
    expect((await gate.approveBudget(request({ amount: "2.00" }))).approved).toBe(true);
    expect(promptHandler).toHaveBeenCalledOnce();
  });
});

describe("GatePolicy: fails closed on invalid input", () => {
  const fallback = fallbackGate(true);
  const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", fallback });

  it.each(["", "abc", "-1", "1e3", " 1", "1.", ".5", "1.12345678", "NaN", "Infinity", "0x10", "17014118346046923173168730371588410572.8"])(
    "denies the amount %j without asking the fallback",
    async (amount) => {
      fallback.approveBudget.mockClear();
      expect(await gate.approveBudget(request({ amount }))).toEqual({ approved: false });
      expect(fallback.approveBudget).not.toHaveBeenCalled();
    },
  );

  it("denies a request whose amount is missing or not a string", async () => {
    expect((await gate.approveBudget(request({ amount: undefined as never }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ amount: null as never }))).approved).toBe(false);
    expect((await gate.approveBudget(request({ amount: {} as never }))).approved).toBe(false);
    expect(fallback.approveBudget).not.toHaveBeenCalled();
  });

  it("denies an asset other than USDC without asking the fallback", async () => {
    expect(await gate.approveBudget(request({ asset: "XLM" as never }))).toEqual({ approved: false });
    expect(fallback.approveBudget).not.toHaveBeenCalled();
  });
});

describe("GatePolicy: configuration fails at construction", () => {
  it.each(["", "abc", "-1", "1e3", "1.12345678", " 5"])("rejects autoApproveMaxUsdc %j", (cap) => {
    expect(() => new GatePolicy({ autoApproveMaxUsdc: cap })).toThrow(/invalid amount/);
  });

  it("rejects a missing cap, so there is no uncapped policy", () => {
    expect(() => new GatePolicy({} as never)).toThrow();
  });

  it("rejects an allowedSellers entry that is not a Stellar address", () => {
    expect(() => new GatePolicy({ autoApproveMaxUsdc: "1", allowedSellers: [ALLOWED_SELLER, "seller.example"] })).toThrow(
      /allowedSellers.*not a Stellar address/,
    );
    expect(() => new GatePolicy({ autoApproveMaxUsdc: "1", allowedSellers: [""] })).toThrow(/not a Stellar address/);
  });

  it("rejects an unknown mode", () => {
    expect(() => new GatePolicy({ autoApproveMaxUsdc: "1", allowedModes: ["upto" as never] })).toThrow(/allowedModes.*not a pact mode/);
  });

  it("copies the allowlists, so editing the caller's array later changes nothing", async () => {
    const sellers = [ALLOWED_SELLER];
    const gate = new GatePolicy({ autoApproveMaxUsdc: "5.00", allowedSellers: sellers });
    sellers.push(OTHER_SELLER);
    expect((await gate.approveBudget(request({ seller: OTHER_SELLER }))).approved).toBe(false);
  });
});
