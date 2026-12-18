/**
 * K-26: pactwright_get_pact and pactwright_dispute with a real agent. get_pact reads through the agent's
 * chain reader; dispute goes through the agent's verdict client to the real verifier app and pipeline.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPactwright, type PactChainReader, type RawPact } from "@pactwright-kit/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@pactwright-kit/adapters";
import { Keypair, conditionHash, deliveryMessage, pactId as derivePactId, type PactTerms } from "@pactwright-kit/core";
import { createApp, MemoryVerdictStore, runPipeline } from "../../../services/verifier/src/index.ts";
import { createServer } from "../src/index.ts";

const buyer = Keypair.random();
const seller = Keypair.random();
const verifierKey = Keypair.random();
const body = new TextEncoder().encode("delivered bytes");
const bodySha = createHash("sha256").update(body).digest("hex");

const condition = { kind: "file.sha256", sha256: "ab".repeat(32) };
const terms: PactTerms = {
  pactId: derivePactId("CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6", buyer.publicKey(), seller.publicKey(), 3n, conditionHash(condition)),
  mode: "escrow",
  buyer: buyer.publicKey(),
  seller: seller.publicKey(),
  resourceUrl: "https://seller.test/file",
  cap: "2.00",
  nonce: "3",
  conditionHash: conditionHash(condition),
  condition,
  verifier: verifierKey.rawPublicKey().toString("hex"),
  deliveryKey: seller.rawPublicKey().toString("hex"),
  metered: false,
  refundWindowLedgers: 17280,
};
const receipt = `sha256=${bodySha}; sig=${Buffer.from(seller.sign(Buffer.from(deliveryMessage(terms.pactId, bodySha)))).toString("base64")}`;

const onChain: RawPact = {
  state: 1,
  buyer: buyer.publicKey(),
  seller: seller.publicKey(),
  cap: 20_000_000n,
  allowedAmount: 0n,
  paidToSeller: 0n,
  returnedToBuyer: 0n,
  openedLedger: 1000,
  verdictDeadline: 1120,
  settleDeadline: 1720,
  silence: 1,
  metered: false,
  verdictRecorded: false,
};

async function connect(chain: PactChainReader) {
  const app = createApp({
    verifierKey,
    store: new MemoryVerdictStore(),
    checkTerms: async () => [],
    pipeline: (input) => runPipeline(input, { verifierKey, evidenceLoader: async () => body, envelopeBaseUrl: "https://verifier.test" }),
  });
  const agent = createPactwright({
    network: { network: "testnet", passphrase: "Test SDF Network ; September 2015", rpcUrl: "https://rpc.test", usdcSac: "C", receiptAnchor: "C", facilitatorUrl: "https://facilitator.test" },
    wallet: new WalletKeypair(buyer.secret()),
    verifierUrl: "https://verifier.test",
    chainReader: chain,
    adapters: {
      discovery: new DiscoveryBazaar({ listings: [] }),
      reputation: new ReputationIdentity(),
      gate: new GateManual({ maxAutoApproveAmount: "10" }),
      verifier: new VerifierWitness({ verifierUrl: "https://verifier.test", fetchImpl: async (u, i) => app.request(String(u).replace("https://verifier.test", ""), i as RequestInit) }),
    },
  });
  const server = createServer({ agent });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: Boolean(res.isError), value: JSON.parse(res.content[0]!.text) };
  };
  return call;
}

const reader = (pact: RawPact | null, ledger: number): PactChainReader => ({ getPact: async () => pact, latestLedger: async () => ledger });

describe("pactwright_get_pact with a real agent", () => {
  it("reports state, amounts in USDC, deadlines, and that release is not open yet", async () => {
    const call = await connect(reader(onChain, 1100));
    const { isError, value } = await call("pactwright_get_pact", { pactId: terms.pactId });
    expect(isError).toBe(false);
    expect(value).toMatchObject({ found: true, state: "funded", cap: "2", silence: "refund", verdictDeadline: 1120, ledger: 1100, release: { now: false } });
    expect(value.release.why).toContain("after ledger 1120");
  });

  it("tells the buyer when release would return the money now", async () => {
    const call = await connect(reader(onChain, 1121));
    const { value } = await call("pactwright_get_pact", { pactId: terms.pactId });
    expect(value.release).toEqual({ now: true, why: expect.stringContaining("silence policy is refund") });
  });

  it("says plainly when the contract has no such pact, and errors when the chain cannot be read", async () => {
    const missing = await (await connect(reader(null, 1100)))("pactwright_get_pact", { pactId: terms.pactId });
    expect(missing.value).toMatchObject({ found: false });
    const down = await (await connect({ getPact: () => Promise.reject(new Error("rpc down")), latestLedger: async () => 1 }))("pactwright_get_pact", { pactId: terms.pactId });
    expect(down.isError).toBe(true);
    expect(down.value.error).toContain("rpc down");
  });
});

describe("pactwright_dispute with a real agent and verifier", () => {
  it("files dispute-1, then dispute-2, each a signed verdict on the delivered bytes", async () => {
    const call = await connect(reader(onChain, 1100));
    const evidence = [{ uri: "https://bucket.test/body", sha256: bodySha, mimeType: "text/plain" }];
    const first = await call("pactwright_dispute", { pactId: terms.pactId, evidence, terms, deliveryReceipt: receipt });
    expect(first.isError).toBe(false);
    // The delivery is not the file the pact named: the verifier denies, and signs it.
    expect(first.value).toMatchObject({ filed: true, milestone: "dispute-1", verdict: "DENY", amount: "0" });
    expect(first.value.envelopeRef).toMatch(/^verdict-v1 sha256=/);
    const second = await call("pactwright_dispute", { pactId: terms.pactId, evidence, terms, deliveryReceipt: receipt });
    expect(second.value.milestone).toBe("dispute-2");
  });

  it("refuses terms for a different pact", async () => {
    const call = await connect(reader(onChain, 1100));
    const res = await call("pactwright_dispute", { pactId: "0e".repeat(32), evidence: [{ uri: "u", sha256: bodySha, mimeType: "text/plain" }], terms });
    expect(res.isError).toBe(true);
    expect(res.value.error).toContain("different pact");
  });
});
