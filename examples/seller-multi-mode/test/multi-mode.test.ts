import http from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Keypair,
  conditionHash,
  pactBindingContract,
  pactId as derivePactId,
  usageMessage,
} from "@pactwright-kit/core";
import {
  DELIVERY_HEADER,
  clearTerminalPacts,
  createMeterHook,
} from "@pactwright-kit/seller";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import {
  M0_PING_PRICE,
  M2_TRANSLATE_PRICE,
  METERED_STREAM_CAP,
  VERIFY_MIN_AMOUNT,
  createMultiModeApp,
  shouldInvokeVerifier,
} from "../src/index.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PACT_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const sellerAddress = Keypair.random().publicKey();
const buyerKeypair = Keypair.random();
const buyerAddress = buyerKeypair.publicKey();

interface MockResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

function requestApp(
  app: http.RequestListener,
  method: string,
  path: string,
  options?: { headers?: Record<string, string>; body?: unknown },
): Promise<MockResponse> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        return reject(new Error("Unable to bind test server"));
      }
      const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
      const headers: Record<string, string> = {
        ...(payload ? { "content-type": "application/json" } : {}),
        ...(options?.headers ?? {}),
      };
      const req = http.request(
        `http://127.0.0.1:${addr.port}${path}`,
        { method, headers },
        (res) => {
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => {
            server.close();
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: data ? (JSON.parse(data) as Record<string, unknown>) : {},
            });
          });
        },
      );
      req.on("error", (err) => {
        server.close();
        reject(err);
      });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

function makeStubFacilitator(): FacilitatorClient {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: buyerAddress })),
    settle: vi.fn(async (_payload: PaymentPayload, requirement: PaymentRequirements) => {
      const extraPw = requirement.extra?.pactwright as {
        mode?: string;
        condition?: Record<string, unknown>;
      };
      let extensions: Record<string, unknown> | undefined;
      if (requirement.scheme === "pact" && extraPw?.condition) {
        // Compute expected escrow pactId for nonce 100 / 200 used in tests
        const condHash = conditionHash(extraPw.condition);
        const nonce = extraPw.condition.kind === "document.translation" ? 100n : 200n;
        const binding = pactBindingContract("escrow", { pactContract: PACT_CONTRACT, token: USDC });
        const pid = derivePactId(binding, buyerAddress, sellerAddress, nonce, condHash);
        extensions = { pactwright: { pactId: pid } };
      }
      return {
        success: true,
        transaction: "0b".repeat(32),
        network: "stellar:testnet",
        payer: buyerAddress,
        ...(extensions ? { extensions } : {}),
      };
    }),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
}

const baseConfig = {
  sellerAddress,
  deliverySecret: "05".repeat(32),
  verifierPublicKey: "11".repeat(32),
  verifierUrl: "https://verifier.example",
  usdcSac: USDC,
  pactContractId: PACT_CONTRACT,
  facilitatorUrl: "https://facilitator.example",
};

