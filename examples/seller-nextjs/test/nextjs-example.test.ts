import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { createRoute, clearTerminalPacts } from "../src/route.ts";
import { DELIVERY_HEADER, parseDeliveryHeader, SellerConfigError } from "@pactwright-kit/seller";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress: seller,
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
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);

describe("examples/seller-nextjs", () => {
  it("returns 402 with accepts[].extra.pactwright", async () => {
    clearTerminalPacts();
    const handler = createRoute(config, facilitator());
    const res = await handler(new Request("https://shop.example/api/translate?to=es&text=Hello"));
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.x402Version).toBe(2);
    expect(body.accepts[0].scheme).toBe("exact");
    expect(body.accepts[0].extra.pactwright.condition.kind).toBe("document.translation");
  });

  it("serves paid requests and signs the exact body bytes", async () => {
    clearTerminalPacts();
    const handler = createRoute(config, facilitator());
    const res = await handler(new Request("https://shop.example/api/translate?to=es&text=Hello", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "42" },
    }));
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(JSON.parse(raw).translated).toBe("Hola mundo");
    const parsed = parseDeliveryHeader(res.headers.get(DELIVERY_HEADER)!);
    expect(parsed).not.toBeNull();
    expect(parsed!.bodySha256).toBe(createHashHex(raw));
  });

  it("refuses invalid payments and terminal pacts, and missing config fails closed", async () => {
    clearTerminalPacts();
    const bad = createRoute(config, facilitator(false));
    expect((await bad(new Request("https://shop.example/api/translate", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "7" },
    }))).status).toBe(402);
    const fac = facilitator();
    const handler = createRoute(config, fac);
    const head = { "payment-signature": payment, "x-pactwright-nonce": "8" };
    expect((await handler(new Request("https://shop.example/api/translate", { headers: head }))).status).toBe(200);
    expect((await handler(new Request("https://shop.example/api/translate", { headers: head }))).status).toBe(409);
    expect(() => createRoute({ sellerAddress: "" })).toThrow(SellerConfigError);
  });
});

function createHashHex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
