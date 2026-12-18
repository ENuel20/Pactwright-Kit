import { afterAll, describe, expect, it } from "vitest";
import { Keypair, type VerificationEnvelope } from "@pactwright-kit/witness-core";
import { NotImplementedError } from "@pactwright-kit/core";
import { createApp, currentLedger } from "../src/server.ts";
import { DuplicateVerdictError, MemoryVerdictStore, PostgresVerdictStore, type VerdictStore } from "../src/store.ts";
import { loadVerifierConfig, type VerifierConfigError } from "../src/config.ts";
import { runPipeline, type PipelineResult } from "../src/pipeline.ts";

/** Terms that match the chain; the chain check itself is tested in chain-terms.test.ts. */
const termsMatch = async (): Promise<string[]> => [];

const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const hex = "a".repeat(64);
const G = key.publicKey();
const C = "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGTV3";
const terms = {
  pactId: hex, mode: "escrow", buyer: G, seller: C, resourceUrl: "https://seller.example/x",
  cap: "1", nonce: "1", conditionHash: hex, condition: { kind: "document.translation", lang: "pt", minPages: 1 },
  verifier: hex, metered: false, silence: "refund", verdictDeadline: 10, settleDeadline: 20, refundWindowLedgers: 0,
};
const evidence = [{ type: "document", uri: "s3://bucket/x", sha256: hex, mimeType: "application/pdf", uploader: G, createdAt: "2026-10-28T00:00:00.000Z" }];

function envelopeFor(milestone: string): VerificationEnvelope {
  return { agreementId: hex, milestoneId: milestone, verifier: G, verifierType: "automated_agent", criteria: [], evidence: [],
    proofHash: hex, signature: "c2ln", verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" }, timestamp: "2026-10-28T00:00:00.000Z",
    conditionHash: hex } as unknown as VerificationEnvelope;
}

function fakePipeline(sha: string): () => Promise<PipelineResult> {
  return async () => ({ envelope: envelopeFor("delivery"), envelopeRef: `verdict-v1 sha256=${sha} uri=https://v.example/e/${sha}`, amount: 10_000_000n });
}

const post = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request("/v1/verdicts", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

interface Counters {
  verdictRequests: number;
  verdictFailures: number;
}

async function counters(app: ReturnType<typeof createApp>): Promise<Counters> {
  const res = await app.request("/health");
  const body = (await res.json()) as Counters;
  return { verdictRequests: body.verdictRequests, verdictFailures: body.verdictFailures };
}

describe("verifier HTTP API", () => {
  it("GET /health reports the signing key", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      verifier: G,
      verifierHex: key.rawPublicKey().toString("hex"),
      verdictRequests: 0,
      verdictFailures: 0,
    });
  });

  it("GET /health reports the deployed commit, provider and model without secrets", async () => {
    const previous = process.env.VERCEL_GIT_COMMIT_SHA;
    process.env.VERCEL_GIT_COMMIT_SHA = "abc123";
    try {
      const app = createApp({
        verifierKey: key,
        checkTerms: termsMatch,
        store: new MemoryVerdictStore(),
        provider: "openai",
        model: "gpt-5.1-2025-11-13",
        pipeline: runPipeline,
      });
      const body = (await (await app.request("/health")).json()) as Record<string, unknown>;
      expect(body.commit).toBe("abc123");
      expect(body.provider).toBe("openai");
      expect(body.model).toBe("gpt-5.1-2025-11-13");
      expect(JSON.stringify(body)).not.toContain("apiKey");
    } finally {
      if (previous === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
      else process.env.VERCEL_GIT_COMMIT_SHA = previous;
    }
  });

  it("GET /health says where envelopes are kept", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), storeKind: "memory", pipeline: runPipeline });
    expect(((await (await app.request("/health")).json()) as { store: string }).store).toBe("memory");
  });

  it("POST /v1/verdicts stores the envelope, then rejects a second delivery verdict with 409", async () => {
    const store = new MemoryVerdictStore();
    const sha = "b".repeat(64);
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store, pipeline: fakePipeline(sha) });
    const first = await post(app, { terms, evidence });
    expect(first.status).toBe(201);
    expect((await first.json()).amount).toBe("10000000");

    const second = await post(app, { terms, evidence });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "verdict_exists", envelopeSha256: sha });

    const fetched = await app.request(`/v1/envelopes/${sha}`);
    expect(fetched.status).toBe(200);
  });

  it("a dispute milestone is a separate verdict", async () => {
    const store = new MemoryVerdictStore();
    await store.put(envelopeFor("delivery"), "c".repeat(64));
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store, pipeline: fakePipeline("d".repeat(64)) });
    expect((await post(app, { terms, evidence, milestone: "delivery" })).status).toBe(409);
    expect(await store.find(hex, "dispute-1")).toBeUndefined();
  });

  it("returns 501 naming the roadmap task while the pipeline is a stub", async () => {
    const stubPipeline = () => { throw new NotImplementedError("V-02"); };
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: stubPipeline });
    const res = await post(app, { terms, evidence });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_implemented", roadmapTask: "V-02" });
  });

  it("returns 202 with no verdict when there is no delivery receipt and no seller answer (ADR-020)", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-delivery-receipt" });
    const res = await post(app, { terms, evidence });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ verdict: null, reason: "no_delivery_receipt" });
  });

  it("returns 202 with no verdict on a model refusal", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-verdict" });
    expect((await post(app, { terms, evidence })).status).toBe(202);
  });

  it.each([
    ["missing evidence", { terms }],
    ["bad milestone", { terms, evidence, milestone: "appeal" }],
    ["not JSON", "nope"],
  ])("rejects %s with 400", async (_n, body) => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    expect((await post(app, body)).status).toBe(400);
  });

  it("GET /v1/envelopes validates the hash and returns 404 when unknown", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    expect((await app.request("/v1/envelopes/xyz")).status).toBe(400);
    expect((await app.request(`/v1/envelopes/${"e".repeat(64)}`)).status).toBe(404);
  });
});

