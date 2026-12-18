import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { conditionHash, deliveryMessage, toStroops, PactTermsSchema, type PactTerms } from "@pactwright-kit/core";
import { runPipeline } from "../src/pipeline.ts";
import { VerdictRequestSchema } from "../src/server.ts";

const sellerKey = Keypair.random();
const buyer = Keypair.random().publicKey();
const condition = { kind: "document.translation", lang: "es", minPages: 1, maxUntranslatedSegments: 0 };
const body = Buffer.from("Hola mundo");
const sha = createHash("sha256").update(body).digest("hex");
const terms: PactTerms = {
  pactId: "ab".repeat(32), mode: "exact-refund", buyer, seller: sellerKey.publicKey(),
  resourceUrl: "https://seller.test/x", cap: "1.00", nonce: "1", conditionHash: conditionHash(condition),
  condition, verifier: "03".repeat(32), deliveryKey: sellerKey.rawPublicKey().toString("hex"),
  metered: false, refundWindowLedgers: 0,
};
const evidence = [{ type: "document", uri: "https://blob.test/x", sha256: sha, mimeType: "text/plain", uploader: buyer, createdAt: new Date().toISOString() }];
const receipt = `sha256=${sha}; sig=${Buffer.from(sellerKey.sign(Buffer.from(deliveryMessage(terms.pactId, sha)))).toString("base64")}`;
const verifierKey = Keypair.random();
const model = { name: "spy", read: vi.fn(async () => ({ output: { detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "" }, modelId: "m", rawSha256: sha })) };

describe("verify.minAmount boundaries", () => {
  it("skips the model and returns receipt-only when cap < minAmount (minAmount - 1 stroop edge)", async () => {
    model.read.mockClear();
    const res = await runPipeline(
      { terms, evidence, deliveryReceipt: receipt, milestone: "delivery", minAmount: "1.0000001" },
      { verifierKey, evidenceLoader: async () => body, modelAdapter: model as never },
    );
    expect(res).not.toBe("no-verdict");
    if (res !== "no-verdict" && res !== "no-delivery-receipt") {
      expect(res.receiptOnly).toBe(true);
      expect(res.amount).toBe(toStroops("1.00"));
    }
    expect(model.read).not.toHaveBeenCalled();
  });

  it("runs the model at cap == minAmount and cap > minAmount", async () => {
    for (const minAmount of ["1", "0.9999999", "0"]) {
      model.read.mockClear();
      const res = await runPipeline(
        { terms, evidence, deliveryReceipt: receipt, milestone: "delivery", minAmount },
        { verifierKey, evidenceLoader: async () => body, modelAdapter: model as never },
      );
      expect(res, minAmount).not.toBe("no-verdict");
      if (res !== "no-verdict" && res !== "no-delivery-receipt") expect(res.receiptOnly, minAmount).toBeUndefined();
      expect(model.read, minAmount).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects a negative minAmount at schema validation", () => {
    expect(PactTermsSchema.safeParse({ ...terms, verify: { minAmount: "-1" } }).success).toBe(false);
    expect(VerdictRequestSchema.safeParse({ terms, evidence, minAmount: "-1" }).success).toBe(false);
    expect(VerdictRequestSchema.safeParse({ terms, evidence, minAmount: "0" }).success).toBe(true);
  });
});