describe("examples/seller-multi-mode (#249)", () => {
  beforeEach(() => {
    clearTerminalPacts();
  });

  it("advertises trust models clearly on /health (M0 seller-cooperative, M2 & Metered escrowed)", async () => {
    const { app } = createMultiModeApp(baseConfig, { facilitator: makeStubFacilitator() });
    const res = await requestApp(app, "GET", "/health");
    expect(res.status).toBe(200);
    const routes = res.body.routes as Record<string, { mode: string; trustModel: string }>;
    expect(routes["/m0/ping"]).toMatchObject({ mode: "exact-refund", trustModel: "seller-cooperative" });
    expect(routes["/m2/translate"]).toMatchObject({ mode: "escrow", trustModel: "escrowed" });
    expect(routes["/metered/stream"]).toMatchObject({ mode: "escrow", trustModel: "escrowed" });
  });

  it("serves /m0/ping below verify.minAmount as receipt-only without invoking the verifier", async () => {
    expect(shouldInvokeVerifier(M0_PING_PRICE, { minAmount: VERIFY_MIN_AMOUNT })).toBe(false);
    expect(shouldInvokeVerifier(M2_TRANSLATE_PRICE, { minAmount: VERIFY_MIN_AMOUNT })).toBe(true);

    const onVerifierDispatch = vi.fn();
    const { app } = createMultiModeApp(baseConfig, {
      facilitator: makeStubFacilitator(),
      onVerifierDispatch,
    });

    // Unpaid -> 402 advertising M0 exact-refund
    const unpaid = await requestApp(app, "GET", "/m0/ping");
    expect(unpaid.status).toBe(402);
    const accept = (unpaid.body.accepts as Array<Record<string, unknown>>)[0]!;
    expect(accept.scheme).toBe("exact");
    expect((accept.extra as { pactwright: { mode: string; verify: { minAmount: string } } }).pactwright.mode).toBe(
      "exact-refund",
    );
    expect(
      (accept.extra as { pactwright: { verify: { minAmount: string } } }).pactwright.verify.minAmount,
    ).toBe("0.10");

    // Paid -> 200 with signed receipt and NO verifier call
    const payment = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: {
        scheme: "exact",
        network: "stellar:testnet",
        asset: USDC,
        amount: "500000",
        payTo: sellerAddress,
        maxTimeoutSeconds: 60,
        extra: {},
      },
      payload: { transaction: "AAAA" },
    } as PaymentPayload);

    const paid = await requestApp(app, "GET", "/m0/ping", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "1" },
    });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      ok: true,
      pong: true,
      mode: "exact-refund",
      trustModel: "seller-cooperative",
      verification: "receipt-only",
    });
    expect(paid.headers[DELIVERY_HEADER.toLowerCase()]).toMatch(/^sha256=[0-9a-f]{64};\s*sig=[A-Za-z0-9+/=]+$/);
    expect(onVerifierDispatch).not.toHaveBeenCalled();

    // Replay of same pactId fails closed with 409
    const replay = await requestApp(app, "GET", "/m0/ping", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "1" },
    });
    expect(replay.status).toBe(409);
  });

  it("serves /m2/translate as escrowed M2 pact and notifies verifier", async () => {
    const onVerifierDispatch = vi.fn();
    const { app } = createMultiModeApp(baseConfig, {
      facilitator: makeStubFacilitator(),
      onVerifierDispatch,
    });

    const unpaid = await requestApp(app, "POST", "/m2/translate", {
      body: { text: "Hello world", to: "es" },
    });
    expect(unpaid.status).toBe(402);
    const accept = (unpaid.body.accepts as Array<Record<string, unknown>>)[0]!;
    expect(accept.scheme).toBe("pact");
    const pw = (accept.extra as { pactwright: Record<string, unknown> }).pactwright;
    expect(pw.mode).toBe("escrow");
    expect(pw.pactContract).toBe(PACT_CONTRACT);

    const payment = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: {
        scheme: "pact",
        network: "stellar:testnet",
        asset: USDC,
        amount: "5000000",
        payTo: sellerAddress,
        maxTimeoutSeconds: 60,
        extra: {},
      },
      payload: { transaction: "BBBB" },
    } as PaymentPayload);

    const paid = await requestApp(app, "POST", "/m2/translate", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "100" },
      body: { text: "Hello world", to: "es" },
    });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      mode: "escrow",
      trustModel: "escrowed",
      verification: "verifier-eligible",
      translated: "Hola mundo",
    });
    expect(paid.headers[DELIVERY_HEADER.toLowerCase()]).toMatch(/^sha256=[0-9a-f]{64};\s*sig=[A-Za-z0-9+/=]+$/);
    expect(onVerifierDispatch).toHaveBeenCalledTimes(1);
    expect(onVerifierDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ route: "/m2/translate", price: M2_TRANSLATE_PRICE }),
    );
  });

  it("opens /metered/stream escrowed session, verifies buyer vouchers, and closes meter offline", async () => {
    const closeFetch: typeof fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ success: true, tx_hash: "cc".repeat(32) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const meterHook = createMeterHook({
      facilitatorUrl: "https://facilitator.example",
      fetchImpl: closeFetch,
    });
    const { app } = createMultiModeApp(baseConfig, {
      facilitator: makeStubFacilitator(),
      meterHook,
    });

    // Unpaid -> 402 advertising escrowed meter terms
    const unpaid = await requestApp(app, "POST", "/metered/stream");
    expect(unpaid.status).toBe(402);
    const accept = (unpaid.body.accepts as Array<Record<string, unknown>>)[0]!;
    expect(accept.scheme).toBe("pact");
    const pw = (accept.extra as { pactwright: { mode: string; meter?: { unit: string; unitPrice: string } } })
      .pactwright;
    expect(pw.mode).toBe("escrow");
    expect(pw.meter).toEqual({ unit: "minute", unitPrice: "0.10" });

    // Paid -> open metered stream
    const payment = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted: {
        scheme: "pact",
        network: "stellar:testnet",
        asset: USDC,
        amount: "20000000",
        payTo: sellerAddress,
        maxTimeoutSeconds: 60,
        extra: {},
      },
      payload: { transaction: "CCCC" },
    } as PaymentPayload);

    const opened = await requestApp(app, "POST", "/metered/stream", {
      headers: { "payment-signature": payment, "x-pactwright-nonce": "200" },
    });
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({
      mode: "escrow",
      trustModel: "escrowed",
      streamStatus: "open",
      cap: METERED_STREAM_CAP,
    });
    const pactId = String(opened.body.pactId);
    expect(pactId).toMatch(/^[0-9a-f]{64}$/);

    // Submit valid signed usage voucher for 3 minutes
    const sig3 = buyerKeypair.sign(Buffer.from(usageMessage({ pactId, units: 3 }))).toString("base64");
    const voucherRes = await requestApp(app, "POST", "/metered/stream/voucher", {
      body: { pactId, buyer: buyerAddress, units: 3, signature: sig3 },
    });
    expect(voucherRes.status).toBe(200);
    expect(voucherRes.body).toMatchObject({ ok: true, units: 3, trustModel: "escrowed" });

    // Close meter against latest voucher
    const closeRes = await requestApp(app, "POST", "/metered/stream/close", {
      body: { pactId },
    });
    expect(closeRes.status).toBe(200);
    expect(closeRes.body).toMatchObject({
      closed: true,
      pactId,
      units: 3,
      txHash: "cc".repeat(32),
      trustModel: "escrowed",
    });
  });

  it("fails closed on missing pactContractId, invalid inputs, bad voucher signatures, and non-increasing units", async () => {
    // Missing PACT_CONTRACT_ID fails closed at app creation
    const { pactContractId: _omitted, ...withoutContract } = baseConfig;
    void _omitted;
    expect(() => createMultiModeApp(withoutContract, { facilitator: makeStubFacilitator() })).toThrow(
      "PACT_CONTRACT_ID",
    );

    const { app } = createMultiModeApp(baseConfig, { facilitator: makeStubFacilitator() });

    // Invalid /m2/translate inputs fail closed with 400 before charging
    const emptyText = await requestApp(app, "POST", "/m2/translate", { body: { text: "   ", to: "es" } });
    expect(emptyText.status).toBe(400);

    const badLang = await requestApp(app, "POST", "/m2/translate", { body: { text: "Hi", to: "INVALID!" } });
    expect(badLang.status).toBe(400);

    // Malformed payment header on /m0/ping fails closed with 402
    const badPayment = await requestApp(app, "GET", "/m0/ping", {
      headers: { "payment-signature": "not-valid-base64-json", "x-pactwright-nonce": "5" },
    });
    expect(badPayment.status).toBe(402);

    // Invalid voucher inputs fail closed with 400
    const pactId = "aa".repeat(32);
    expect(
      (await requestApp(app, "POST", "/metered/stream/voucher", {
        body: { pactId: "short", buyer: buyerAddress, units: 1, signature: "abc" },
      })).status,
    ).toBe(400);

    expect(
      (await requestApp(app, "POST", "/metered/stream/voucher", {
        body: { pactId, buyer: "not-a-g-address", units: 1, signature: "abc" },
      })).status,
    ).toBe(400);

    expect(
      (await requestApp(app, "POST", "/metered/stream/voucher", {
        body: { pactId, buyer: buyerAddress, units: 0, signature: "abc" },
      })).status,
    ).toBe(400);

    // Forged voucher signature rejected
    const otherKey = Keypair.random();
    const forgedSig = otherKey.sign(Buffer.from(usageMessage({ pactId, units: 2 }))).toString("base64");
    const forgedRes = await requestApp(app, "POST", "/metered/stream/voucher", {
      body: { pactId, buyer: buyerAddress, units: 2, signature: forgedSig },
    });
    expect(forgedRes.status).toBe(400);

    // Valid voucher 2 followed by non-increasing voucher 2 rejected
    const validSig2 = buyerKeypair.sign(Buffer.from(usageMessage({ pactId, units: 2 }))).toString("base64");
    expect(
      (await requestApp(app, "POST", "/metered/stream/voucher", {
        body: { pactId, buyer: buyerAddress, units: 2, signature: validSig2 },
      })).status,
    ).toBe(200);
    const nonIncreasing = await requestApp(app, "POST", "/metered/stream/voucher", {
      body: { pactId, buyer: buyerAddress, units: 2, signature: validSig2 },
    });
    expect(nonIncreasing.status).toBe(400);

    // Closing unknown pact fails closed with 400
    const unknownClose = await requestApp(app, "POST", "/metered/stream/close", {
      body: { pactId: "ff".repeat(32) },
    });
    expect(unknownClose.status).toBe(400);
  });
});