/**
 * Issue #146: a page verifies a verdict itself — it reads the signing key from /health and the
 * envelope by hash — so those two reads are cross-origin and the write stays same-origin.
 */
describe("cross-origin reads", () => {
  const origin = "https://buyer.example";
  const acao = (res: Response) => res.headers.get("access-control-allow-origin");
  const build = (store: VerdictStore) =>
    createApp({ verifierKey: key, checkTerms: termsMatch, store, pipeline: runPipeline });

  it("lets another origin read /health", async () => {
    const res = await build(new MemoryVerdictStore()).request("/health", { headers: { origin } });
    expect(res.status).toBe(200);
    expect(acao(res)).toBe("*");
  });

  it("lets another origin read an envelope on every outcome", async () => {
    const store = new MemoryVerdictStore();
    await store.put(envelopeFor("delivery"), "b".repeat(64));
    const app = build(store);
    const found = await app.request(`/v1/envelopes/${"b".repeat(64)}`, { headers: { origin } });
    const malformed = await app.request("/v1/envelopes/xyz", { headers: { origin } });
    const unknown = await app.request(`/v1/envelopes/${"e".repeat(64)}`, { headers: { origin } });
    expect([found.status, malformed.status, unknown.status]).toEqual([200, 400, 404]);
    expect([acao(found), acao(malformed), acao(unknown)]).toEqual(["*", "*", "*"]);
  });

  it("answers a preflight for both reads without an OPTIONS route", async () => {
    const app = build(new MemoryVerdictStore());
    for (const path of ["/health", `/v1/envelopes/${"b".repeat(64)}`]) {
      const res = await app.request(path, { method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" } });
      expect(res.status).toBe(204);
      expect(acao(res)).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toBe("GET,HEAD");
    }
  });

  it("sends no CORS header from the write, whichever status it answers", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: fakePipeline("d".repeat(64)) });
    const served = await post(app, { terms, evidence });
    const rejected = await post(app, { terms });
    const preflight = await app.request("/v1/verdicts", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
    expect([served.status, rejected.status, preflight.status]).toEqual([201, 400, 404]);
    expect([acao(served), acao(rejected), acao(preflight)]).toEqual([null, null, null]);
  });
});

