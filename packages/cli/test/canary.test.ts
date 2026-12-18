/**
 * K-27: the canary's whole loop in-process. The real demo seller app answers the real `buy()`, the
 * delivered bytes go to an in-memory evidence store, and the real verifier app and pipeline judge them
 * against the demo's json.schema condition. Only the payment signature and facilitator are stubbed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { createPactwright } from "@pactwright-kit/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@pactwright-kit/adapters";
import { Keypair as WKeypair } from "@pactwright-kit/core";
import { clearTerminalPacts } from "@pactwright-kit/seller";
import { createDemoSeller } from "../../../services/demo-seller/src/app.ts";
import { createApp, MemoryVerdictStore, runPipeline } from "../../../services/verifier/src/index.ts";
import { clearIssuedAttestations } from "../../../services/verifier/src/sign.ts";
import { readOffer } from "../src/commands/demo.ts";
import { canaryEnv, reportToStudio, runCanary, type CanaryDeps } from "../src/commands/canary.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SELLER_URL = "https://demo.test/fortune";

function world() {
  clearTerminalPacts();
  clearIssuedAttestations();
  const seller = Keypair.random().publicKey();
  const agentKey = Keypair.random();
  const verifierKey = WKeypair.random();
  const facilitator = {
    verify: vi.fn(async () => ({ isValid: true, payer: agentKey.publicKey() })),
    settle: vi.fn(async () => ({ success: true, transaction: "cd".repeat(32), network: "stellar:testnet", payer: agentKey.publicKey() })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
  const shop = createDemoSeller({
    config: { sellerAddress: seller, deliverySecret: "05".repeat(32), verifierPublicKey: verifierKey.rawPublicKey().toString("hex"), verifierUrl: "https://verifier.test", usdcSac: USDC, facilitatorUrl: "https://f.test" },
    facilitator,
  });
  const evidence = new Map<string, Uint8Array>();
  const verifierApp = createApp({
    verifierKey,
    store: new MemoryVerdictStore(),
    checkTerms: async () => [],
    pipeline: (input) =>
      runPipeline(input, {
        verifierKey,
        envelopeBaseUrl: "https://verifier.test",
        evidenceLoader: async (item) => {
          const bytes = evidence.get(item.uri);
          if (!bytes) throw new Error(`no evidence at ${item.uri}`);
          return bytes;
        },
      }),
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const { origin, pathname, search } = new URL(String(input));
    if (origin === "https://demo.test") {
      return shop.request(pathname + search, init as RequestInit);
    }
    if (origin !== "https://verifier.test") throw new Error(`unexpected host ${origin}`);
    return verifierApp.request(pathname + search, init as RequestInit);
  };
  const payment = {
    pay: async () => ({
      headers: {
        "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
          x402Version: 2,
          accepted: { scheme: "exact", network: "stellar:testnet", asset: USDC, amount: "100000", payTo: seller, maxTimeoutSeconds: 60, extra: {} },
          payload: { transaction: "AAAA" },
        } as PaymentPayload),
      },
    }),
  };
  const verifier = new VerifierWitness({ verifierUrl: "https://verifier.test", fetchImpl });
  const sweep = vi.fn(async () => {});
  let t = 0;
  const deps: CanaryDeps = {
    now: () => new Date(Date.UTC(2026, 11, 3, 12, 0, 0) + (t += 250)),
    readOffer: (url) => readOffer(url, fetchImpl),
    buy: (offer, url) =>
      createPactwright({
        network: { network: "testnet", passphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.test", usdcSac: USDC, receiptAnchor: "", facilitatorUrl: "" },
        wallet: new WalletKeypair(agentKey.secret()),
        verifierUrl: "https://verifier.test",
        payment,
        fetchImpl,
        adapters: { discovery: new DiscoveryBazaar({ listings: [] }), reputation: new ReputationIdentity(), gate: new GateManual({ maxAutoApproveAmount: "0.05" }), verifier },
      }).buy(
        { resourceUrl: url, seller: offer.requirement.payTo, mode: offer.mode, price: offer.price, verifier: offer.verifier, refundWindowLedgers: offer.refundWindowLedgers, score: 1 },
        { condition: offer.condition, idempotencyKey: `t_${Math.random()}`, fetchImpl },
      ),
    publishEvidence: async (bytes, sha) => {
      const uri = `https://bucket.test/${sha}`;
      evidence.set(uri, bytes);
      return uri;
    },
    requestVerdict: (pact, item) => verifier.requestVerdict({ terms: pact.terms, evidence: [item], ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}) }),
    sweep,
  };
  return { deps, evidence, sweep };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("runCanary", () => {
  it("buys, verifies the receipt, publishes the bytes, gets a signed ALLOW and sweeps", async () => {
    const { deps, evidence, sweep } = world();
    const r = await runCanary(SELLER_URL, deps);
    expect(r).toMatchObject({ ok: true, receiptVerified: true, verdict: "ALLOW", swept: true, paymentTx: "cd".repeat(32), startedAt: "2026-12-03T12:00:00.250Z" });
    expect(r.failedAt).toBeUndefined();
    expect(r.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(r.envelopeRef).toMatch(/^verdict-v1 sha256=/);
    expect(evidence.size).toBe(1);
    expect(r.durationMs).toBeGreaterThan(0);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("names the step that failed and stops there", async () => {
    const { deps, sweep } = world();
    const r = await runCanary(SELLER_URL, { ...deps, publishEvidence: () => Promise.reject(new Error("HTTP 403")) });
    expect(r).toMatchObject({ ok: false, failedAt: "evidence", error: "HTTP 403", receiptVerified: true });
    expect(r.verdict).toBeUndefined();
    expect(sweep).not.toHaveBeenCalled();
  });

  it("fails at verdict when the verifier signs nothing, and when it denies", async () => {
    const a = world();
    const none = await runCanary(SELLER_URL, { ...a.deps, requestVerdict: async () => { throw new (await import("@pactwright-kit/adapters")).NoVerdictError("model_refusal"); } });
    expect(none).toMatchObject({ ok: false, failedAt: "verdict", error: "no verdict: model_refusal" });
    const b = world();
    const deny = await runCanary(SELLER_URL, { ...b.deps, requestVerdict: async () => ({ verdict: "DENY", amount: "0", envelopeRef: "verdict-v1 sha256=" + "aa".repeat(32) }) });
    expect(deny).toMatchObject({ ok: false, failedAt: "verdict", verdict: "DENY" });
  });

  it("fails at offer when the seller is not a pact route, and at buy when payment fails", async () => {
    const { deps } = world();
    expect(await runCanary("https://demo.test/", deps)).toMatchObject({ ok: false, failedAt: "offer" });
    expect(await runCanary(SELLER_URL, { ...deps, buy: () => Promise.reject(new Error("Buy failed with HTTP 502")) })).toMatchObject({ ok: false, failedAt: "buy" });
  });

  it("does not fail a working pact because the sweep failed", async () => {
    const { deps } = world();
    const r = await runCanary(SELLER_URL, { ...deps, sweep: () => Promise.reject(new Error("tx_bad_seq")) });
    expect(r).toMatchObject({ ok: true, swept: false, sweepError: "tx_bad_seq" });
  });
});

describe("configuration and reporting", () => {
  it("lists every missing setting", () => {
    expect(canaryEnv({})).toEqual(["CANARY_BUYER_SECRET is not set", "GITHUB_TOKEN is not set (it publishes the delivered bytes as evidence)"]);
    const cfg = canaryEnv({ CANARY_BUYER_SECRET: "S", GITHUB_TOKEN: "t" });
    expect(cfg).toMatchObject({ evidenceBaseUrl: "https://raw.githubusercontent.com/Pactwright/pactwright-evidence/main/", verifierUrl: "https://pactwright-verifier.vercel.app" });
  });

  it("posts the result to Studio with the cron secret, and says when it could not", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 201 }));
    const result = { ok: true, sellerUrl: SELLER_URL, receiptVerified: true, startedAt: "t", durationMs: 1 };
    expect(await reportToStudio(result, "https://studio.test/", "s3cret", fetchImpl)).toBeNull();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://studio.test/api/ops/canary");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
    expect(await reportToStudio(result, "https://studio.test", "x", async () => new Response("", { status: 401 }))).toBe("Studio answered HTTP 401");
  });
});
