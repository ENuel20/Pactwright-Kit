/**
 * K-24: `pactwright demo` against the real demo seller app, through the real `buy()`. Only the payment
 * signature and the facilitator are stubbed. Pinned: it shows the terms, refuses what it should before
 * paying, and only says the purchase worked when the receipt verifies.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { clearTerminalPacts } from "@pactwright-kit/seller";
import { createDemoSeller } from "../../../services/demo-seller/src/app.ts";
import { demo } from "../src/commands/demo.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const agent = Keypair.random();
const URL_ = "https://demo.test/fortune";

function setup(opts: { tamper?: boolean; network?: string } = {}) {
  clearTerminalPacts();
  const facilitator = {
    verify: vi.fn(async () => ({ isValid: true, payer: agent.publicKey() })),
    settle: vi.fn(async () => ({ success: true, transaction: "cd".repeat(32), network: "stellar:testnet", payer: agent.publicKey() })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
  const app = createDemoSeller({
    config: {
      sellerAddress: seller,
      deliverySecret: "05".repeat(32),
      verifierPublicKey: "11".repeat(32),
      verifierUrl: "https://verifier.example",
      usdcSac: USDC,
      facilitatorUrl: "https://facilitator.example",
      ...(opts.network ? { network: opts.network as "stellar:pubnet" } : {}),
    },
    facilitator,
  });
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const res = await app.request(String(input).replace("https://demo.test", ""), init as RequestInit);
    if (!opts.tamper || res.status !== 200) return res;
    // A body that differs from the one the receipt covers.
    return new Response(JSON.stringify({ fortune: "swapped in transit", servedAt: "2026-12-03T00:00:00.000Z" }), { status: 200, headers: res.headers });
  });
  const payment = {
    pay: vi.fn(async () => ({
      headers: {
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
          x402Version: 2,
          accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "100000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
          payload: { transaction: "AAAA" },
        } as PaymentPayload),
      },
    })),
  };
  const out: string[] = [];
  const err: string[] = [];
  return { fetchImpl, payment, facilitator, out, err, log: (m: string) => out.push(m), error: (m: string) => err.push(m) };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("pactwright demo", () => {
  it("buys, shows the delivery, and verifies the receipt", async () => {
    const t = setup();
    await demo(["--seller", URL_, "--secret", agent.secret()], { ...t, env: {} });
    expect(t.err).toEqual([]);
    const text = t.out.join("\n");
    expect(text).toContain(`Pay to:     ${seller}`);
    expect(text).toContain("Price:      0.01 USDC on stellar:testnet");
    expect(text).toContain("Condition:  json.schema");
    expect(text).toMatch(/Pact:\s+[0-9a-f]{64}/);
    expect(text).toContain(`https://stellar.expert/explorer/testnet/tx/${"cd".repeat(32)}`);
    expect(text).toContain("✓ Receipt verified");
    expect(t.payment.pay).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
  });

  it("does not claim success when the bytes that arrived are not the ones the seller signed", async () => {
    const t = setup({ tamper: true });
    await demo(["--seller", URL_, "--secret", agent.secret()], { ...t, env: {} });
    expect(t.out.join("\n")).not.toContain("✓ Receipt verified");
    expect(t.err.join("\n")).toMatch(/receipt covers a body hashing to/);
    expect(process.exitCode).toBe(1);
  });

  it("--dry-run shows the terms and pays nothing, without a key", async () => {
    const t = setup();
    await demo(["--seller", URL_, "--dry-run"], { ...t, env: {} });
    expect(t.out.at(-1)).toBe("Dry run: nothing paid.");
    expect(t.payment.pay).not.toHaveBeenCalled();
  });

  it("refuses before paying: over --max, off testnet, or with no key", async () => {
    const over = setup();
    await demo(["--seller", URL_, "--secret", agent.secret(), "--max", "0.005"], { ...over, env: {} });
    expect(over.err.join()).toContain("more than --max 0.005");
    expect(over.payment.pay).not.toHaveBeenCalled();

    const pubnet = setup({ network: "stellar:pubnet" });
    await demo(["--seller", URL_, "--secret", agent.secret()], { ...pubnet, env: {} });
    expect(pubnet.err.join()).toContain("only spends testnet money");
    expect(pubnet.payment.pay).not.toHaveBeenCalled();

    const noKey = setup();
    await demo(["--seller", URL_], { ...noKey, env: {} });
    expect(noKey.err.join()).toContain("no paying key");
    expect(process.exitCode).toBe(2);
  });

  it("says plainly when the URL is not a pact-protected route, or the options are wrong", async () => {
    const t = setup();
    await demo(["--seller", "https://demo.test/", "--dry-run"], { ...t, env: {} });
    expect(t.err.join()).toMatch(/answered HTTP 404, not 402 Payment Required/);
    const bad = setup();
    await demo(["--max", "lots"], { ...bad, env: {} });
    expect(bad.err.join()).toContain("--max must be a USDC amount");
    expect(process.exitCode).toBe(2);
  });
});