/** The numbers behind the `verifier_error_rate` probe (ROADMAP XC-03). */
describe("verdict counters on /health", () => {
  it("counts a served verdict and its idempotent retry as one request and no failure", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: fakePipeline("a".repeat(64)) });
    expect((await post(app, { terms, evidence })).status).toBe(201);
    expect((await post(app, { terms, evidence })).status).toBe(409);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 0 });
  });

  it("counts no request that never reached the pipeline", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: fakePipeline("b".repeat(64)) });
    expect((await post(app, { terms })).status).toBe(400);
    expect((await post(app, "nope")).status).toBe(400);
    expect(await counters(app)).toEqual({ verdictRequests: 0, verdictFailures: 0 });
  });

  it("counts a model refusal as a verdict the verifier answered", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-verdict" });
    expect((await post(app, { terms, evidence })).status).toBe(202);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 0 });
  });

  it("counts a crash in the pipeline as a failure, which is the 500 /health reported", async () => {
    const app = createApp({
      verifierKey: key,
      checkTerms: termsMatch,
      store: new MemoryVerdictStore(),
      pipeline: async () => {
        throw new Error("model provider exploded");
      },
    });
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect(await counters(app)).toEqual({ verdictRequests: 2, verdictFailures: 2 });
  });

  it("counts an unimplemented condition kind as a failure to serve", async () => {
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: () => { throw new NotImplementedError("V-02"); } });
    expect((await post(app, { terms, evidence })).status).toBe(501);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 1 });
  });

  it("counts a failed envelope write as a failure", async () => {
    const store: VerdictStore = {
      get: async () => undefined,
      find: async () => undefined,
      put: async () => {
        throw new Error("database is read-only");
      },
    };
    const app = createApp({ verifierKey: key, checkTerms: termsMatch, store, pipeline: fakePipeline("9".repeat(64)) });
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 1 });
  });
});

function storeContract(name: string, open: () => Promise<VerdictStore>, skip = false) {
  describe.skipIf(skip)(name, () => {
    it("enforces one envelope per (pact, milestone)", async () => {
      const store = await open();
      await store.put(envelopeFor("delivery"), "1".repeat(64));
      const dup = await store.put(envelopeFor("delivery"), "2".repeat(64)).catch((e: unknown) => e);
      expect(dup).toBeInstanceOf(DuplicateVerdictError);
      expect((dup as DuplicateVerdictError).existing).toBe("1".repeat(64));
      await store.put(envelopeFor("dispute-1"), "3".repeat(64));
      expect(await store.find(hex, "dispute-1")).toBe("3".repeat(64));
      expect(await store.find(hex, "dispute-2")).toBeUndefined();
      expect((await store.get("1".repeat(64)))?.milestoneId).toBe("delivery");
      expect(await store.get("f".repeat(64))).toBeUndefined();
    });
  });
}

storeContract("MemoryVerdictStore", async () => new MemoryVerdictStore());

// Runs against a real database when TEST_DATABASE_URL is set (CI provides one).
const testDb = process.env.TEST_DATABASE_URL;
const pgStores: PostgresVerdictStore[] = [];
async function freshPg(): Promise<PostgresVerdictStore> {
  const store = await PostgresVerdictStore.connect(testDb!);
  pgStores.push(store);
  await (store as unknown as { pool: { query(q: string): Promise<unknown> } }).pool.query("TRUNCATE verifier_envelopes");
  return store;
}
afterAll(async () => {
  await Promise.all(pgStores.map((s) => s.close()));
});
storeContract("PostgresVerdictStore", freshPg, !testDb);

describe.skipIf(!testDb)("PostgresVerdictStore durability", () => {
  it("keeps envelopes across a reconnect, as after a restart", async () => {
    const first = await freshPg();
    await first.put(envelopeFor("delivery"), "4".repeat(64));
    await first.close();
    pgStores.splice(pgStores.indexOf(first), 1);
    const second = await PostgresVerdictStore.connect(testDb!);
    pgStores.push(second);
    expect(await second.find(hex, "delivery")).toBe("4".repeat(64));
    expect(await second.get("4".repeat(64))).toEqual(envelopeFor("delivery"));
  });
  it("lets exactly one of several concurrent verdicts for a pact through", async () => {
    const store = await freshPg();
    const results = await Promise.allSettled(
      ["5", "6", "7", "8"].map((d) => store.put(envelopeFor("delivery"), d.repeat(64))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof DuplicateVerdictError)).toHaveLength(3);
  });
});

