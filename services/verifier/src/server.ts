/**
 * HTTP API (ROADMAP V-01): `GET /health`, `GET /v1/envelopes/:sha256`, `POST /v1/verdicts`.
 * `GET /health` also carries the verdict counters that feed the ops error-rate probe (XC-03).
 * Dependencies are injected so the app is testable without a network.
 */
import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { DecimalAmount, NotImplementedError, PactTermsSchema, type PactTerms } from "@pactwright-kit/core";
import { EvidenceItemSchema, parseAnchorReference, type Keypair } from "@pactwright-kit/witness-core";
import { checkTermsAgainstChain, rpcChainReader, type ChainReader } from "./chain-terms.ts";
import type { VerifierConfig } from "./config.ts";
import { DeadlineExpiredError } from "./deadline-guard.ts";
import { createEvidenceLoader } from "./evidence.ts";
import { VerdictMetrics } from "./metrics.ts";
import { ProviderNeutralLLMAdapter } from "./models/llm.ts";
import { runPipeline, type PipelineInput, type PipelineResult } from "./pipeline.ts";
import { maxBodyBytes, readTextLimited, resolveRequestId } from "./request-id.ts";
import { DuplicateVerdictError, MemoryVerdictStore, PostgresVerdictStore, type VerdictStore } from "./store.ts";
import { listConditions } from "./rules/index.ts";

export const VerdictRequestSchema = z.object({
  terms: PactTermsSchema,
  evidence: z.array(EvidenceItemSchema).min(1),
  deliveryReceipt: z.string().min(1).optional(),
  minAmount: DecimalAmount.optional(),
  milestone: z.union([z.literal("delivery"), z.string().regex(/^dispute-\d+$/)]).default("delivery"),
});

