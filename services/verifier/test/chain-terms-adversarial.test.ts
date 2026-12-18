import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { conditionHash, pactId as derivePactId, toStroops, type PactTerms } from "@pactwright-kit/core";
import { checkTermsAgainstChain, deliveryKeyFromDataValue, type ChainReader, type OnChainPact } from "../src/chain-terms.ts";
import { createApp } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";

const buyer = Keypair.random();
const seller = Keypair.random();
const attacker = Keypair.random();
const verifierKey = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const PACT = "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const condition = { kind: "document.translation", lang: "es", minPages: 4, maxUntranslatedSegments: 0 };
const condHash = conditionHash(condition);
const pactId = derivePactId(PACT, buyer.publicKey(), seller.publicKey(), 7n, condHash);
const honest: PactTerms = {
  pactId, mode: "escrow", buyer: buyer.publicKey(), seller: seller.publicKey(),
  resourceUrl: "https://seller.test/translate", cap: "1.00", nonce: "7", conditionHash: condHash,
  condition, verifier: "03".repeat(32), deliveryKey: seller.rawPublicKey().toString("hex"),
  metered: false, refundWindowLedgers: 0,
};
const onChain: OnChainPact = { buyer: buyer.publicKey(), seller: seller.publicKey(), cap: toStroops("1.00"), conditionHash: condHash, state: 1 };
const evidence = [{ type: "document", uri: "https://blob.test/x", sha256: "04".repeat(32), mimeType: "text/plain", uploader: buyer.publicKey(), createdAt: new Date().toISOString() }];

function reader(pact: OnChainPact | null = onChain, published: string | null = null, fail = false): ChainReader {
  return {
    pactContract: PACT,
    async tokenContract() { if (fail) throw new Error("rpc unavailable"); return USDC; },
    async getPact() { if (fail) throw new Error("rpc unavailable"); return pact; },
    async sellerDeliveryKey() { if (fail) throw new Error("rpc unavailable"); return published; },
  };
}

function appFor(r: ChainReader) {
  const pipeline = vi.fn(async () => ({ amount: 0n }));
  const app = createApp({
    verifierKey,
    store: new MemoryVerdictStore(),
    checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, r),
    pipeline,
  });
  return { app, pipeline };
}
const post = (app: ReturnType<typeof createApp>, terms: PactTerms) =>
  app.request("/v1/verdicts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ terms, evidence }) });

describe("chain-terms adversarial (ADR-019)", () => {
  it("refuses spoofed condition, cap, seller and deliveryKey with 422 and never calls the pipeline", async () => {
    const cases: [string, PactTerms, ChainReader][] = [
      ["condition", { ...honest, condition: { ...condition, minPages: 1 } }, reader()],
      ["cap", { ...honest, cap: "2.00" }, reader()],
      ["seller", { ...honest, seller: attacker.publicKey() }, reader()],
      ["deliveryKey", { ...honest, deliveryKey: buyer.rawPublicKey().toString("hex") }, reader(onChain, attacker.rawPublicKey().toString("hex"))],
    ];
    for (const [name, terms, r] of cases) {
      const { app, pipeline } = appFor(r);
      const res = await post(app, terms);
      expect(res.status, name).toBe(422);
      expect((await res.json()).error, name).toBe("terms_mismatch");
      expect(pipeline, name).not.toHaveBeenCalled();
    }
  });

  it("refuses a missing pact and an already-terminal pact with 422 and zero attestation signing", async () => {
    for (const r of [reader(null), reader({ ...onChain, state: 3 })]) {
      const { app, pipeline } = appFor(r);
      const res = await post(app, honest);
      expect(res.status).toBe(422);
      expect(pipeline).not.toHaveBeenCalled();
    }
  });

  it("returns 503 when the chain read fails and does not sign anything", async () => {
    const { app, pipeline } = appFor(reader(onChain, null, true));
    const res = await post(app, honest);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "chain_unavailable" });
    expect(pipeline).not.toHaveBeenCalled();
  });

  it("accepts only a canonical delivery-key data value", () => {
    const keyBytes = seller.rawPublicKey();
    expect(deliveryKeyFromDataValue(keyBytes)).toBe(Buffer.from(keyBytes).toString("hex"));
    expect(deliveryKeyFromDataValue(Buffer.from(Buffer.from(keyBytes).toString("hex")))).toBe(Buffer.from(keyBytes).toString("hex"));
    expect(deliveryKeyFromDataValue(Buffer.from("not a key"))).toBeNull();
    expect(deliveryKeyFromDataValue(Buffer.alloc(31, 1))).toBeNull();
  });
});
