/**
 * Express vs Hono behavioral parity conformance suite (#247, P9-08).
 * Runs the identical scenario matrix through both `pact()` (Express over real loopback HTTP)
 * and `pactHono()` (Hono), asserting identical HTTP statuses, 402 JSON structures,
 * delivery ledger records, and verified `X-Pactwright-Delivery` headers.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { Hono } from "hono";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  Keypair,
  conditionHash,
  pactBindingContract,
  pactId as derivePactId,
} from "@pactwright-kit/core";
import {
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { clearTerminalPacts, markPactTerminal, pact } from "../src/express.ts";
import { pactHono } from "../src/hono.ts";
import { MemoryDeliveryLedger } from "../src/challenge.ts";
import { DELIVERY_HEADER } from "../src/delivery.ts";
import { verifyOutgoingDeliveryReceipt } from "../src/verify-delivery.ts";
import type { PactRouteOptions, SellerConfig } from "../src/pact.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PACT_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const REFUND_VAULT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";
const SELLER = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const DELIVERY_SEED = "09".repeat(32);
const DELIVERY_PUBKEY = Keypair.fromRawEd25519Seed(Buffer.from(DELIVERY_SEED, "hex"))
  .rawPublicKey()
  .toString("hex");
const VERIFIER_PUBKEY = "22".repeat(32);

const CONDITION = { kind: "document.translation", lang: "pt", minPages: 1 };
const COND_HASH = conditionHash(CONDITION);

const M0_ROUTE: PactRouteOptions<unknown> = {
  mode: "exact-refund",
  price: "0.25",
  asset: "USDC",
  condition: () => CONDITION,
  refundWindowLedgers: 100,
};

const M2_ROUTE: PactRouteOptions<unknown> = {
  mode: "escrow",
  price: "1.00",
  asset: "USDC",
  condition: () => CONDITION,
  silence: "refund",
  deadlines: { verdictLedgers: 120, settleLedgers: 720 },
  refundWindowLedgers: 0,
};

function makeSellerConfig(ledger: MemoryDeliveryLedger): SellerConfig {
  return {
    sellerAddress: SELLER,
    deliverySecret: DELIVERY_SEED,
    verifierPublicKey: VERIFIER_PUBKEY,
    verifierUrl: "https://verifier.example",
    usdcSac: USDC,
    pactContractId: PACT_CONTRACT,
    refundVaultId: REFUND_VAULT,
    facilitatorUrl: "https://facilitator.example",
    deliveryLedger: ledger,
  };
}

function makePaymentHeader(scheme: "exact" | "pact", amount: string): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: {
      scheme,
      network: "stellar:testnet",
      asset: USDC,
      amount,
      payTo: SELLER,
      maxTimeoutSeconds: 60,
      extra: {},
    },
    payload: { transaction: "AAAA" },
  } as PaymentPayload);
}

function expectedPactId(mode: "exact-refund" | "escrow", nonce: bigint): string {
  const binding = pactBindingContract(mode, { pactContract: PACT_CONTRACT, token: USDC });
  return derivePactId(binding, BUYER, SELLER, nonce, COND_HASH);
}

interface MockFacilitatorOptions {
  valid?: boolean;
  invalidReason?: string;
  settleSuccess?: boolean;
  settleErrorReason?: string;
  settlePactId?: string;
}

function makeFacilitator(opts: MockFacilitatorOptions = {}) {
  const {
    valid = true,
    invalidReason = "invalid_signature",
    settleSuccess = true,
    settleErrorReason = "settle_failed",
    settlePactId,
  } = opts;
  return {
    verify: vi.fn(async () =>
      valid ? { isValid: true, payer: BUYER } : { isValid: false, invalidReason },
    ),
    settle: vi.fn(async () => ({
      success: settleSuccess,
      ...(settleSuccess ? {} : { errorReason: settleErrorReason }),
      transaction: "cd".repeat(32),
      network: "stellar:testnet",
      payer: BUYER,
      ...(settlePactId !== undefined
        ? { extensions: { pactwright: { pactId: settlePactId } } }
        : {}),
    })),
    getSupported: vi.fn(),
  };
}

interface NormalizedResponse {
  status: number;
  bodyBytes: Uint8Array;
  bodyText: string;
  headers: Record<string, string>;
}

const activeServers: http.Server[] = [];

async function startExpressServer(app: express.Express): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  activeServers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

async function callExpress(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<NormalizedResponse> {
  const res = await fetch(`${baseUrl}${path}`, { headers });
  const bodyBytes = new Uint8Array(await res.arrayBuffer());
  const outHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    outHeaders[k.toLowerCase()] = v;
  });
  return {
    status: res.status,
    bodyBytes,
    bodyText: Buffer.from(bodyBytes).toString("utf8"),
    headers: outHeaders,
  };
}

async function callHono(
  app: Hono,
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<NormalizedResponse> {
  const res = await app.request(`${baseUrl}${path}`, { headers });
  const bodyBytes = new Uint8Array(await res.arrayBuffer());
  const outHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    outHeaders[k.toLowerCase()] = v;
  });
  return {
    status: res.status,
    bodyBytes,
    bodyText: Buffer.from(bodyBytes).toString("utf8"),
    headers: outHeaders,
  };
}

interface ParityHarness {
  baseUrl: string;
  expressFac: ReturnType<typeof makeFacilitator>;
  honoFac: ReturnType<typeof makeFacilitator>;
  expressLedger: MemoryDeliveryLedger;
  honoLedger: MemoryDeliveryLedger;
  runPair(
    path: string,
    headers?: Record<string, string>,
    opts?: { resetTerminalBetween?: boolean },
  ): Promise<{ expressRes: NormalizedResponse; honoRes: NormalizedResponse }>;
}

async function createParityHarness(
  route: PactRouteOptions<unknown>,
  facOpts: MockFacilitatorOptions = {},
  configureRoutes?: (ex: express.Express, ho: Hono, mwPath: string) => void,
): Promise<ParityHarness> {
  const expressLedger = new MemoryDeliveryLedger();
  const honoLedger = new MemoryDeliveryLedger();
  const expressFac = makeFacilitator(facOpts);
  const honoFac = makeFacilitator(facOpts);

  const ex = express();
  const ho = new Hono();
  const mwPath = "/api/item";

  ex.use(mwPath, pact(route, makeSellerConfig(expressLedger), expressFac as unknown as FacilitatorClient));
  ho.use(mwPath, pactHono(route, makeSellerConfig(honoLedger), honoFac as unknown as FacilitatorClient));

  if (configureRoutes) {
    configureRoutes(ex, ho, mwPath);
  } else {
    ex.get(mwPath, (_req, res) => {
      res.json({ ok: true, mode: route.mode });
    });
    ho.get(mwPath, (c) => c.json({ ok: true, mode: route.mode }));
  }

  const { baseUrl } = await startExpressServer(ex);

  return {
    baseUrl,
    expressFac,
    honoFac,
    expressLedger,
    honoLedger,
    async runPair(path, headers = {}, opts = {}) {
      if (opts.resetTerminalBetween !== false) clearTerminalPacts();
      const expressRes = await callExpress(baseUrl, path, headers);
      if (opts.resetTerminalBetween !== false) clearTerminalPacts();
      const honoRes = await callHono(ho, baseUrl, path, headers);
      return { expressRes, honoRes };
    },
  };
}

afterEach(async () => {
  clearTerminalPacts();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

describe("Express vs Hono middleware parity (#247)", () => {
  it("matches identically on unpaid 402 responses (both M0 and M2)", async () => {
    for (const route of [M0_ROUTE, M2_ROUTE]) {
      const harness = await createParityHarness(route);
      const { expressRes, honoRes } = await harness.runPair("/api/item");

      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);

      const expressJson = JSON.parse(expressRes.bodyText);
      const honoJson = JSON.parse(honoRes.bodyText);
      expect(expressJson).toEqual(honoJson);

      expect(expressRes.headers["payment-required"]).toBeTruthy();
      expect(honoRes.headers["payment-required"]).toBeTruthy();
      expect(decodePaymentRequiredHeader(expressRes.headers["payment-required"]!)).toEqual(
        decodePaymentRequiredHeader(honoRes.headers["payment-required"]!),
      );
      expect(decodePaymentRequiredHeader(expressRes.headers["payment-required"]!)).toEqual(
        expressJson,
      );

      expect(harness.expressFac.verify).not.toHaveBeenCalled();
      expect(harness.honoFac.verify).not.toHaveBeenCalled();
    }
  });

  it("matches identically on valid M0 exact-refund delivery and signed receipt", async () => {
    const nonce = 101n;
    const pactId = expectedPactId("exact-refund", nonce);
    const harness = await createParityHarness(M0_ROUTE);
    const headers = {
      "PAYMENT-SIGNATURE": makePaymentHeader("exact", "2500000"),
      "X-Pactwright-Nonce": nonce.toString(),
    };

    const { expressRes, honoRes } = await harness.runPair("/api/item", headers);

    expect(expressRes.status).toBe(200);
    expect(honoRes.status).toBe(200);
    expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
    expect(expressRes.headers["x-pactwright-pact"]).toBe(pactId);
    expect(honoRes.headers["x-pactwright-pact"]).toBe(pactId);
    expect(expressRes.headers["payment-response"]).toBeTruthy();
    expect(honoRes.headers["payment-response"]).toBeTruthy();

    const exVerify = verifyOutgoingDeliveryReceipt({
      headers: expressRes.headers,
      pactId,
      body: expressRes.bodyBytes,
      deliveryKey: DELIVERY_PUBKEY,
    });
    const hoVerify = verifyOutgoingDeliveryReceipt({
      headers: honoRes.headers,
      pactId,
      body: honoRes.bodyBytes,
      deliveryKey: DELIVERY_PUBKEY,
    });
    expect(exVerify.valid).toBe(true);
    expect(hoVerify.valid).toBe(true);
    expect(expressRes.headers[DELIVERY_HEADER.toLowerCase()]).toBe(
      honoRes.headers[DELIVERY_HEADER.toLowerCase()],
    );
  });

  it("matches identically on valid M2 escrow delivery and signed receipt", async () => {
    const nonce = 202n;
    const pactId = expectedPactId("escrow", nonce);
    const harness = await createParityHarness(M2_ROUTE, { settlePactId: pactId });
    const headers = {
      "PAYMENT-SIGNATURE": makePaymentHeader("pact", "10000000"),
      "X-Pactwright-Nonce": nonce.toString(),
    };

    const { expressRes, honoRes } = await harness.runPair("/api/item", headers);

    expect(expressRes.status).toBe(200);
    expect(honoRes.status).toBe(200);
    expect(expressRes.headers["x-pactwright-pact"]).toBe(pactId);
    expect(honoRes.headers["x-pactwright-pact"]).toBe(pactId);
    expect(expressRes.headers[DELIVERY_HEADER.toLowerCase()]).toBe(
      honoRes.headers[DELIVERY_HEADER.toLowerCase()],
    );

    expect(
      verifyOutgoingDeliveryReceipt({
        headers: expressRes.headers,
        pactId,
        body: expressRes.bodyBytes,
        deliveryKey: DELIVERY_PUBKEY,
      }).valid,
    ).toBe(true);
    expect(
      verifyOutgoingDeliveryReceipt({
        headers: honoRes.headers,
        pactId,
        body: honoRes.bodyBytes,
        deliveryKey: DELIVERY_PUBKEY,
      }).valid,
    ).toBe(true);
  });

  it("matches identically on terminal pact refusal (HTTP 409, no second settle)", async () => {
    const nonce = 303n;
    const pactId = expectedPactId("exact-refund", nonce);
    const harness = await createParityHarness(M0_ROUTE);
    const headers = {
      "PAYMENT-SIGNATURE": makePaymentHeader("exact", "2500000"),
      "X-Pactwright-Nonce": nonce.toString(),
    };

    clearTerminalPacts();
    markPactTerminal(pactId);

    const { expressRes, honoRes } = await harness.runPair("/api/item", headers, {
      resetTerminalBetween: false,
    });

    expect(expressRes.status).toBe(409);
    expect(honoRes.status).toBe(409);
    expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
    expect(JSON.parse(expressRes.bodyText)).toEqual({
      error: `pact ${pactId} was already served`,
    });
    expect(harness.expressFac.settle).not.toHaveBeenCalled();
    expect(harness.honoFac.settle).not.toHaveBeenCalled();
  });

  it("matches identically on handler 500 (omits delivery header and records non-delivery admission)", async () => {
    const nonce = 404n;
    const pactId = expectedPactId("exact-refund", nonce);
    const harness = await createParityHarness(M0_ROUTE, {}, (ex, ho, mwPath) => {
      ex.get(mwPath, (_req, res) => {
        res.status(500).json({ error: "downstream_failure" });
      });
      ho.get(mwPath, (c) => c.json({ error: "downstream_failure" }, 500));
    });
    const headers = {
      "PAYMENT-SIGNATURE": makePaymentHeader("exact", "2500000"),
      "X-Pactwright-Nonce": nonce.toString(),
    };

    const { expressRes, honoRes } = await harness.runPair("/api/item", headers);

    expect(expressRes.status).toBe(500);
    expect(honoRes.status).toBe(500);
    expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
    expect(expressRes.headers[DELIVERY_HEADER.toLowerCase()]).toBeUndefined();
    expect(honoRes.headers[DELIVERY_HEADER.toLowerCase()]).toBeUndefined();

    const exRecord = harness.expressLedger.lookup(pactId);
    const hoRecord = harness.honoLedger.lookup(pactId);
    expect(exRecord?.kind).toBe("not-delivered");
    expect(hoRecord?.kind).toBe("not-delivered");
    if (exRecord?.kind === "not-delivered") expect(exRecord.status).toBe(500);
    if (hoRecord?.kind === "not-delivered") expect(hoRecord.status).toBe(500);
  });

  it("matches identically on binary, empty 200, and UTF-8 multibyte JSON response bodies", async () => {
    const binaryPayload = Uint8Array.from([0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff]);
    const utf8Payload = {
      translated: "Olá mundo — 日本語テスト 🚀",
      price: "€0.25",
    };

    const cases: Array<{
      name: string;
      nonce: bigint;
      configure: (ex: express.Express, ho: Hono, mwPath: string) => void;
      expectedBytes: Uint8Array;
    }> = [
      {
        name: "binary body",
        nonce: 501n,
        configure: (ex, ho, mwPath) => {
          ex.get(mwPath, (_req, res) => {
            res.status(200).type("application/octet-stream").send(Buffer.from(binaryPayload));
          });
          ho.get(mwPath, (c) =>
            c.body(binaryPayload, 200, { "Content-Type": "application/octet-stream" }),
          );
        },
        expectedBytes: binaryPayload,
      },
      {
        name: "empty 200 body",
        nonce: 502n,
        configure: (ex, ho, mwPath) => {
          ex.get(mwPath, (_req, res) => {
            res.status(200).end();
          });
          ho.get(mwPath, (c) => c.body(null, 200));
        },
        expectedBytes: new Uint8Array(0),
      },
      {
        name: "UTF-8 multibyte JSON body",
        nonce: 503n,
        configure: (ex, ho, mwPath) => {
          ex.get(mwPath, (_req, res) => {
            res.status(200).json(utf8Payload);
          });
          ho.get(mwPath, (c) => c.json(utf8Payload, 200));
        },
        expectedBytes: new Uint8Array(Buffer.from(JSON.stringify(utf8Payload), "utf8")),
      },
    ];

    for (const tc of cases) {
      const pactId = expectedPactId("exact-refund", tc.nonce);
      const harness = await createParityHarness(M0_ROUTE, {}, tc.configure);
      const headers = {
        "PAYMENT-SIGNATURE": makePaymentHeader("exact", "2500000"),
        "X-Pactwright-Nonce": tc.nonce.toString(),
      };

      const { expressRes, honoRes } = await harness.runPair("/api/item", headers);

      expect(expressRes.status, tc.name).toBe(200);
      expect(honoRes.status, tc.name).toBe(200);
      expect(Buffer.from(expressRes.bodyBytes).equals(Buffer.from(tc.expectedBytes)), tc.name).toBe(
        true,
      );
      expect(Buffer.from(honoRes.bodyBytes).equals(Buffer.from(tc.expectedBytes)), tc.name).toBe(
        true,
      );
      expect(expressRes.headers[DELIVERY_HEADER.toLowerCase()], tc.name).toBe(
        honoRes.headers[DELIVERY_HEADER.toLowerCase()],
      );

      const exCheck = verifyOutgoingDeliveryReceipt({
        headers: expressRes.headers,
        pactId,
        body: expressRes.bodyBytes,
        deliveryKey: DELIVERY_PUBKEY,
      });
      const hoCheck = verifyOutgoingDeliveryReceipt({
        headers: honoRes.headers,
        pactId,
        body: honoRes.bodyBytes,
        deliveryKey: DELIVERY_PUBKEY,
      });
      expect(exCheck.valid, tc.name).toBe(true);
      expect(hoCheck.valid, tc.name).toBe(true);
    }
  });

  it("fails closed identically on invalid inputs (malformed payment, missing nonce, wrong scheme, rejected payment, M2 pactId mismatch)", async () => {
    const validM0Payment = makePaymentHeader("exact", "2500000");

    // 1. Malformed payment header
    {
      const harness = await createParityHarness(M0_ROUTE);
      const { expressRes, honoRes } = await harness.runPair("/api/item", {
        "PAYMENT-SIGNATURE": "!!!not-base64-json!!!",
        "X-Pactwright-Nonce": "1",
      });
      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);
      expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
      expect(JSON.parse(expressRes.bodyText).error).toBe("malformed payment header");
    }

    // 2. Missing or non-numeric nonce
    {
      const harness = await createParityHarness(M0_ROUTE);
      const { expressRes, honoRes } = await harness.runPair("/api/item", {
        "PAYMENT-SIGNATURE": validM0Payment,
        "X-Pactwright-Nonce": "abc",
      });
      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);
      expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
      expect(JSON.parse(expressRes.bodyText).error).toBe("missing x-pactwright-nonce");
    }

    // 3. Scheme mismatch (sending exact payment to escrow route)
    {
      const harness = await createParityHarness(M2_ROUTE);
      const { expressRes, honoRes } = await harness.runPair("/api/item", {
        "PAYMENT-SIGNATURE": validM0Payment,
        "X-Pactwright-Nonce": "7",
      });
      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);
      expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
      expect(JSON.parse(expressRes.bodyText).error).toBe("payment does not match an accepted scheme");
    }

    // 4. Facilitator rejects payment
    {
      const handlerCalled = vi.fn();
      const harness = await createParityHarness(
        M0_ROUTE,
        { valid: false, invalidReason: "insufficient_funds" },
        (ex, ho, mwPath) => {
          ex.get(mwPath, (_req, res) => {
            handlerCalled();
            res.json({ ok: true });
          });
          ho.get(mwPath, (c) => {
            handlerCalled();
            return c.json({ ok: true });
          });
        },
      );
      const { expressRes, honoRes } = await harness.runPair("/api/item", {
        "PAYMENT-SIGNATURE": validM0Payment,
        "X-Pactwright-Nonce": "8",
      });
      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);
      expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
      expect(JSON.parse(expressRes.bodyText).error).toBe("insufficient_funds");
      expect(handlerCalled).not.toHaveBeenCalled();
    }

    // 5. M2 settled pactId mismatch
    {
      const harness = await createParityHarness(M2_ROUTE, { settlePactId: "ff".repeat(32) });
      const { expressRes, honoRes } = await harness.runPair("/api/item", {
        "PAYMENT-SIGNATURE": makePaymentHeader("pact", "10000000"),
        "X-Pactwright-Nonce": "9",
      });
      expect(expressRes.status).toBe(402);
      expect(honoRes.status).toBe(402);
      expect(JSON.parse(expressRes.bodyText)).toEqual(JSON.parse(honoRes.bodyText));
      expect(JSON.parse(expressRes.bodyText).error).toBe(
        "settled pact does not match the request's nonce",
      );
    }
  });
});