export interface AppDeps {
  verifierKey: Keypair;
  store: VerdictStore;
  /** Reported on /health so a deployment that would lose envelopes is visible. */
  storeKind?: "postgres" | "memory";
  /** Reported on /health so deployments with different models can be told apart. */
  provider?: string;
  model?: string;
  /** Reported on /health; defaults to the host's Git commit environment variable. */
  commit?: string | null;
  pipeline: (input: PipelineInput) => Promise<PipelineResult | "no-verdict" | "no-delivery-receipt">;
  /**
   * Why the request's terms can't be judged (empty when they match the chain). Throws when the chain
   * can't be read. ADR-019: the verifier never signs terms it hasn't checked against the pact.
   */
  checkTerms: (terms: PactTerms, milestone: string) => Promise<string[]>;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** Hono env for the verifier: every request carries the id it was logged and answered under. */
export type VerifierEnv = { Variables: { requestId: string } };

type VerdictOutcome = { status: number; body: unknown };
export function createApp(deps: AppDeps): Hono<VerifierEnv> {
  const app = new Hono<VerifierEnv>();
  const metrics = new VerdictMetrics();
  const inFlight = new Map<string, Promise<VerdictOutcome>>();

  app.use("*", async (c, next) => {
    const requestId = resolveRequestId(c.req.header("x-request-id"), randomUUID);
    c.set("requestId", requestId);
    await next();
    c.header("x-request-id", requestId);
  });
  // A browser reads a verdict without trusting us: it fetches /health for the signing key and the
  // envelope by hash, and checks the signature itself. POST /v1/verdicts gets no CORS headers
  // because it is called by servers (CLI, agent, seller), and an open write endpoint would let any
  // page spend the verifier's model budget.
  const readOnlyCors = cors({ allowMethods: ["GET", "HEAD"] });
  app.use("/health", readOnlyCors);
  app.use("/v1/envelopes/*", readOnlyCors);

  app.get("/health", (c) =>
    c.json({
      ok: true,
      verifier: deps.verifierKey.publicKey(),
      verifierHex: deps.verifierKey.rawPublicKey().toString("hex"),
      ...(deps.storeKind ? { store: deps.storeKind } : {}),
      commit: deps.commit ?? process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT ?? null,
      provider: deps.provider ?? null,
      model: deps.model ?? null,
      verdictRequests: metrics.verdictRequests,
      verdictFailures: metrics.verdictFailures,
    }),
  );

  app.get("/v1/conditions", (c) => {
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ conditions: listConditions() });
  });

  app.get("/v1/envelopes/:sha256", async (c) => {
    const sha = c.req.param("sha256");
    if (!SHA256.test(sha)) return c.json({ error: "invalid_sha256" }, 400);
    const envelope = await deps.store.get(sha);
    return envelope ? c.json(envelope) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/verdicts", (c) => metrics.track(() => verdict(c, deps, inFlight)));

  app.onError((err, c) => {
    console.error(JSON.stringify({ level: "error", msg: err.message, requestId: c.get("requestId") ?? null }));
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

/** One verdict request: validate, refuse a second verdict for the same milestone, run the pipeline, store the envelope. */
async function verdict(
  c: Context<VerifierEnv>,
  deps: AppDeps,
  inFlight: Map<string, Promise<VerdictOutcome>>,
): Promise<Response> {
  const limited = await readTextLimited(c.req.raw, maxBodyBytes());
  if (!limited.ok) return c.json({ error: "payload_too_large" }, 413);
  let body: unknown;
  try {
    body = JSON.parse(limited.text);
  } catch {
    body = undefined;
  }
  const parsed = VerdictRequestSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
  const request = parsed.data;

  // ADR-019: judge the pact on the chain, never terms a caller chose. Fail closed if it can't be read.
  let problems: string[];
  try {
    problems = await deps.checkTerms(request.terms, request.milestone);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "terms check failed", error: (e as Error).message, requestId: c.get("requestId") ?? null }));
    return c.json({ error: "chain_unavailable" }, 503);
  }
  if (problems.length) return c.json({ error: "terms_mismatch", problems }, 422);

  const key = `${request.terms.pactId.toLowerCase()}:${request.milestone}`;
  const pending = inFlight.get(key);
  if (pending) {
    const out = await pending;
    return c.json(out.body as object, out.status as 200);
  }

  const work = (async (): Promise<VerdictOutcome> => {
    const existing = await deps.store.find(request.terms.pactId, request.milestone);
    if (existing) return { status: 409, body: { error: "verdict_exists", envelopeSha256: existing } };

    let result: PipelineResult | "no-verdict" | "no-delivery-receipt";
    try {
      result = await deps.pipeline({
        terms: request.terms,
        evidence: request.evidence,
        milestone: request.milestone as PipelineInput["milestone"],
        requestId: c.get("requestId"),
        ...(request.deliveryReceipt ? { deliveryReceipt: request.deliveryReceipt } : {}),
        ...(request.minAmount ? { minAmount: request.minAmount } : {}),
      });
    } catch (e) {
      if (e instanceof DeadlineExpiredError) {
        return {
          status: 410,
          body: {
            error: "verdict_deadline_passed",
            verdictDeadline: e.verdictDeadline,
            currentLedger: e.currentLedger,
            remainingSeconds: e.remainingSeconds,
          },
        };
      }
      if (e instanceof NotImplementedError) return { status: 501, body: { error: "not_implemented", roadmapTask: e.task } };
      throw e;
    }
    if (result === "no-verdict") return { status: 202, body: { verdict: null, reason: "model_refusal" } };
    // ADR-020: no receipt and no answer from the pact's own seller; the silence policy decides.
    if (result === "no-delivery-receipt") return { status: 202, body: { verdict: null, reason: "no_delivery_receipt" } };

    if (result.receiptOnly || !result.envelope) {
      return {
        status: 200,
        body: { receiptOnly: true, amount: result.amount.toString(), envelope: null, envelopeRef: null, attestation: result.attestation ?? null },
      };
    }

    if (!result.envelopeRef) throw new Error("pipeline returned no envelope reference");
    const ref = parseAnchorReference(result.envelopeRef);
    if (!ref) throw new Error("pipeline returned a malformed envelope reference");
    try {
      await deps.store.put(result.envelope, ref.sha256);
    } catch (e) {
      if (e instanceof DuplicateVerdictError) return { status: 409, body: { error: "verdict_exists", envelopeSha256: e.existing } };
      throw e;
    }
    return {
      status: 201,
      body: { envelope: result.envelope, envelopeRef: result.envelopeRef, amount: result.amount.toString(), attestation: result.attestation ?? null },
    };
  })();
  inFlight.set(key, work);
  try {
    const out = await work;
    return c.json(out.body as object, out.status as 200);
  } finally {
    if (inFlight.get(key) === work) inFlight.delete(key);
  }
}

/**
 * Starts the verifier as a long-running server (Docker, local). Hosts that run it as a function
 * (Vercel) use `buildVerifierApp` directly; see `vercel.ts`.
 */
export async function startServer(config: VerifierConfig): Promise<ReturnType<typeof serve>> {
  const app = await buildVerifierApp(config);
  return serve({ fetch: app.fetch, port: config.port });
}

/**
 * Builds the verifier with the real pipeline: the configured model, evidence fetched from the
 * evidence bucket, and envelopes in Postgres (memory only when no database is configured).
 * Throws if the bucket can't be read over http(s) or the database can't be reached.
 */
export async function buildVerifierApp(config: VerifierConfig): Promise<Hono<VerifierEnv>> {
  const modelAdapter = new ProviderNeutralLLMAdapter({
    provider: config.provider,
    modelId: config.model,
    apiKey: config.llmApiKey,
    ...(config.effort ? { effort: config.effort } : {}),
    ...(config.llmBaseUrl ? { baseUrl: config.llmBaseUrl } : {}),
  });
  const evidenceLoader = createEvidenceLoader(config.evidenceBucketUrl);
  const store = config.databaseUrl ? await PostgresVerdictStore.connect(config.databaseUrl) : new MemoryVerdictStore();
  const chain = rpcChainReader({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    pactContractId: config.pactContractId,
  });
  return createApp({
    verifierKey: config.verifierKey,
    store,
    storeKind: config.databaseUrl ? "postgres" : "memory",
    provider: config.provider,
    model: config.model,
    checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, chain),
    pipeline: async (input) =>
      runPipeline(input, {
        // Only asked when the buyer brings no receipt. The terms were checked against the chain first,
        // so this is the pact's own seller's endpoint, read from its account (ADR-025).
        ...(input.deliveryReceipt ? {} : await challengeUrlFor(chain, input.terms.seller)),
        verifierKey: config.verifierKey,
        modelAdapter,
        evidenceLoader,
        // NON_DELIVERY_TIMEOUT_SEC is seconds; the client's abort deadline is milliseconds.
        nonDeliveryTimeoutMs: config.nonDeliveryTimeoutSec * 1000,
        ledgerSeq: await currentLedger(config.rpcUrl),
        ...(await verdictDeadlineFor(chain, input)),
        envelopeBaseUrl: config.publicUrl,
      }),
  });
}

