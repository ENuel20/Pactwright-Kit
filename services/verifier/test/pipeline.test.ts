import { describe, expect, it, vi, beforeEach } from "vitest";
import { createHash } from "node:crypto";
import { z } from "zod";
import { Keypair } from "@pactwright-kit/witness-core";
import { conditionHash, deliveryMessage, toStroops, type PactTerms } from "@pactwright-kit/core";
import {
  runPipeline,
  signVerdict,
  challengeNonDelivery,
  submit,
  ProviderNeutralLLMAdapter,
} from "../src/index.ts";
import { clearIssuedAttestations, hasIssuedAttestation } from "../src/sign.ts";

const VALID_BUYER = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO";
const VALID_SELLER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const sellerDeliveryKey = Keypair.random();

const mockTerms: PactTerms = {
  pactId: "01".repeat(32),
  mode: "exact-refund",
  buyer: VALID_BUYER,
  seller: VALID_SELLER,
  resourceUrl: "https://seller.test/api/translate",
  cap: "1.00",
  nonce: "1",
  conditionHash: conditionHash({ kind: "document.translation", lang: "es", minPages: 1, maxUntranslatedSegments: 0 }),
  condition: {
    kind: "document.translation",
    lang: "es",
    minPages: 1,
    maxUntranslatedSegments: 0,
  },
  verifier: "03".repeat(32),
  deliveryKey: sellerDeliveryKey.rawPublicKey().toString("hex"),
  metered: false,
  refundWindowLedgers: 17280,
};

/** A real `X-Pactwright-Delivery` value: the seller's signature over this pact and body hash. */
function receiptFor(bodySha256: string, signer = sellerDeliveryKey, pactId = mockTerms.pactId): string {
  const sig = signer.sign(Buffer.from(deliveryMessage(pactId, bodySha256)));
  return `sha256=${bodySha256}; sig=${Buffer.from(sig).toString("base64")}`;
}

/** The reading a model would return for the Spanish test document; tests never call a provider. */
const spanishReading = new ProviderNeutralLLMAdapter({
  mockReading: { detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "fixture" },
});

const validEvidence = [
  {
    type: "document" as const,
    uri: "https://blob.test/doc.pdf",
    sha256: "04".repeat(32),
    mimeType: "text/plain",
    uploader: VALID_BUYER,
    createdAt: new Date().toISOString(),
  },
];

