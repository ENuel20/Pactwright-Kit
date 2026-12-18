/**
 * `pactwright canary`: one complete pact on testnet, checked at every step, reported to Studio (ROADMAP K-27).
 *
 * 1. Buy from the hosted demo seller (the same path as `pactwright demo`) and check the receipt.
 * 2. Publish the delivered bytes to the evidence store, by their sha256, and wait until they are served.
 * 3. Ask the hosted verifier for a verdict on them. The demo seller always delivers valid JSON, so the
 *    only healthy answer is a signed ALLOW.
 * 4. Sweep the seller's USDC back to the buyer, so the canary never runs dry.
 * 5. Report the run to Studio, which keeps it for `/status`.
 *
 * Every step that fails is named in the result; a step after a failure is not attempted, and the run
 * is reported as failed. Nothing is retried silently.
 */
import { createHash } from "node:crypto";
import { createPactwright, type Pact } from "@pactwright-kit/agent";
import {
  DiscoveryBazaar,
  GateManual,
  NoVerdictError,
  ReputationIdentity,
  VerdictRequestError,
  VerifierWitness,
  WalletKeypair,
  type VerdictOutput,
} from "@pactwright-kit/adapters";
import { Asset, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { checkReceipt, DEFAULT_DEMO_SELLER, readOffer, type DemoOffer } from "./demo.ts";

export const CANARY_STAGES = ["offer", "buy", "receipt", "evidence", "verdict", "sweep"] as const;
export type CanaryStage = (typeof CANARY_STAGES)[number];

export interface CanaryResult {
  ok: boolean;
  /** The step that failed, when one did. */
  failedAt?: CanaryStage;
  error?: string;
  sellerUrl: string;
  pactId?: string;
  paymentTx?: string;
  receiptVerified: boolean;
  evidenceUri?: string;
  verdict?: "ALLOW" | "DENY";
  envelopeRef?: string;
  /** Whether the seller's USDC went back to the buyer; a failed sweep does not fail the run. */
  swept?: boolean;
  sweepError?: string;
  startedAt: string;
  durationMs: number;
}

export interface CanaryDeps {
  readOffer(url: string): Promise<DemoOffer>;
  buy(offer: DemoOffer, url: string): Promise<Pact>;
  /** Makes `bytes` fetchable under the verifier's evidence bucket; returns the URI. */
  publishEvidence(bytes: Uint8Array, sha256: string, pactId: string): Promise<string>;
  requestVerdict(pact: Pact, evidence: { uri: string; sha256: string; mimeType: string }): Promise<VerdictOutput>;
  /** Returns the seller's USDC to the buyer. Absent when the seller's key is not available. */
  sweep?(): Promise<void>;
  now(): Date;
}

export async function runCanary(sellerUrl: string, deps: CanaryDeps): Promise<CanaryResult> {
  const started = deps.now();
  const result: CanaryResult = { ok: false, sellerUrl, receiptVerified: false, startedAt: started.toISOString(), durationMs: 0 };
  const done = (stage?: CanaryStage, error?: unknown): CanaryResult => {
    if (stage) {
      result.failedAt = stage;
      result.error = error instanceof Error ? error.message : String(error);
    }
    result.ok = !stage;
    result.durationMs = deps.now().getTime() - started.getTime();
    return result;
  };

  let offer: DemoOffer;
  try {
    offer = await deps.readOffer(sellerUrl);
  } catch (e) {
    return done("offer", e);
  }

  let pact: Pact;
  try {
    pact = await deps.buy(offer, sellerUrl);
    result.pactId = pact.terms.pactId;
    if (pact.paymentTx) result.paymentTx = pact.paymentTx;
  } catch (e) {
    return done("buy", e);
  }

  const problem = checkReceipt(pact, offer.deliveryKey);
  if (problem) return done("receipt", problem);
  result.receiptVerified = true;

  const sha256 = createHash("sha256").update(pact.body).digest("hex");
  try {
    result.evidenceUri = await deps.publishEvidence(pact.body, sha256, pact.terms.pactId);
  } catch (e) {
    return done("evidence", e);
  }

  try {
    const verdict = await deps.requestVerdict(pact, { uri: result.evidenceUri, sha256, mimeType: "application/json" });
    result.verdict = verdict.verdict;
    result.envelopeRef = verdict.envelopeRef;
    if (verdict.verdict !== "ALLOW") return done("verdict", "the verifier signed a DENY for a delivery that meets its condition");
  } catch (e) {
    if (e instanceof NoVerdictError) return done("verdict", `no verdict: ${e.reason}`);
    if (e instanceof VerdictRequestError) return done("verdict", e.message);
    return done("verdict", e);
  }

  if (deps.sweep) {
    try {
      await deps.sweep();
      result.swept = true;
    } catch (e) {
      // The pact itself worked; an unswept 0.01 only shortens how long the buyer lasts.
      result.swept = false;
      result.sweepError = e instanceof Error ? e.message : String(e);
    }
  }
  return done();
}

// ------------------------------------------------------------------------------------------ real deps

const TESTNET_USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");

export interface CanaryEnv {
  buyerSecret: string;
  sellerSecret?: string;
  sellerUrl: string;
  rpcUrl: string;
  horizonUrl: string;
  verifierUrl: string;
  /** `owner/name` of the evidence repository, and the token that may write to it. */
  evidenceRepo: string;
  evidenceBranch: string;
  evidenceBaseUrl: string;
  githubToken?: string;
  studioUrl?: string;
  cronSecret?: string;
}

export function canaryEnv(env: NodeJS.ProcessEnv): CanaryEnv | string[] {
  const problems: string[] = [];
  if (!env.CANARY_BUYER_SECRET) problems.push("CANARY_BUYER_SECRET is not set");
  if (!env.GITHUB_TOKEN) problems.push("GITHUB_TOKEN is not set (it publishes the delivered bytes as evidence)");
  if (problems.length) return problems;
  const repo = env.EVIDENCE_REPO ?? "Pactwright/pactwright-evidence";
  const branch = env.EVIDENCE_BRANCH ?? "main";
  return {
    buyerSecret: env.CANARY_BUYER_SECRET!,
    ...(env.CANARY_SELLER_SECRET ? { sellerSecret: env.CANARY_SELLER_SECRET } : {}),
    sellerUrl: env.CANARY_SELLER_URL ?? DEFAULT_DEMO_SELLER,
    rpcUrl: env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
    horizonUrl: env.HORIZON_URL ?? "https://horizon-testnet.stellar.org",
    verifierUrl: env.VERIFIER_URL ?? "https://pactwright-verifier.vercel.app",
    evidenceRepo: repo,
    evidenceBranch: branch,
    evidenceBaseUrl: env.EVIDENCE_BASE_URL ?? `https://raw.githubusercontent.com/${repo}/${branch}/`,
    githubToken: env.GITHUB_TOKEN!,
    ...(env.STUDIO_URL ? { studioUrl: env.STUDIO_URL } : {}),
    ...(env.CRON_SECRET ? { cronSecret: env.CRON_SECRET } : {}),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function realCanaryDeps(cfg: CanaryEnv, fetchImpl: typeof fetch = globalThis.fetch): CanaryDeps {
  const wallet = new WalletKeypair(cfg.buyerSecret);
  const verifier = new VerifierWitness({ verifierUrl: cfg.verifierUrl, fetchImpl });
  const github = (path: string, init: RequestInit = {}) =>
    fetchImpl(`https://api.github.com/repos/${cfg.evidenceRepo}/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${cfg.githubToken}`, accept: "application/vnd.github+json", "user-agent": "pactwright-canary", ...init.headers },
    });

  return {
    now: () => new Date(),
    readOffer: (url) => readOffer(url, fetchImpl),
    async buy(offer, url) {
      const agent = createPactwright({
        network: { network: "testnet", passphrase: Networks.TESTNET, rpcUrl: cfg.rpcUrl, usdcSac: offer.requirement.asset, receiptAnchor: "", facilitatorUrl: "" },
        wallet,
        verifierUrl: cfg.verifierUrl,
        fetchImpl,
        adapters: {
          discovery: new DiscoveryBazaar({ listings: [] }),
          reputation: new ReputationIdentity(),
          gate: new GateManual({ maxAutoApproveAmount: "0.05" }),
          verifier,
        },
      });
      return agent.buy(
        { resourceUrl: url, seller: offer.requirement.payTo, mode: offer.mode, price: offer.price, verifier: offer.verifier, refundWindowLedgers: offer.refundWindowLedgers, score: 1 },
        { condition: offer.condition, idempotencyKey: `canary_${Date.now()}`, fetchImpl },
      );
    },
    async publishEvidence(bytes, sha256, pactId) {
      const uri = `${cfg.evidenceBaseUrl}${sha256}`;
      const existing = await github(`contents/${sha256}?ref=${cfg.evidenceBranch}`);
      if (existing.status === 404) {
        const put = await github(`contents/${sha256}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: `canary: delivery for pact ${pactId}`, content: Buffer.from(bytes).toString("base64"), branch: cfg.evidenceBranch }),
        });
        if (!put.ok) throw new Error(`the evidence store refused the file: HTTP ${put.status}`);
      } else if (!existing.ok) {
        throw new Error(`the evidence store could not be read: HTTP ${existing.status}`);
      }
      // The raw host serves new files after a short delay; the verifier reads from there.
      for (let i = 0; i < 18; i++) {
        const res = await fetchImpl(uri, { cache: "no-store" }).catch(() => null);
        if (res?.ok) {
          const served = createHash("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex");
          if (served === sha256) return uri;
        }
        await sleep(10_000);
      }
      throw new Error(`${uri} was not served within 3 minutes of publishing`);
    },
    requestVerdict: (pact, evidence) =>
      verifier.requestVerdict({ terms: pact.terms, evidence: [evidence], ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}) }),
    ...(cfg.sellerSecret
      ? {
          async sweep() {
            const seller = Keypair.fromSecret(cfg.sellerSecret!);
            const horizon = new Horizon.Server(cfg.horizonUrl);
            const account = await horizon.loadAccount(seller.publicKey());
            const usdc = account.balances.find(
              (b) => "asset_code" in b && b.asset_code === TESTNET_USDC.getCode() && "asset_issuer" in b && b.asset_issuer === TESTNET_USDC.getIssuer(),
            );
            if (!usdc || Number(usdc.balance) === 0) return;
            const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
              .addOperation(Operation.payment({ destination: wallet.address(), asset: TESTNET_USDC, amount: usdc.balance }))
              .setTimeout(60)
              .build();
            tx.sign(seller);
            await horizon.submitTransaction(tx);
          },
        }
      : {}),
  };
}

/** Sends the result to Studio's `/api/ops/canary`. Returns why it could not, or null. */
export async function reportToStudio(result: CanaryResult, studioUrl: string, cronSecret: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(`${studioUrl.replace(/\/$/, "")}/api/ops/canary`, {
      method: "POST",
      headers: { authorization: `Bearer ${cronSecret}`, "content-type": "application/json" },
      body: JSON.stringify(result),
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok ? null : `Studio answered HTTP ${res.status}`;
  } catch (e) {
    return `Studio could not be reached: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export async function canary(_args: string[], options: { env?: NodeJS.ProcessEnv; log?: (m: string) => void; error?: (m: string) => void } = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  const cfg = canaryEnv(options.env ?? process.env);
  if (Array.isArray(cfg)) {
    errorLog(`✗ the canary is not configured:\n- ${cfg.join("\n- ")}`);
    process.exitCode = 2;
    return;
  }
  const result = await runCanary(cfg.sellerUrl, realCanaryDeps(cfg));
  log(JSON.stringify(result, null, 2));
  if (cfg.studioUrl && cfg.cronSecret) {
    const problem = await reportToStudio(result, cfg.studioUrl, cfg.cronSecret);
    if (problem) {
      errorLog(`✗ the run was not recorded: ${problem}`);
      process.exitCode = 1;
    }
  }
  if (!result.ok) {
    errorLog(`✗ canary failed at ${result.failedAt}: ${result.error}`);
    process.exitCode = 1;
  }
}
