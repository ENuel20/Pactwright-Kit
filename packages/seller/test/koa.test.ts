import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { createKoaPactwrightMiddleware, type KoaContextLike } from "../src/koa.ts";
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
function ctx(headers: Record<string, string> = {}, url = "/api/data"): KoaContextLike & { headers: Record<string, string> } {
  return {
    request: { url, headers },
    status: 404,
    body: undefined,
    headers: {} as Record<string, string>,
    set(name: string, value: string) {
      (this as unknown as { headers: Record<string, string> }).headers[name.toLowerCase()] = value;
    },
  };
}
function header(c: KoaContextLike, name: string): string | undefined {
  return (c as unknown as { headers: Record<string, string> }).headers[name.toLowerCase()];
}

describe("createKoaPactwrightMiddleware", () => {
  it("answers 402 when no payment is supplied and calls next only after payment", async () => {
    clearTerminalPacts();
    const mw = createKoaPactwrightMiddleware(options, config, facilitator());
    const c = ctx();
    await mw(c, async () => { c.status = 200; c.body = "ok"; });
    expect(c.status).toBe(402);
    expect((c.body as { accepts: unknown[] }).accepts).toHaveLength(1);
    expect(header(c, DELIVERY_HEADER)).toBeUndefined();
  });

  it("signs a string body over its exact bytes", async () => {
    clearTerminalPacts();
    const mw = createKoaPactwrightMiddleware(options, config, facilitator());
    const c = ctx({ "payment-signature": payment, "x-pactwright-nonce": "1" });
    await mw(c, async () => { c.status = 200; c.body = "hello"; });
    expect(c.status).toBe(200);
    const parsed = parseDeliveryHeader(header(c, DELIVERY_HEADER)!);
    expect(parsed).not.toBeNull();
    expect(parsed!.bodySha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  });

  it("signs Buffer, JSON object and empty 204 bodies", async () => {
    clearTerminalPacts();
    const mw = createKoaPactwrightMiddleware(options, config, facilitator());
    for (const [i, body] of [Buffer.from([1, 2, 3]), { ok: true }, undefined].entries()) {
      const c = ctx({ "payment-signature": payment, "x-pactwright-nonce": String(100 + i) });
      await mw(c, async () => { c.status = body === undefined ? 204 : 200; c.body = body; });
      expect(c.status).toBe(body === undefined ? 204 : 200);
      expect(parseDeliveryHeader(header(c, DELIVERY_HEADER)!)).not.toBeNull();
    }
  });

  it("refuses invalid payments and terminal pacts", async () => {
    clearTerminalPacts();
    const invalid = ctx({ "payment-signature": payment, "x-pactwright-nonce": "2" });
    await createKoaPactwrightMiddleware(options, config, facilitator(false))(invalid, async () => { invalid.status = 200; });
    expect(invalid.status).toBe(402);
    const fac = facilitator();
    const mw = createKoaPactwrightMiddleware(options, config, fac);
    const head = { "payment-signature": payment, "x-pactwright-nonce": "3" };
    const first = ctx(head);
    await mw(first, async () => { first.status = 200; first.body = "one"; });
    const second = ctx(head);
    await mw(second, async () => { second.status = 200; second.body = "two"; });
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect((fac.settle as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
  });

  it("fails closed when configuration is missing", () => {
    expect(() => createKoaPactwrightMiddleware(options, { sellerAddress: "" })).toThrow(SellerConfigError);
  });
});
