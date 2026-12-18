import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { createLambdaPactwrightHandler, type LambdaHttpEvent } from "../src/lambda.ts";
import { DELIVERY_HEADER, parseDeliveryHeader } from "../src/delivery.ts";
import { clearTerminalPacts, SellerConfigError } from "../src/index.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress: seller,
  deliverySecret: "09".repeat(32),
  verifierPublicKey: "11".repeat(32),
  verifierUrl: "https://verifier.example",
  usdcSac: USDC,
  facilitatorUrl: "https://facilitator.example",
};
const options = {
  mode: "exact-refund" as const,
  price: "0.25",
  asset: "USDC" as const,
  condition: () => ({ kind: "document.translation", lang: "pt", minPages: 1 }),
  refundWindowLedgers: 100,
};
function facilitator(valid = true) {
  return {
    verify: vi.fn(async () => (valid ? { isValid: true, payer: buyer } : { isValid: false, invalidReason: "bad" })),
    settle: vi.fn(async () => ({ success: true, transaction: "cd".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
}
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);
function event(method: string, headers: Record<string, string> = {}): LambdaHttpEvent {
  return {
    version: "2.0",
    rawPath: "/api/data",
    rawQueryString: "x=1",
    headers: { Host: "shop.example", ...headers },
    requestContext: { http: { method } },
  };
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("createLambdaPactwrightHandler (API Gateway v2)", () => {
  it("emits 402 with accepts[].extra.pactwright using case-insensitive header lookup", async () => {
    clearTerminalPacts();
    const handler = createLambdaPactwrightHandler(options, () => ({ statusCode: 200, body: "ok" }), config, facilitator());
    const res = await handler(event("GET"));
    expect(res.statusCode).toBe(402);
    const body = JSON.parse(res.body);
    expect(body.accepts[0].extra.pactwright.condition.kind).toBe("document.translation");
  });

  it("signs exact UTF-8 body bytes for JSON text responses", async () => {
    clearTerminalPacts();
    const inner = () => ({ statusCode: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ok: true }) });
    const handler = createLambdaPactwrightHandler(options, inner, config, facilitator());
    const res = await handler(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "10" }));
    expect(res.statusCode).toBe(200);
    const receipt = res.headers?.[DELIVERY_HEADER];
    expect(receipt).toBeTruthy();
    const parsed = parseDeliveryHeader(receipt!);
    expect(parsed!.bodySha256).toBe(sha(Buffer.from(JSON.stringify({ ok: true }), "utf8")));
  });

  it("signs decoded raw bytes for base64-encoded binary responses", async () => {
    clearTerminalPacts();
    const binary = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const inner = () => ({ statusCode: 200, headers: { "content-type": "application/octet-stream" }, body: binary.toString("base64"), isBase64Encoded: true });
    const handler = createLambdaPactwrightHandler(options, inner, config, facilitator());
    const res = await handler(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "11" }));
    expect(res.statusCode).toBe(200);
    expect(res.isBase64Encoded).toBe(true);
    const parsed = parseDeliveryHeader(res.headers![DELIVERY_HEADER]!);
    expect(parsed!.bodySha256).toBe(sha(binary));
  });

  it("refuses invalid payments, duplicate pacts and handler failures, and fails closed on missing config", async () => {
    clearTerminalPacts();
    const rejected = createLambdaPactwrightHandler(options, () => ({ statusCode: 200, body: "ok" }), config, facilitator(false));
    expect((await rejected(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "12" }))).statusCode).toBe(402);
    const fac = facilitator();
    const handler = createLambdaPactwrightHandler(options, () => ({ statusCode: 200, body: "ok" }), config, fac);
    expect((await handler(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "13" }))).statusCode).toBe(200);
    expect((await handler(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "13" }))).statusCode).toBe(409);
    expect((fac.settle as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    const failing = createLambdaPactwrightHandler(options, () => { throw new Error("boom"); }, config, facilitator());
    expect((await failing(event("GET", { "Payment-Signature": payment, "X-Pactwright-Nonce": "14" }))).statusCode).toBe(500);
    expect(() => createLambdaPactwrightHandler(options, () => ({ statusCode: 200, body: "ok" }), { sellerAddress: "" })).toThrow(SellerConfigError);
  });
});