describe("loadVerifierConfig", () => {
  const env = {
    VERIFIER_PROVIDER: "example", VERIFIER_MODEL: "model-1", VERIFIER_SECRET_KEY: key.secret(),
    VERIFIER_LLM_API_KEY: "test-key", FACILITATOR_URL: "https://facilitator.example", EVIDENCE_BUCKET_URL: "s3://evidence",
    STELLAR_RPC_URL: "https://rpc.example", VERIFIER_PUBLIC_URL: "https://verifier.example/",
    PACT_CONTRACT_ID: "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6", STELLAR_NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
  };
  it("loads a complete config with defaults", () => {
    const config = loadVerifierConfig(env);
    expect(config.verifierKey.publicKey()).toBe(G);
    expect(config.port).toBe(8787);
    expect(config.nonDeliveryTimeoutSec).toBe(300);
    expect(config.llmApiKey).toBe("test-key");
    expect(config.rpcUrl).toBe("https://rpc.example");
    expect(config.publicUrl).toBe("https://verifier.example");
    expect(config.databaseUrl).toBeUndefined();
  });
  it("takes its public URL from Vercel unless VERIFIER_PUBLIC_URL is set", () => {
    const { VERIFIER_PUBLIC_URL: _, ...rest } = env;
    expect(loadVerifierConfig({ ...rest, VERCEL_PROJECT_PRODUCTION_URL: "v.vercel.app" }).publicUrl).toBe("https://v.vercel.app");
    expect(loadVerifierConfig({ ...env, VERCEL_PROJECT_PRODUCTION_URL: "v.vercel.app" }).publicUrl).toBe("https://verifier.example");
    expect(() => loadVerifierConfig(rest)).toThrow(/VERIFIER_PUBLIC_URL is not set/);
  });
  it("needs a database in production so envelopes survive restarts", () => {
    expect(() => loadVerifierConfig({ ...env, NODE_ENV: "production" })).toThrow(/DATABASE_URL is not set/);
    expect(loadVerifierConfig({ ...env, NODE_ENV: "production", DATABASE_URL: "postgres://db/v" }).databaseUrl).toBe("postgres://db/v");
    expect(loadVerifierConfig({ ...env, DATABASE_URL: "postgres://db/a", VERIFIER_DATABASE_URL: "postgres://db/b" }).databaseUrl).toBe("postgres://db/b");
  });
  it("listens on the host's PORT unless VERIFIER_PORT is set", () => {
    expect(loadVerifierConfig({ ...env, PORT: "10000" }).port).toBe(10000);
    expect(loadVerifierConfig({ ...env, PORT: "10000", VERIFIER_PORT: "9000" }).port).toBe(9000);
  });
  it("reports every problem at once", () => {
    try {
      loadVerifierConfig({ VERIFIER_SECRET_KEY: "SNOTVALID", VERIFIER_PORT: "-1" });
      expect.unreachable();
    } catch (e) {
      const problems = (e as VerifierConfigError).problems.join("\n");
      expect(problems).toMatch(/VERIFIER_PROVIDER is not set/);
      expect(problems).toMatch(/VERIFIER_LLM_API_KEY is not set/);
      expect(problems).toMatch(/VERIFIER_SECRET_KEY is not a valid/);
      expect(problems).toMatch(/VERIFIER_PORT must be a positive integer/);
    }
  });
});

describe("currentLedger", () => {
  const rpc = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  it("reads the latest ledger sequence from the RPC", async () => {
    expect(await currentLedger("https://rpc.example", rpc(200, { jsonrpc: "2.0", id: 1, result: { sequence: 61_234 } }))).toBe(61_234);
  });
  it("fails instead of guessing when the RPC gives no ledger", async () => {
    await expect(currentLedger("https://rpc.example", rpc(200, { error: { message: "down" } }))).rejects.toThrow(/latest ledger/);
    await expect(currentLedger("https://rpc.example", rpc(503, {}))).rejects.toThrow(/latest ledger/);
  });
});

describe("withoutTrailingSlashes", () => {
  it("drops every trailing slash and nothing else", async () => {
    const { withoutTrailingSlashes } = await import("../src/config.ts");
    expect(withoutTrailingSlashes("https://v.example///")).toBe("https://v.example");
    expect(withoutTrailingSlashes("https://v.example/a/")).toBe("https://v.example/a");
    expect(withoutTrailingSlashes("")).toBe("");
    expect(withoutTrailingSlashes("/".repeat(100_000))).toBe("");
  });
});
