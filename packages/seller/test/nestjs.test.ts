import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Keypair } from "@pactwright-kit/core";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import {
  PactwrightDeliveryInterceptor,
  PactwrightGuard,
  PactwrightHttpException,
  nestResultBytes,
  type NestExecutionContextLike,
  type NestRequestLike,
  type NestResponseLike,
} from "../src/nestjs.ts";
import { DELIVERY_HEADER, parseDeliveryHeader } from "../src/delivery.ts";
import { clearTerminalPacts, SellerConfigError } from "../src/index.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const config = {
  sellerAddress: seller,
  deliverySecret: "0a".repeat(32),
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
    settle: vi.fn(async () => ({ success: true, transaction: "ef".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
}
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);
function ctx(headers: Record<string, string> = {}): { context: NestExecutionContextLike; request: NestRequestLike; response: NestResponseLike; headersOut: Record<string, string> } {
  const request: NestRequestLike = { url: "/api/data", method: "GET", headers };
  const headersOut: Record<string, string> = {};
  const response: NestResponseLike = { statusCode: 200, setHeader: (name, value) => { headersOut[name] = value; } };
  return {
    context: { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) },
    request,
    response,
    headersOut,
  };
}
const paidHeaders = { "payment-signature": payment, "x-pactwright-nonce": "21" };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("PactwrightGuard and PactwrightDeliveryInterceptor", () => {
  it("throws a 402 PactwrightHttpException with full accepts[].extra.pactwright when payment is missing", async () => {
    clearTerminalPacts();
    const guard = new PactwrightGuard({ route: options, config, facilitator: facilitator() });
    const { context } = ctx();
    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 402 });
    try {
      await guard.canActivate(context);
    } catch (err) {
      expect(err).toBeInstanceOf(PactwrightHttpException);
      const body = (err as PactwrightHttpException).body as { x402Version: number; accepts: Array<{ extra: { pactwright: unknown } }> };
      expect(body.x402Version).toBe(2);
      expect(body.accepts[0]!.extra.pactwright).toBeTruthy();
    }
  });

  it("allows paid requests and signs exact serialized response bytes", async () => {
    clearTerminalPacts();
    const guard = new PactwrightGuard({ route: options, config, facilitator: facilitator() });
    const interceptor = new PactwrightDeliveryInterceptor();
    const { context, headersOut } = ctx({ ...paidHeaders });
    await expect(guard.canActivate(context)).resolves.toBe(true);
    const payload = { ok: true, text: "olá" };
    const result = await interceptor.intercept(context, { handle: () => payload });
    expect(result).toBe(payload);
    const receipt = headersOut[DELIVERY_HEADER];
    expect(parseDeliveryHeader(receipt!)!.bodySha256).toBe(sha(Buffer.from(JSON.stringify(payload), "utf8")));
    expect(parseDeliveryHeader(receipt!)!.bodySha256).toBe(sha(nestResultBytes(payload)));
  });

  it("works with string and binary results and refuses invalid payments/duplicates", async () => {
    clearTerminalPacts();
    const guard = new PactwrightGuard({ route: options, config, facilitator: facilitator() });
    const interceptor = new PactwrightDeliveryInterceptor();
    const invalid = ctx({ "payment-signature": payment, "x-pactwright-nonce": "22" });
    await expect(guard.canActivate(invalid.context)).resolves.toBe(true);
    const binary = new Uint8Array([1, 2, 3, 250]);
    await interceptor.intercept(invalid.context, { handle: () => binary });
    expect(parseDeliveryHeader(invalid.headersOut[DELIVERY_HEADER]!)!.bodySha256).toBe(sha(Buffer.from(binary)));
    await expect(guard.canActivate(invalid.context)).rejects.toMatchObject({ status: 409 });

    const rejectedGuard = new PactwrightGuard({ route: options, config, facilitator: facilitator(false) });
    await expect(rejectedGuard.canActivate(ctx({ ...paidHeaders }).context)).rejects.toMatchObject({ status: 402 });
    expect(() => new PactwrightGuard({ route: options, config: { sellerAddress: "" } })).not.toThrow();
    await expect(new PactwrightGuard({ route: options, config: { sellerAddress: "" } }).canActivate(ctx().context)).rejects.toThrow(SellerConfigError);
  });
});
