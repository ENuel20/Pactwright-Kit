import { describe, expect, it, vi } from "vitest";
import { Keypair, type VerificationEnvelope } from "@pactwright-kit/witness-core";
import { createApp } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import type { PipelineResult } from "../src/pipeline.ts";

const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6));
const hex = "a".repeat(64);
const G = key.publicKey();
const terms = {
  pactId: hex, mode: "escrow", buyer: G, seller: G, resourceUrl: "https://seller.example/x",
  cap: "1", nonce: "1", conditionHash: hex,
  condition: { kind: "document.translation", lang: "pt", minPages: 1 },
  verifier: hex, metered: false, silence: "refund", verdictDeadline: 10, settleDeadline: 20, refundWindowLedgers: 0,
};
const evidence = [
  { type: "document", uri: "https://e.test/x", sha256: hex, mimeType: "application/pdf", uploader: G, createdAt: "2026-12-01T00:00:00.000Z" },
];

function envelopeFor(milestone: string): VerificationEnvelope {
  return {
    agreementId: hex, milestoneId: milestone, verifier: G, verifierType: "automated_agent", criteria: [], evidence: [],
    proofHash: hex, signature: "c2ln", verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" },
    timestamp: "2026-12-01T00:00:00.000Z", conditionHash: hex,
  } as unknown as VerificationEnvelope;
}

function post(app: ReturnType<typeof createApp>, milestone = "delivery") {
  return app.request("/v1/verdicts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ terms, evidence, milestone }),
  });
}

describe("concurrent duplicate verdict submissions", () => {
  it("deduplicates 5 concurrent requests for the same (pact, milestone) into one pipeline call and one envelope hash", async () => {
    const sha = "b".repeat(64);
    let calls = 0;
    const pipeline = vi.fn(async (): Promise<PipelineResult> => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        envelope: envelopeFor("delivery"),
        envelopeRef: `verdict-v1 sha256=${sha} uri=https://v.example/e/${sha}`,
        amount: 1n,
      };
    });
    const app = createApp({
      verifierKey: key,
      store: new MemoryVerdictStore(),
      checkTerms: async () => [],
      pipeline,
    });

    const responses = await Promise.all(Array.from({ length: 5 }, () => post(app)));
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<{ envelopeRef: string }>));
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(bodies.map((b) => b.envelopeRef)).toEqual(Array(5).fill(`verdict-v1 sha256=${sha} uri=https://v.example/e/${sha}`));
    expect(pipeline).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1);
  });

  it("processes different milestones for the same pact independently", async () => {
    const pipeline = vi.fn(async (input: { milestone: string }): Promise<PipelineResult> => {
      const sha = input.milestone === "delivery" ? "c".repeat(64) : "d".repeat(64);
      return {
        envelope: envelopeFor(input.milestone),
        envelopeRef: `verdict-v1 sha256=${sha} uri=https://v.example/e/${sha}`,
        amount: 1n,
      };
    });
    const app = createApp({
      verifierKey: key,
      store: new MemoryVerdictStore(),
      checkTerms: async () => [],
      pipeline: pipeline as never,
    });
    const [first, second] = await Promise.all([post(app, "delivery"), post(app, "dispute-1")]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(pipeline).toHaveBeenCalledTimes(2);
  });
});
