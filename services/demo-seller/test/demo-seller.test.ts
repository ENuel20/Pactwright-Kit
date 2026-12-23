/**
 * K-24: the hosted demo seller. Pinned: its 402 offers exactly the frozen terms, what it delivers
 * passes the verifier's own model-free rule for that condition, it answers challenges about what it
 * served, and a half-configured deploy says what is missing instead of serving.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { conditionHash } from "@pactwright-kit/core";
import { clearTerminalPacts, DELIVERY_HEADER, MemoryDeliveryLedger, parseDeliveryHeader } from "@pactwright-kit/seller";
import { jsonSchema } from "../../verifier/src/rules/model-free.ts";
import { CHALLENGE_PATH, createDemoSeller, DEMO_CONDITION, DEMO_PATH } from "../src/app.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress: seller,
  deliverySecret: "07".repeat(32),
  verifierPublicKey: "11".repeat(32),
  verifierUrl: "https://verifier.example",
  usdcSac: USDC,
  facilitatorUrl: "https://facilitator.example",
};
const facilitator = () =>
  ({
    verify: vi.fn(async () => ({ isValid: true, payer: buyer })),
    settle: vi.fn(async () => ({ success: true, transaction: "ab".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  }) as unknown as FacilitatorClient;
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "100000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);

describe("demo seller", () => {
  it("offers 0.01 USDC, exact-refund, to its own address, for the frozen condition", async () => {
    const app = createDemoSeller({ config, facilitator: facilitator() });
    const res = await app.request(DEMO_PATH, { method: "POST", headers: { "X-Pactwright-Nonce": "1" } });
    expect(res.status).toBe(402);
    const body = (await res.json()) as { accepts: { scheme: string; amount: string; payTo: string; extra: { pactwright: { condition: unknown } } }[] };
    const exact = body.accepts.find((a) => a.scheme === "exact")!;
    expect(exact).toMatchObject({ amount: "100000", payTo: seller });
    expect(conditionHash(exact.extra.pactwright.condition as Record<string, unknown>)).toBe(conditionHash({ ...DEMO_CONDITION }));
  });

  it("delivers a fortune the verifier's json.schema rule would pay for, with a receipt over it", async () => {
    clearTerminalPacts();
    const ledger = new MemoryDeliveryLedger();
    const app = createDemoSeller({ config, facilitator: facilitator(), ledger, pick: () => 2, now: () => new Date("2026-12-03T10:00:00.000Z") });
    const res = await app.request(DEMO_PATH, { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "2" } });
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({ fortune: "Your next purchase will arrive exactly as described.", servedAt: "2026-12-03T10:00:00.000Z" });
    const receipt = parseDeliveryHeader(res.headers.get(DELIVERY_HEADER)!)!;
    const sha = createHash("sha256").update(bytes).digest("hex");
    expect(receipt.bodySha256).toBe(sha);
    const decision = jsonSchema.decide({ bodySha256: sha, bytes }, { ...DEMO_CONDITION }, 100_000n);
    expect(decision).toMatchObject({ verdict: "ALLOW", amount: 100_000n });

    const pactId = [...ledger["records"].keys()][0]!;
    const challenged = await app.request(CHALLENGE_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "non_delivery_challenge", pactId }),
    });
    expect(await challenged.json()).toEqual({ pactId, deliveryReceipt: res.headers.get(DELIVERY_HEADER) });
  });

  it("answers a facilitator refusal with a stated 502, not a crash", async () => {
    const refusing = {
      verify: vi.fn(async () => {
        throw Object.assign(new Error("missing_auth_header: unauthorized"), { invalidReason: "missing_auth_header" });
      }),
      settle: vi.fn(),
      getSupported: vi.fn(),
    } as unknown as FacilitatorClient;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await createDemoSeller({ config, facilitator: refusing }).request(DEMO_PATH, { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "9" } });
    expect(res.status).toBe(502);
    // The shared paywall answers this itself (K-25), before the demo seller's own error handler.
    expect(await res.json()).toMatchObject({ error: "payment_not_processed", reason: "missing_auth_header", charged: false });
    expect(refusing.settle).not.toHaveBeenCalled();
  });

  it("uses the forwarded https origin behind a proxy", async () => {
    const res = await createDemoSeller({ config, facilitator: facilitator() }).request("http://demo.test/", { headers: { "x-forwarded-proto": "https" } });
    expect(((await res.json()) as { try: string }).try).toBe("pactwright demo --seller https://demo.test/fortune");
  });

  it("describes itself at /, with the command to try it", async () => {
    const res = await createDemoSeller({ config, facilitator: facilitator() }).request("https://demo.test/");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ configured: true, seller, try: "pactwright demo --seller https://demo.test/fortune" });
  });

  it("answers 503 with what is missing when it is not configured, and never serves", async () => {
    const saved = { ...process.env };
    for (const k of ["SELLER_ADDRESS", "SELLER_DELIVERY_KEY", "VERIFIER_PUBLIC_KEY", "VERIFIER_URL", "USDC_SAC_ID", "FACILITATOR_URL"]) delete process.env[k];
    try {
      const app = createDemoSeller();
      const health = await app.request("/health");
      expect(health.status).toBe(503);
      expect(((await health.json()) as { problems: string[] }).problems).toContain("SELLER_ADDRESS is not set");
      expect((await app.request(DEMO_PATH, { method: "POST" })).status).toBe(503);
      expect(((await (await app.request("/")).json()) as { configured: boolean }).configured).toBe(false);
    } finally {
      process.env = saved;
    }
  });
});
