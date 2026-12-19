import { describe, expect, it, vi } from "vitest";
import { conditionHash, type PactwrightExtra } from "@pactwright-kit/core";
import type { RankedListing, Wallet } from "@pactwright-kit/adapters";
import type { PactwrightConfig } from "../src/client.ts";
import { BudgetGuard } from "../src/budget-guard.ts";
import { buyDryRun } from "../src/dry-run.ts";

const BUYER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SELLER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBR2V";
const PACT_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const VERIFIER_KEY = "aa".repeat(32);
const DELIVERY_KEY = "bb".repeat(32);

function makeListing(overrides: Partial<RankedListing> = {}): RankedListing {
  return {
    seller: SELLER,
    resourceUrl: "https://seller.example/translate",
    price: "1.00",
    mode: "escrow",
    verifier: VERIFIER_KEY,
    refundWindowLedgers: 100,
    silence: "refund",
    score: 95,
    ...overrides,
  };
}

function makeExtra(overrides: Partial<PactwrightExtra> = {}): PactwrightExtra {
  return {
    version: 2,
    mode: "escrow",
    condition: { kind: "document.translation", targetLang: "es" },
    deliveryKey: DELIVERY_KEY,
    verifier: VERIFIER_KEY,
    verifierUrl: "https://verifier.example",
    pactContract: PACT_CONTRACT,
    silence: "refund",
    deadlines: { verdictLedgers: 120, settleLedgers: 720 },
    refundWindowLedgers: 100,
    ...overrides,
  };
}

function make402Response(
  extra: unknown,
  opts: { scheme?: string; payTo?: string; amount?: string; pactContract?: string } = {},
): Response {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: opts.scheme ?? "pact",
        network: "stellar:testnet",
        amount: opts.amount ?? "10000000",
        asset: USDC_SAC,
        payTo: opts.payTo ?? SELLER,
        maxTimeoutSeconds: 60,
        extra: {
          pactContract: opts.pactContract ?? PACT_CONTRACT,
          pactwright: extra,
        },
      },
    ],
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return new Response(JSON.stringify(payload), {
    status: 402,
    headers: {
      "Content-Type": "application/json",
      "PAYMENT-REQUIRED": encoded,
    },
  });
}

function makeConfig(gateApproved = true) {
  const signAuthEntry = vi.fn(async () => {
    throw new Error("wallet.signAuthEntry must never be called during dry-run");
  });
  const pay = vi.fn(async () => {
    throw new Error("payment.pay must never be called during dry-run");
  });

  const wallet: Wallet = {
    address: () => BUYER,
    signAuthEntry,
  };

  const config: PactwrightConfig = {
    network: {
      network: "testnet",
      passphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://soroban-testnet.stellar.org",
      usdcSac: USDC_SAC,
      pactContract: PACT_CONTRACT,
      receiptAnchor: PACT_CONTRACT,
      facilitatorUrl: "https://facilitator.example",
    },
    wallet,
    verifierUrl: "https://verifier.example",
    payment: { pay },
    adapters: {
      discovery: { search: vi.fn(async () => []) },
      reputation: { rank: vi.fn(async () => []) },
      gate: { approveBudget: vi.fn(async () => ({ approved: gateApproved })) },
      verifier: {
        requestVerdict: vi.fn(),
        verifyEnvelope: vi.fn(async () => true),
      },
    },
  };

  return { config, signAuthEntry, pay };
}

