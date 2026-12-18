import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { conditionHash, deliveryMessage, type PactTerms } from "@pactwright-kit/core";
import { challengeNonDelivery } from "../src/non-delivery.ts";
import { runPipeline } from "../src/pipeline.ts";
import { clearIssuedAttestations } from "../src/sign.ts";

const pactId = "ab".repeat(32);
const sellerKey = Keypair.random();
const wrongKey = Keypair.random();
const url = "https://seller.example.test/challenge";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetchOnce = (res: Response | Error) => vi.fn(async () => { if (res instanceof Error) throw res; return res; });

const terms: PactTerms = {
  pactId, mode: "exact-refund", buyer: Keypair.random().publicKey(), seller: sellerKey.publicKey(),
  resourceUrl: "https://seller.example.test/x", cap: "1.00", nonce: "1",
  conditionHash: conditionHash({ kind: "document.translation", lang: "es", minPages: 1 }),
  condition: { kind: "document.translation", lang: "es", minPages: 1 },
  verifier: "03".repeat(32), deliveryKey: sellerKey.rawPublicKey().toString("hex"),
  metered: false, refundWindowLedgers: 0,
};
const evidence = [{ type: "document", uri: "https://blob.test/x", sha256: "04".repeat(32), mimeType: "text/plain", uploader: terms.buyer, createdAt: new Date().toISOString() }];
const receipt = (bodySha: string, signer = sellerKey) => `sha256=${bodySha}; sig=${Buffer.from(signer.sign(Buffer.from(deliveryMessage(pactId, bodySha)))).toString("base64")}`;

describe("non-delivery adversarial (ADR-020)", () => {
  it("treats a 200 with a valid receipt as delivered, blocking DENY", async () => {
    const r = receipt(evidence[0]!.sha256);
    const res = await challengeNonDelivery(pactId, { sellerWebhookUrl: url, fetchImpl: fetchOnce(json({ pactId, deliveryReceipt: r })) as unknown as typeof fetch });
    expect(res).toEqual({ status: "delivered", deliveryReceipt: r });
  });

  it("allows DENY only on an explicit delivered:false from the seller's endpoint", async () => {
    const res = await challengeNonDelivery(pactId, { sellerWebhookUrl: url, fetchImpl: fetchOnce(json({ pactId, delivered: false })) as unknown as typeof fetch });
    expect(res).toEqual({ status: "deny", reason: "seller_says_it_did_not_deliver" });
    const empty = await challengeNonDelivery(pactId, { sellerWebhookUrl: url, fetchImpl: fetchOnce(json({ pactId })) as unknown as typeof fetch });
    expect(empty.status).toBe("unanswered");
  });

  it("returns unanswered on 500, 503 and timeout, so the silence policy applies", async () => {
    for (const status of [500, 503]) {
      const res = await challengeNonDelivery(pactId, { sellerWebhookUrl: url, fetchImpl: fetchOnce(json({}, status)) as unknown as typeof fetch });
      expect(res).toMatchObject({ status: "unanswered", reason: `seller_responded_http_${status}` });
    }
    const slow = vi.fn((_u: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    const timed = await challengeNonDelivery(pactId, { sellerWebhookUrl: url, fetchImpl: slow as unknown as typeof fetch, timeoutMs: 5 });
    expect(timed.status).toBe("unanswered");
    expect(timed.reason).toMatch(/timeout|abort/i);
  });

  it("returns unanswered when the seller has no trusted webhook", async () => {
    const fetchImpl = vi.fn();
    const res = await challengeNonDelivery(pactId, { fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(res).toEqual({ status: "unanswered", reason: "no_seller_endpoint" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a receipt signed by the wrong key as invalid and denies without calling the model", async () => {
    clearIssuedAttestations();
    const wrong = receipt(evidence[0]!.sha256, wrongKey);
    const model = { name: "spy", read: vi.fn() };
    const res = await runPipeline(
      { terms, evidence, milestone: "delivery" },
      {
        verifierKey: Keypair.random(),
        modelAdapter: model,
        sellerWebhookUrl: url,
        fetchImpl: fetchOnce(json({ pactId, deliveryReceipt: wrong })) as unknown as typeof fetch,
      },
    );
    expect(res).not.toBe("no-verdict");
    expect(res).not.toBe("no-delivery-receipt");
    if (res !== "no-verdict" && res !== "no-delivery-receipt") {
      expect(res.envelope?.verdict.decision).toBe("DENY");
      expect(res.envelope?.verdict.reasons).toContain("MERCHANT_MISMATCH");
    }
    expect(model.read).not.toHaveBeenCalled();
  });
});
