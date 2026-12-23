/**
 * K-25: a facilitator that throws is answered, not crashed on. Pinned: a rejected payment is a 402, the
 * seller's own bad credentials or an outage is a 502 that says whether anyone was charged, the handler
 * never runs, and Express and Hono answer the same.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { Hono } from "hono";
import { Keypair } from "@stellar/stellar-base";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { pact, clearTerminalPacts } from "../src/express.ts";
import { pactHono } from "../src/hono.ts";
import { classifyFacilitatorError } from "../src/paywall.ts";
import type { PactRouteOptions, SellerConfig } from "../src/pact.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const seller = Keypair.random().publicKey();
const buyer = Keypair.random().publicKey();
const route: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => ({ kind: "http.ok" }), refundWindowLedgers: 100 };
const payment = encodePaymentSignatureHeader({
  x402Version: 2,
  accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "2500000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: "AAAA" },
} as PaymentPayload);

/** The shape the x402 client throws for a non-2xx facilitator answer. */
const httpError = (statusCode: number, fields: Record<string, unknown> = {}) => Object.assign(new Error(`facilitator ${statusCode}`), { statusCode, ...fields });

const ok = { verify: async () => ({ isValid: true, payer: buyer }), settle: async () => ({ success: true, transaction: "ab".repeat(32), network: "stellar:testnet", payer: buyer }) };
const cases: { name: string; verify?: () => Promise<unknown>; settle?: () => Promise<unknown>; status: number; body: Record<string, unknown> }[] = [
  { name: "a payment the facilitator rejects (400)", verify: () => Promise.reject(httpError(400, { isValid: false, invalidReason: "insufficient_funds" })), status: 402, body: { error: "insufficient_funds" } },
  { name: "the seller's own credentials refused (401)", verify: () => Promise.reject(httpError(401, { invalidReason: "missing_auth_header" })), status: 502, body: { error: "payment_not_processed", reason: "missing_auth_header", charged: false } },
  { name: "a facilitator outage at verify", verify: () => Promise.reject(new Error("fetch failed")), status: 502, body: { error: "payment_not_processed", stage: "verify", charged: false } },
  { name: "a settlement the facilitator refused (400)", settle: () => Promise.reject(httpError(400, { success: false, errorReason: "tx_bad_seq" })), status: 402, body: { error: "tx_bad_seq" } },
  { name: "an outage during settle: charge unknown, retry is safe", settle: () => Promise.reject(httpError(504)), status: 502, body: { error: "settlement_unconfirmed", stage: "settle", charged: "unknown" } },
];

function facilitator(c: (typeof cases)[number]) {
  return { verify: vi.fn(c.verify ?? ok.verify), settle: vi.fn(c.settle ?? ok.settle), getSupported: vi.fn() } as unknown as FacilitatorClient & { settle: ReturnType<typeof vi.fn> };
}

const config = (): SellerConfig => ({
  sellerAddress: seller,
  deliverySecret: "01".repeat(32),
  verifierPublicKey: "11".repeat(32),
  verifierUrl: "https://verifier.example",
  usdcSac: USDC,
  facilitatorUrl: "https://facilitator.example",
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  clearTerminalPacts();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe.each(cases)("$name", (c) => {
  it("Hono answers it without running the handler", async () => {
    const handler = vi.fn((ctx) => ctx.json({ served: true }));
    const app = new Hono();
    app.use("/r", pactHono(route, config(), facilitator(c)));
    app.post("/r", handler);
    const res = await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "1" } });
    expect(res.status).toBe(c.status);
    if (c.status === 402) expect(res.headers.get("payment-required")).toBeTruthy();
    expect(await res.json()).toMatchObject(c.body);
    expect(handler).not.toHaveBeenCalled();
  });

  it("Express answers it the same way", async () => {
    const handler = vi.fn((_req, res) => res.json({ served: true }));
    const app = express();
    app.post("/r", pact(route, config(), facilitator(c)), handler);
    const server: Server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/r`, { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "2" } });
      expect(res.status).toBe(c.status);
      expect(await res.json()).toMatchObject(c.body);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

it("does not settle after a verify outage", async () => {
  const fac = facilitator(cases[2]!);
  const app = new Hono();
  app.use("/r", pactHono(route, config(), fac));
  app.post("/r", (ctx) => ctx.json({}));
  await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "3" } });
  expect(fac.settle).not.toHaveBeenCalled();
});

it("classifies by status and body, not by message", () => {
  expect(classifyFacilitatorError(httpError(403))).toEqual({ kind: "unavailable", reason: "facilitator_refused_seller" });
  expect(classifyFacilitatorError(httpError(400))).toEqual({ kind: "unavailable", reason: "facilitator_unreachable" });
  expect(classifyFacilitatorError(httpError(422, { invalidReason: "invalid_signature" }))).toEqual({ kind: "rejected", reason: "invalid_signature" });
  expect(classifyFacilitatorError(undefined)).toEqual({ kind: "unavailable", reason: "facilitator_unreachable" });
});

describe("ADR-026: an exact-refund settlement names its pact", () => {
  it("sends the pact id, nonce and condition hash to settle, and verifies against the route's own terms", async () => {
    const { conditionHash, pactId } = await import("@pactwright-kit/core");
    const verify = vi.fn(ok.verify);
    const settle = vi.fn(ok.settle);
    const app = new Hono();
    app.use("/r", pactHono(route, config(), { verify, settle, getSupported: vi.fn() } as unknown as FacilitatorClient));
    app.post("/r", (c) => c.json({}));
    const res = await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": payment, "X-Pactwright-Nonce": "42" } });
    expect(res.status).toBe(200);
    const sent = (settle.mock.calls[0] as unknown as [unknown, { extra: { pactwright: Record<string, unknown> } }])[1];
    const condHash = conditionHash({ kind: "http.ok" });
    expect(sent.extra.pactwright).toMatchObject({ nonce: "42", conditionHash: condHash, pactId: pactId(USDC, buyer, seller, 42n, condHash), resourceUrl: "http://localhost/r" });
    expect(res.headers.get("x-pactwright-pact")).toBe(sent.extra.pactwright.pactId);
    // Verification is against the 402's own requirement, without the added fields.
    expect((verify.mock.calls[0] as unknown as [unknown, { extra: { pactwright: Record<string, unknown> } }])[1].extra.pactwright.pactId).toBeUndefined();
  });

  it("leaves escrow requirements unchanged", async () => {
    const { settleRequirement } = await import("../src/paywall.ts");
    const escrowReq = { scheme: "pact", extra: { pactwright: { condition: {} } } } as never;
    expect(settleRequirement(escrowReq, "ab".repeat(32), 1n)).toBe(escrowReq);
  });
});
