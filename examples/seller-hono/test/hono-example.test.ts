import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { clearTerminalPacts, DELIVERY_HEADER, SellerConfigError } from "@pactwright-kit/seller";
import { createApp } from "../src/index.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const sellerAddress = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress,
  deliverySecret: "05".repeat(32),
  verifierPublicKey: "11".repeat(32),
  verifierUrl: "https://verifier.example",
  usdcSac: USDC,
  facilitatorUrl: "https://facilitator.example",
};
function facilitator(valid = true) {
  return {
    verify: vi.fn(async () => (valid ? { isValid: true, payer: buyer } : { isValid: false, invalidReason: "bad" })),
    settle: vi.fn(async () => ({ success: true, transaction: "0b".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
}
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: sellerAddress, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);

describe("examples/seller-hono", () => {
  it("serves /health and 402 with accepts[].extra.pactwright", async () => {
    clearTerminalPacts();
    const app = createApp(config, facilitator());
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect((await health.json()).seller).toBe(sellerAddress);
    const res = await app.request("/translate?to=es&text=Hello");
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.x402Version).toBe(2);
    expect(body.accepts[0].extra.pactwright.condition.kind).toBe("document.translation");
  });

  it("serves paid requests with a signed delivery receipt and refuses duplicates", async () => {
    clearTerminalPacts();
    const app = createApp(config, facilitator());
    const headers = { "payment-signature": payment, "x-pactwright-nonce": "42" };
    const res = await app.request("/translate?to=es&text=Hello", { headers });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.translated).toBe("Hola mundo");
    expect(res.headers.get(DELIVERY_HEADER)).toMatch(/^sha256=[0-9a-f]{64};\s*sig=/);
    expect((await app.request("/translate?to=es&text=Hello", { headers })).status).toBe(409);
  });

  it("refuses invalid payments, fails closed on missing config, and handles malformed webhook input", async () => {
    clearTerminalPacts();
    const app = createApp(config, facilitator(false));
    expect((await app.request("/translate", { headers: { "payment-signature": payment, "x-pactwright-nonce": "7" } })).status).toBe(402);
    const ok = createApp(config, facilitator());
    expect((await ok.request("/webhooks/settle", { method: "POST", body: "not-json", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect(() => createApp({ sellerAddress: "" })).toThrow(SellerConfigError);
  });
});