/** The deadline the contract will enforce on this delivery verdict; only escrow pacts have one on-chain. */
export async function verdictDeadlineFor(
  chain: Pick<ChainReader, "getPact">,
  input: Pick<PipelineInput, "terms" | "milestone">,
): Promise<{ verdictDeadline?: number }> {
  if (input.terms.mode !== "escrow" || input.milestone !== "delivery") return {};
  const verdictDeadline = (await chain.getPact(input.terms.pactId))?.verdictDeadline;
  return verdictDeadline === undefined ? {} : { verdictDeadline };
}

/** The seller's challenge endpoint, if it publishes one. A failed read is no endpoint, so no DENY. */
async function challengeUrlFor(chain: ChainReader, seller: string): Promise<{ sellerWebhookUrl?: string }> {
  try {
    const url = await chain.sellerChallengeUrl?.(seller);
    return url ? { sellerWebhookUrl: url } : {};
  } catch {
    return {};
  }
}

/** The network's latest ledger, stamped into attestations as `issued_ledger`. */
export async function currentLedger(rpcUrl: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<number> {
  const res = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { result?: { sequence?: number } };
  const sequence = body.result?.sequence;
  if (!res.ok || typeof sequence !== "number") throw new Error(`could not read the latest ledger from ${rpcUrl}`);
  return sequence;
}