describe("buyDryRun (#277)", () => {
  it("parses 402 terms, validates PactwrightExtra, checks BudgetGuard, and never signs or settles", async () => {
    const { config, signAuthEntry, pay } = makeConfig(true);
    const extra = makeExtra();
    const fetchImpl = vi.fn<typeof fetch>(async () => make402Response(extra));
    const guard = new BudgetGuard({ maxPerPurchase: "2.00", maxPerWindow: "5.00" });

    const result = await buyDryRun(config, makeListing(), {
      condition: extra.condition,
      idempotencyKey: "dry-run-key-1",
      fetchImpl,
      budgetGuard: guard,
    });

    expect(result).toEqual({
      mode: "escrow",
      cap: "1",
      conditionHash: conditionHash(extra.condition),
      seller: SELLER,
      verifierUrl: "https://verifier.example",
      deadlines: {
        verdictLedgers: 120,
        settleLedgers: 720,
        refundWindowLedgers: 100,
      },
      budgetAllowed: true,
      warnings: [],
    });

    // Zero wallet sign calls, zero payment provider calls, only 1 HTTP probe (no /settle or retry)
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Dry-run must not consume rolling window budget
    expect(guard.getWindowSpentStroops()).toBe(0n);
  });

  it("reports budgetAllowed: false and warnings when BudgetGuard or gate rejects", async () => {
    const { config, signAuthEntry, pay } = makeConfig(true);
    const extra = makeExtra({ silence: "pay" });
    const fetchImpl = vi.fn<typeof fetch>(async () => make402Response(extra));
    const guard = new BudgetGuard({ maxPerPurchase: "0.50" });

    const result = await buyDryRun(config, makeListing(), { fetchImpl, budgetGuard: guard });

    expect(result.budgetAllowed).toBe(false);
    expect(result.warnings.some((w) => w.includes("Silence policy is 'pay'"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("BudgetGuard rejected"))).toBe(true);
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
  });

  it("warns on M0 exact-refund and below verify.minAmount", async () => {
    const { config, signAuthEntry } = makeConfig(true);
    const extra = makeExtra({
      mode: "exact-refund",
      verify: { minAmount: "5.00" },
      deadlines: undefined,
    });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      make402Response(extra, { scheme: "exact", amount: "10000000" }),
    );

    const result = await buyDryRun(config, makeListing({ mode: "exact-refund" }), { fetchImpl });

    expect(result.mode).toBe("exact-refund");
    expect(result.budgetAllowed).toBe(true);
    expect(result.warnings.some((w) => w.includes("seller-cooperative"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("verify.minAmount"))).toBe(true);
    expect(signAuthEntry).not.toHaveBeenCalled();
  });

  it("fails closed with schema validation errors when seller returns malformed extra.pactwright", async () => {
    const { config, signAuthEntry, pay } = makeConfig(true);
    const malformedExtra = {
      version: 1, // invalid: must be literal 2
      mode: "escrow",
      condition: { kind: "http.ok" },
      deliveryKey: "not-hex",
      verifier: "short",
      verifierUrl: "not-a-url",
      refundWindowLedgers: -5,
    };
    const fetchImpl = vi.fn<typeof fetch>(async () => make402Response(malformedExtra));

    await expect(buyDryRun(config, makeListing(), { fetchImpl })).rejects.toThrow(
      /Invalid extra\.pactwright/,
    );
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
  });

  it("fails closed on non-402 status, payee mismatch, price overcharge, condition mismatch, or unsupported mode", async () => {
    const { config, signAuthEntry } = makeConfig(true);

    // Non-402 response
    await expect(
      buyDryRun(config, makeListing(), {
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("ok", { status: 200 })),
      }),
    ).rejects.toThrow(/expected 402 Payment Required/);

    // Payee mismatch
    await expect(
      buyDryRun(config, makeListing(), {
        fetchImpl: vi.fn<typeof fetch>(async () => make402Response(makeExtra(), { payTo: BUYER })),
      }),
    ).rejects.toThrow(/different payee/);

    // Price higher than listing
    await expect(
      buyDryRun(config, makeListing({ price: "1.00" }), {
        fetchImpl: vi.fn<typeof fetch>(async () =>
          make402Response(makeExtra(), { amount: "10000001" }),
        ),
      }),
    ).rejects.toThrow(/asks for more than the listing price/);

    // Frozen condition mismatch
    await expect(
      buyDryRun(config, makeListing(), {
        condition: { kind: "different" },
        fetchImpl: vi.fn<typeof fetch>(async () => make402Response(makeExtra())),
      }),
    ).rejects.toThrow(/different condition/);

    // Unsupported mode (M1 upto)
    await expect(
      buyDryRun(config, makeListing({ mode: "upto" as unknown as "escrow" }), {
        fetchImpl: vi.fn<typeof fetch>(async () => make402Response(makeExtra())),
      }),
    ).rejects.toThrow(/Unsupported mode/);

    expect(signAuthEntry).not.toHaveBeenCalled();
  });
});