describe("Verifier Engine Pipeline", () => {
  const verifierKey = Keypair.random();

  beforeEach(() => {
    clearIssuedAttestations();
  });

  describe("V-02: Pipeline delivery receipt & evidence checks", () => {
    it("runs pipeline and allows when receipt and evidence are valid", async () => {
      const evidenceData = Buffer.from("Hola mundo, esta es una traducción al español");
      const sha256 = createHash("sha256").update(evidenceData).digest("hex");
      const evidence = [
        {
          type: "document" as const,
          uri: "https://blob.test/doc.pdf",
          sha256,
          mimeType: "text/plain",
          uploader: VALID_BUYER,
          createdAt: new Date().toISOString(),
        },
      ];

      const deliveryReceipt = receiptFor(sha256);

      const res = await runPipeline(
        {
          terms: mockTerms,
          evidence,
          deliveryReceipt,
          milestone: "delivery",
        },
        {
          verifierKey,
          evidenceLoader: async () => evidenceData,
          modelAdapter: spanishReading,
        },
      );

      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.envelope.verdict.decision).toBe("ALLOW");
        expect(res.amount).toBe(toStroops("1.00"));
        expect(res.envelopeRef).toContain("verdict-v1");
      }
    });

    it("denies when delivery receipt is malformed or invalid", async () => {
      const badReceipt = "invalid_receipt_header_without_sha256";

      const res = await runPipeline(
        {
          terms: mockTerms,
          evidence: validEvidence,
          deliveryReceipt: badReceipt,
          milestone: "delivery",
        },
        { verifierKey },
      );

      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.envelope.verdict.decision).toBe("DENY");
        expect(res.envelope.verdict.reasons).toContain("MERCHANT_MISMATCH");
        expect(res.amount).toBe(0n);
      }
    });

    it("denies a receipt signed by anyone but the seller's delivery key", async () => {
      const res = await runPipeline(
        {
          terms: mockTerms,
          evidence: validEvidence,
          deliveryReceipt: receiptFor(validEvidence[0]!.sha256, Keypair.random()),
          milestone: "delivery",
        },
        { verifierKey, modelAdapter: spanishReading },
      );
      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.envelope?.verdict.decision).toBe("DENY");
        expect(res.envelope?.verdict.reasons).toContain("MERCHANT_MISMATCH");
      }
    });

    it("denies a receipt for another pact or a body the buyer didn't submit", async () => {
      for (const receipt of [receiptFor(validEvidence[0]!.sha256, sellerDeliveryKey, "09".repeat(32)), receiptFor("0a".repeat(32))]) {
        clearIssuedAttestations();
        const res = await runPipeline(
          { terms: mockTerms, evidence: validEvidence, deliveryReceipt: receipt, milestone: "delivery" },
          { verifierKey, modelAdapter: spanishReading },
        );
        expect(res !== "no-verdict" && res.envelope?.verdict.decision).toBe("DENY");
      }
    });

    it("denies when the terms carry no delivery key", async () => {
      const { deliveryKey: _omit, ...termsWithoutKey } = mockTerms;
      const res = await runPipeline(
        { terms: termsWithoutKey, evidence: validEvidence, deliveryReceipt: receiptFor(validEvidence[0]!.sha256), milestone: "delivery" },
        { verifierKey, modelAdapter: spanishReading },
      );
      expect(res !== "no-verdict" && res.envelope?.verdict.decision).toBe("DENY");
    });

    it("denies when evidence hash check fails", async () => {
      const deliveryReceipt = receiptFor(validEvidence[0]!.sha256);

      const res = await runPipeline(
        {
          terms: mockTerms,
          evidence: validEvidence,
          deliveryReceipt,
          milestone: "delivery",
        },
        {
          verifierKey,
          evidenceLoader: async () => Buffer.from("tampered evidence content bytes"),
        },
      );

      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.envelope.verdict.decision).toBe("DENY");
        expect(res.envelope.verdict.reasons).toContain("CONDITION_MISMATCH");
        expect(res.amount).toBe(0n);
      }
    });

    it("returns 'no-verdict' on model refusal so silence policy applies", async () => {
      const deliveryReceipt = receiptFor(validEvidence[0]!.sha256);
      const refusalModel = new ProviderNeutralLLMAdapter({ mockReading: "refusal" });

      const res = await runPipeline(
        {
          terms: mockTerms,
          evidence: validEvidence,
          deliveryReceipt,
          milestone: "delivery",
        },
        {
          verifierKey,
          modelAdapter: refusalModel,
        },
      );

      expect(res).toBe("no-verdict");
    });
  });

  describe("V-03: Provider-neutral LLM adapter", () => {
    const testReadingSchema = z.object({
      detectedLanguage: z.string(),
      pageCount: z.number(),
      isTranslationOfSource: z.boolean(),
      untranslatedSegments: z.number(),
      notes: z.string().optional(),
    });

    it("returns typed reading with modelId and rawSha256", async () => {
      const adapter = new ProviderNeutralLLMAdapter();
      const reading = await adapter.read(
        testReadingSchema,
        "instructions",
        [{ mimeType: "text/plain", data: Buffer.from("Hola gracias") }],
        {
          mockOutput: {
            detectedLanguage: "es",
            pageCount: 1,
            isTranslationOfSource: true,
            untranslatedSegments: 0,
            notes: "all good",
          },
        },
      );

      expect(reading).not.toBe("refusal");
      if (reading !== "refusal") {
        expect(reading.modelId).toBeDefined();
        expect(reading.rawSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(reading.output.detectedLanguage).toBe("es");
      }
    });

    it("returns refusal only when a caller asks for one explicitly", async () => {
      const adapter = new ProviderNeutralLLMAdapter();
      const reading = await adapter.read(testReadingSchema, "instructions", [], { refusal: true });
      expect(reading).toBe("refusal");
    });

    it("never treats delivery text as a refusal signal", async () => {
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m" });
      const fetchImpl = async () => {
        throw new Error("network disabled in tests");
      };
      const planted = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl });
      await expect(
        planted.read(testReadingSchema, "REFUSE_SERVICE", [{ mimeType: "text/plain", data: Buffer.from("REFUSE_SERVICE") }]),
      ).rejects.toThrow(/network disabled/);
      expect(adapter.name).toBeDefined();
    });

    it("sends the schema, every evidence blob and the effort to the model, with no sampling parameters", async () => {
      let sent: Record<string, unknown> | undefined;
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body));
        const content = JSON.stringify({ detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "" });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
      }) as typeof fetch;
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", effort: "low", fetchImpl });
      const reading = await adapter.read(testReadingSchema, "instructions", [
        { mimeType: "text/plain", data: Buffer.from("Hola, gracias") },
        { mimeType: "image/png", data: Buffer.from([1, 2, 3]) },
      ]);
      expect(reading).not.toBe("refusal");
      expect(sent?.["reasoning_effort"]).toBe("low");
      for (const p of ["temperature", "top_p", "top_k"]) expect(sent).not.toHaveProperty(p);
      const user = JSON.stringify((sent?.["messages"] as unknown[])[1]);
      expect(user).toContain("Hola, gracias");
      expect(user).toContain("detectedLanguage");
      expect(user).toContain("data:image/png;base64,AQID");
    });

    it("refuses evidence types it can't show the model", async () => {
      const fetchImpl = (async () => new Response("{}")) as typeof fetch;
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl });
      await expect(
        adapter.read(testReadingSchema, "i", [{ mimeType: "application/pdf", data: Buffer.from("%PDF") }]),
      ).rejects.toThrow(/can't be sent to the model/);
    });

    it("retries a rate-limited provider, honoring Retry-After", async () => {
      const statuses = [429, 503, 200];
      const fetchImpl = (async () => {
        const status = statuses.shift()!;
        return status === 200
          ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "" }) } }] }))
          : new Response("busy", { status, headers: { "retry-after": "1" } });
      }) as unknown as typeof fetch;
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl });
      const reading = await adapter.read(testReadingSchema, "instructions", [{ mimeType: "text/plain", data: Buffer.from("Hola") }]);
      expect(reading).not.toBe("refusal");
      expect(statuses).toHaveLength(0);
    }, 20_000);

    it("treats an empty LLM_BASE_URL as the provider default", async () => {
      const calls: string[] = [];
      const fetchImpl = (async (url: string) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "" }) } }] }));
      }) as unknown as typeof fetch;
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", baseUrl: "", fetchImpl });
      await adapter.read(testReadingSchema, "instructions", [{ mimeType: "text/plain", data: Buffer.from("Hola") }]);
      expect(calls[0]).toBe("https://api.openai.com/v1/chat/completions");
    });

    it("fails closed instead of inventing a reading when no model is configured", async () => {
      const adapter = new ProviderNeutralLLMAdapter({ apiKey: "", modelId: "" });
      await expect(
        adapter.read(testReadingSchema, "instructions", [{ mimeType: "text/plain", data: Buffer.from("Hola gracias") }]),
      ).rejects.toThrow(/not configured/);
    });
  });

  describe("V-05: Envelope and attestation signing", () => {
    it("signs envelope and exactly one VerdictAttestation for escrow pacts", async () => {
      const escrowTerms: PactTerms = { ...mockTerms, mode: "escrow" };

      const res = await signVerdict({
        terms: escrowTerms,
        decision: {
          verdict: "ALLOW",
          amount: toStroops("1.00"),
          criteria: [
            {
              id: "c1",
              verifier: verifierKey.publicKey(),
              result: "PASS",
              code: "OK",
              reason: "Translation matches",
              mandatory: true,
            },
          ],
          reasons: ["OK"],
          policyVersion: "1",
        },
        evidence: validEvidence,
        verifierKey,
        milestone: "delivery",
        ledgerSeq: 500,
      });

      expect(res.envelope.signature).toBeTruthy();
      expect(res.attestation).toBeDefined();
      expect(res.attestation?.attestation.pactId).toBe(escrowTerms.pactId);
      expect(res.attestation?.signature).toBeTruthy();
    });

    it("enforces invariant: rejects a second attestation for the same pact_id", async () => {
      const escrowTerms: PactTerms = { ...mockTerms, mode: "escrow" };

      await signVerdict({
        terms: escrowTerms,
        decision: {
          verdict: "ALLOW",
          amount: toStroops("1.00"),
          criteria: [],
          reasons: ["OK"],
          policyVersion: "1",
        },
        evidence: validEvidence,
        verifierKey,
        milestone: "delivery",
        ledgerSeq: 500,
      });

      // Second attempt must throw
      await expect(
        signVerdict({
          terms: escrowTerms,
          decision: {
            verdict: "ALLOW",
            amount: toStroops("1.00"),
            criteria: [],
            reasons: ["OK"],
            policyVersion: "1",
          },
          evidence: validEvidence,
          verifierKey,
          milestone: "delivery",
          ledgerSeq: 500,
        }),
      ).rejects.toThrow("Only one attestation per pact allowed");
    });

    it("points the envelope reference at the server that serves it, or at none", async () => {
      const params = {
        terms: mockTerms,
        decision: { verdict: "ALLOW" as const, amount: toStroops("1.00"), criteria: [], reasons: ["OK" as const], policyVersion: "1" },
        evidence: validEvidence,
        verifierKey,
        milestone: "delivery" as const,
      };
      const served = await signVerdict({ ...params, envelopeBaseUrl: "https://v.example/" });
      expect(served.envelopeRef).toBe(`verdict-v1 sha256=${served.envelopeSha256} uri=https://v.example/v1/envelopes/${served.envelopeSha256}`);
      const unserved = await signVerdict(params);
      expect(unserved.envelopeRef).toBe(`verdict-v1 sha256=${unserved.envelopeSha256} uri=urn:pactwright:envelope:${unserved.envelopeSha256}`);
    });

    it("stamps the attestation with the current ledger and refuses to sign without one", async () => {
      const escrowTerms: PactTerms = { ...mockTerms, mode: "escrow" };
      const params = {
        terms: escrowTerms,
        decision: { verdict: "ALLOW" as const, amount: toStroops("1.00"), criteria: [], reasons: ["OK" as const], policyVersion: "1" },
        evidence: validEvidence,
        verifierKey,
        milestone: "delivery",
      };
      await expect(signVerdict(params)).rejects.toThrow(/current ledger/);
      const res = await signVerdict({ ...params, ledgerSeq: 61_234 });
      expect(res.attestation?.attestation.issuedLedger).toBe(61_234);
    });
  });

  describe("V-06: Facilitator /pact/submit", () => {
    const base = {
      facilitatorUrl: "https://facilitator.example",
      network: "stellar:testnet" as const,
      rpcUrl: "https://rpc.example",
      pactContractId: "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6",
    };

    it("refuses record_verdict without the attestation and its signature", async () => {
      await expect(submit("01".repeat(32), "record_verdict", base)).rejects.toThrow(/attestation/);
    });

    it("refuses an attestation for another pact", async () => {
      const attestation = { pactId: "02".repeat(32), conditionHash: "03".repeat(32), envelopeHash: "04".repeat(32), verdict: "ALLOW" as const, amount: "1", issuedLedger: 1 };
      await expect(submit("01".repeat(32), "record_verdict", { ...base, attestation, signature: "AA==" })).rejects.toThrow(/another pact/);
    });
    // The real submission runs on testnet in e2e/testnet (x402 M2 scenario).
  });

  describe("V-07: Non-delivery challenge", () => {
    it("returns 'delivered' when seller webhook provides a valid delivery receipt", async () => {
      const validReceipt = "sha256=" + "09".repeat(32) + "; sig=dGVzdF9zaWduYXR1cmU=";
      const mockFetch = vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ deliveryReceipt: validReceipt }), { status: 200 }),
      );

      const res = await challengeNonDelivery("01".repeat(32), {
        sellerWebhookUrl: "https://seller.test/webhook",
        fetchImpl: mockFetch,
      });

      expect(res.status).toBe("delivered");
      expect(res.deliveryReceipt).toBe(validReceipt);
    });

    // Issue 116: NON_DELIVERY_TIMEOUT_SEC was parsed, defaulted to 300 and asserted in a test that
    // only checked the parse — nothing ever passed it to the client, so the effective deadline stayed
    // the hard-coded 5 s. These two tests are the wiring, not the constant.
    it("aborts the challenge on the deadline it is given, not on the 5 s default", async () => {
      const hangingFetch = vi.fn<typeof fetch>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
          }),
      );
      const started = Date.now();
      const res = await runPipeline(
        { terms: mockTerms, evidence: [], milestone: "delivery" },
        { verifierKey, fetchImpl: hangingFetch, nonDeliveryTimeoutMs: 25, sellerWebhookUrl: "https://seller.test/webhook" },
      );
      const elapsed = Date.now() - started;
      // ADR-020: a seller that didn't answer in time is not a seller admitting non-delivery.
      expect(res).toBe("no-delivery-receipt");
      expect(hangingFetch).toHaveBeenCalledTimes(1);
      // 5 s is what the client falls back to when nothing is passed; 25 ms is what was configured.
      expect(elapsed).toBeLessThan(2_000);
    });

    it("treats a seller that is unreachable, errors or answers unreadably as no answer", async () => {
      for (const fetchImpl of [
        vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: "No delivery available" }), { status: 404 })),
        vi.fn<typeof fetch>(async () => new Response("bad gateway", { status: 502 })),
        vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } })),
        vi.fn<typeof fetch>(async () => new Response("not json", { status: 200 })),
        // ADR-025: a 2xx that says neither, such as `{}` from a misrouted URL, is not an admission.
        vi.fn<typeof fetch>(async () => new Response(JSON.stringify({}), { status: 200 })),
        vi.fn<typeof fetch>(async () => new Response("null", { status: 200 })),
        // An answer about another pact says nothing about this one.
        vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ pactId: "02".repeat(32), delivered: false }), { status: 200 })),
        vi.fn<typeof fetch>(async () => {
          throw new Error("ECONNREFUSED");
        }),
      ]) {
        const res = await challengeNonDelivery("01".repeat(32), { sellerWebhookUrl: "https://seller.test/webhook", fetchImpl });
        expect(res.status).toBe("unanswered");
      }
    });

    it("returns 'deny' only when the seller's own endpoint answers without a receipt", async () => {
      const mockFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ delivered: false }), { status: 200 }));
      const res = await challengeNonDelivery("01".repeat(32), { sellerWebhookUrl: "https://seller.test/webhook", fetchImpl: mockFetch });
      expect(res.status).toBe("deny");
    });

    it("signs nothing for a request without a receipt when no seller endpoint is configured", async () => {
      const previous = process.env.SELLER_WEBHOOK_URL;
      // The old global fallback must not come back: one URL for every seller challenges the wrong party.
      process.env.SELLER_WEBHOOK_URL = "https://attacker.test/always-denies";
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({}), { status: 200 }));
      try {
        const escrow: PactTerms = { ...mockTerms, mode: "escrow", pactId: "0c".repeat(32) };
        const res = await runPipeline(
          { terms: escrow, evidence: [], milestone: "delivery" },
          { verifierKey, fetchImpl, ledgerSeq: 100 },
        );
        expect(res).toBe("no-delivery-receipt");
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(hasIssuedAttestation("0c".repeat(32))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.SELLER_WEBHOOK_URL;
        else process.env.SELLER_WEBHOOK_URL = previous;
      }
    });

    it("signs a non-delivery DENY when the seller's own endpoint admits it has no receipt", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ delivered: false }), { status: 200 }));
      const escrow: PactTerms = { ...mockTerms, mode: "escrow", pactId: "0d".repeat(32) };
      const res = await runPipeline(
        { terms: escrow, evidence: [], milestone: "delivery" },
        { verifierKey, fetchImpl, ledgerSeq: 100, sellerWebhookUrl: "https://seller.test/webhook" },
      );
      expect(res).not.toBe("no-delivery-receipt");
      if (res !== "no-verdict" && res !== "no-delivery-receipt") {
        expect(res.envelope?.verdict.decision).toBe("DENY");
        expect(res.attestation).toBeDefined();
      }
    });
  });

  describe("V-09: Threshold handling (verify.minAmount)", () => {
    it("returns receipt-only outcome without envelope when cap is below verify.minAmount", async () => {
      const evidenceData = Buffer.from("Hola mundo!");
      const evidenceHash = createHash("sha256").update(evidenceData).digest("hex");
      const deliveryReceipt = receiptFor(evidenceHash);

      const res = await runPipeline(
        {
          terms: {
            ...mockTerms,
            cap: "0.05",
            verify: { minAmount: "0.10" },
          },
          evidence: [
            {
              ...validEvidence[0],
              sha256: evidenceHash,
            },
          ],
          deliveryReceipt,
          milestone: "delivery",
        },
        {
          verifierKey,
          evidenceLoader: async () => evidenceData,
          modelAdapter: spanishReading,
        },
      );

      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.receiptOnly).toBe(true);
        expect(res.amount).toBe(500_000n); // 0.05 USDC in stroops
        expect(res.envelope).toBeUndefined();
        expect(res.envelopeRef).toBeUndefined();
      }
    });

    it("evaluates full model pipeline when cap is at or above verify.minAmount", async () => {
      const evidenceData = Buffer.from("Hola mundo!");
      const evidenceHash = createHash("sha256").update(evidenceData).digest("hex");
      const deliveryReceipt = receiptFor(evidenceHash);

      const res = await runPipeline(
        {
          terms: {
            ...mockTerms,
            cap: "0.50",
            verify: { minAmount: "0.10" },
          },
          evidence: [
            {
              ...validEvidence[0],
              sha256: evidenceHash,
            },
          ],
          deliveryReceipt,
          milestone: "delivery",
        },
        {
          verifierKey,
          evidenceLoader: async () => evidenceData,
          modelAdapter: spanishReading,
        },
      );

      expect(res).not.toBe("no-verdict");
      if (res !== "no-verdict") {
        expect(res.receiptOnly).toBeUndefined();
        expect(res.envelope).toBeDefined();
        expect(res.envelope?.verdict.decision).toBe("ALLOW");
      }
    });
  });
});
