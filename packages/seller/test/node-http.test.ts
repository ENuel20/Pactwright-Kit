import { describe, expect, it, vi } from "vitest";
import http from "node:http";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { createNodeHttpPactwrightHandler } from "../src/node-http.ts";
import { DELIVERY_HEADER, parseDeliveryHeader } from "../src/delivery.ts";
import { clearTerminalPacts, SellerConfigError } from "../src/index.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress: seller,
  deliverySecret: "01".repeat(32),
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
    settle: vi.fn(async () => ({ success: true, transaction: "ab".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
}
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);

async function serve(valid = true) {
  clearTerminalPacts();
  const fac = facilitator(valid);
  const wrapped = createNodeHttpPactwrightHandler(
    options,
    (_req, res) => { res.statusCode = 200; res.setHeader("content-type", "text/plain"); res.end("hello"); },
    config,
    fac,
  );
  const server = http.createServer((req, res) => { void wrapped(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    fac,
    server,
    url: `http://127.0.0.1:${addr.port}/api/data`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("createNodeHttpPactwrightHandler", () => {
  it("answers 402 when unpaid", async () => {
    const s = await serve();
    try {
      const res = await fetch(s.url);
      expect(res.status).toBe(402);
      expect(((await res.json()) as { accepts: { extra: { pactwright: unknown } }[] }).accepts[0]!.extra.pactwright).toBeTruthy();
    } finally { await s.close(); }
  });

  it("serves paid output with a signed delivery receipt", async () => {
    const s = await serve();
    try {
      const res = await fetch(s.url, { headers: { "payment-signature": payment, "x-pactwright-nonce": "1" } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("hello");
      const parsed = parseDeliveryHeader(res.headers.get(DELIVERY_HEADER)!);
      expect(parsed!.bodySha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
      expect(res.headers.get("payment-response")).toBeTruthy();
    } finally { await s.close(); }
  });

  it("refuses invalid payments and terminal pacts", async () => {
    const bad = await serve(false);
    try {
      expect((await fetch(bad.url, { headers: { "payment-signature": payment, "x-pactwright-nonce": "2" } })).status).toBe(402);
    } finally { await bad.close(); }
    const s = await serve();
    try {
      const headers = { "payment-signature": payment, "x-pactwright-nonce": "3" };
      expect((await fetch(s.url, { headers })).status).toBe(200);
      expect((await fetch(s.url, { headers })).status).toBe(409);
      expect((s.fac.settle as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    } finally { await s.close(); }
  });

  it("fails closed when configuration is missing", () => {
    expect(() => createNodeHttpPactwrightHandler(options, () => {}, { sellerAddress: "" })).toThrow(SellerConfigError);
  });
});
