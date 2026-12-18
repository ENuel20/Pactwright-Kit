import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { withPactwright } from "../src/nextjs.ts";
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
const route = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
const req = (nonce?: string) => new Request("https://shop.example/api/data", {
  headers: { "payment-signature": payment, ...(nonce ? { "x-pactwright-nonce": nonce } : {}) },
});

describe("withPactwright (Next.js App Router)", () => {
  it("emits 402 with accepts[].extra.pactwright", async () => {
    clearTerminalPacts();
    const handler = withPactwright(options, route, config, facilitator());
    const res = await handler(new Request("https://shop.example/api/data"));
    expect(res.status).toBe(402);
    const body = (await res.json()) as { x402Version: number; accepts: { extra: { pactwright: { condition: unknown } } }[] };
    expect(body.x402Version).toBe(2);
    expect(body.accepts[0]!.extra.pactwright.condition).toBeTruthy();
  });

  it("serves paid output and signs exact response body bytes", async () => {
    clearTerminalPacts();
    const handler = withPactwright(options, route, config, facilitator());
    const res = await handler(req("1"));
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(JSON.parse(raw)).toEqual({ ok: true });
    const parsed = parseDeliveryHeader(res.headers.get(DELIVERY_HEADER)!);
    expect(parsed!.bodySha256).toBe("4062edaf750fb8074e7e83e0c9028c94e32468a8b6f1614774328ef045150f93");
    expect(res.headers.get("payment-response")).toBeTruthy();
  });

  it("refuses invalid payments and terminal pacts, and fails closed when config is missing", async () => {
    clearTerminalPacts();
    expect((await withPactwright(options, route, config, facilitator(false))(req("2"))).status).toBe(402);
    const fac = facilitator();
    const handler = withPactwright(options, route, config, fac);
    expect((await handler(req("3"))).status).toBe(200);
    expect((await handler(req("3"))).status).toBe(409);
    expect((fac.settle as ReturnType<typeof vi.fn>)).toHaveBeenCalledOnce();
    expect(() => withPactwright(options, route, { sellerAddress: "" })).toThrow(SellerConfigError);
  });
});
