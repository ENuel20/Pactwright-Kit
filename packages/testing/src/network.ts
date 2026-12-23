/**
 * `createTestNetwork()`: a whole Pactwright network in memory, for tests (ROADMAP K-28).
 *
 * - USDC balances, and a facilitator that checks every payment against the seller's own terms and the
 *   payer's balance before it settles, and can be told to refuse or fail.
 * - A model of the `pact` contract for escrow, with a ledger clock you advance.
 * - The real verifier (`@pactwright-kit/verifier`): same app, same request schema, same checks of the terms
 *   against the chain, same signer. Model-free conditions are judged as in production; a condition that
 *   needs a model needs one passed in.
 * - Funded agents wired to all of it, and `mount()` to serve your seller app (Hono, Express, or a fetch
 *   handler) at an https origin of your choosing.
 *
 * Nothing leaves the process: a request to an origin nothing is mounted at throws.
 */
import { createHash } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { Keypair, conditionHash, fromStroops, toStroops, pactId as derivePactId, type PactTerms } from "@pactwright-kit/core";
import { createPactwright, type Pact, type PactChainReader, type Pactwright, type PaymentProvider } from "@pactwright-kit/agent";
import {
  DiscoveryBazaar,
  GateManual,
  ReputationIdentity,
  VerifierWitness,
  WalletKeypair,
  type RankedListing,
  type VerdictOutput,
} from "@pactwright-kit/adapters";
import type { SellerConfig } from "@pactwright-kit/seller";
import { checkTermsAgainstChain, createApp, MemoryVerdictStore, runPipeline, type ChainReader, type ModelAdapter } from "@pactwright-kit/verifier";
import { PactChain, randomTx, UsdcLedger, type ChainPact } from "./ledger.ts";

/** Fixed identifiers of the test network. None of them exists on a real network. */
export const TEST_NETWORK = "stellar:testnet" as const;
export const TEST_PASSPHRASE = "Test SDF Network ; September 2015";
export const TEST_USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const TEST_PACT_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const VERIFIER_ORIGIN = "https://verifier.pactwright.test";
const FACILITATOR_URL = "https://facilitator.pactwright.test";

export interface TestNetworkOptions {
  /** Reads evidence for conditions that need a model. Without one, such a condition gets no verdict. */
  model?: ModelAdapter;
}

export type FacilitatorFailure =
  /** The payment is judged invalid: the seller answers 402. */
  | { kind: "reject"; reason?: string }
  /** The facilitator refuses the seller's credentials: the seller answers 502, nothing charged. */
  | { kind: "unauthorized" }
  /** Unreachable during verify: 502, nothing charged. */
  | { kind: "verify-outage" }
  /** Unreachable during settle, after verifying: 502, charge unknown. Nothing moves here. */
  | { kind: "settle-outage" };

export interface Settlement {
  transaction: string;
  scheme: "exact" | "pact";
  payer: string;
  payTo: string;
  /** Stroops. */
  amount: bigint;
  pactId?: string;
}

export interface TestSeller {
  /** Pass to `pact()` or `pactHono()` together with `facilitator`. */
  config: SellerConfig;
  facilitator: FacilitatorClient;
  address: string;
  /** Hex of the key that signs delivery receipts. */
  deliveryKey: string;
}

export interface TestAgent {
  agent: Pactwright;
  address: string;
  keypair: Keypair;
}

export interface Offer {
  listing: RankedListing;
  /** The condition the seller asks for: pass it to `buy` as is. */
  condition: Record<string, unknown>;
  requirement: PaymentRequirements;
}

type Handler = (request: Request) => Promise<Response>;
/** An Express app: callable as a request listener, with `listen`. */
type ExpressLike = ((...args: never[]) => unknown) & { listen: (...args: never[]) => unknown };
/** A Hono app (anything with `fetch`), an Express app, or a plain fetch handler. */
type Mountable = { fetch: (request: Request) => Response | Promise<Response> } | ExpressLike | Handler;

const TEST_PAYMENT_MARK = "pactwright-test-network";

export class TestNetwork {
  readonly usdc = new UsdcLedger();
  readonly chain = new PactChain(this.usdc);
  readonly settlements: Settlement[] = [];
  readonly evidence = new Map<string, Uint8Array>();
  readonly verifierKey = Keypair.random();

  private readonly apps = new Map<string, Handler>();
  private readonly servers: Server[] = [];
  private readonly deliveryKeys = new Map<string, string>();
  private readonly challengeUrls = new Map<string, string>();
  private failures: FacilitatorFailure[] = [];

  constructor(private readonly options: TestNetworkOptions = {}) {
    const chainReader: ChainReader = {
      pactContract: TEST_PACT_CONTRACT,
      tokenContract: async () => TEST_USDC,
      getPact: async (id) => {
        const p = this.chain.get(id);
        return p ? { buyer: p.buyer, seller: p.seller, cap: p.cap, conditionHash: p.conditionHash, state: p.state } : null;
      },
      sellerDeliveryKey: async (seller) => this.deliveryKeys.get(seller) ?? null,
      sellerChallengeUrl: async (seller) => this.challengeUrls.get(seller) ?? null,
    };
    const verifierApp = createApp({
      verifierKey: this.verifierKey,
      store: new MemoryVerdictStore(),
      storeKind: "memory",
      checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, chainReader),
      pipeline: async (input) => {
        const challenge = input.deliveryReceipt ? undefined : this.challengeUrls.get(input.terms.seller);
        return runPipeline(input, {
          verifierKey: this.verifierKey,
          modelAdapter: this.options.model ?? noModel,
          fetchImpl: this.fetch,
          evidenceLoader: async (item) => {
            const bytes = this.evidence.get(item.uri);
            if (!bytes) throw new Error(`no evidence at ${item.uri} in this test network`);
            return bytes;
          },
          ledgerSeq: this.chain.ledger,
          envelopeBaseUrl: VERIFIER_ORIGIN,
          ...(challenge ? { sellerWebhookUrl: challenge } : {}),
        });
      },
    });
    this.apps.set(VERIFIER_ORIGIN, async (req) => verifierApp.fetch(req));
  }

  /** Hex of the verifier's public key: what sellers name in their terms. */
  get verifierPublicKey(): string {
    return this.verifierKey.rawPublicKey().toString("hex");
  }

  /** USDC balance as a decimal string. */
  balance(address: string): string {
    return this.usdc.balance(address);
  }

  /** Makes the next facilitator call fail the given way (once per call to this). */
  failNext(failure: FacilitatorFailure): void {
    this.failures.push(failure);
  }

  /** Serves an app at an origin such as `https://shop.test`. */
  async mount(origin: string, app: Mountable): Promise<void> {
    const key = new URL(origin).origin;
    if (typeof (app as { fetch?: unknown }).fetch === "function") {
      const hono = app as { fetch: (r: Request) => Response | Promise<Response> };
      this.apps.set(key, async (req) => hono.fetch(req));
      return;
    }
    if (typeof app === "function" && typeof (app as unknown as { listen?: unknown }).listen === "function") {
      // An Express app: give it a real socket, and forward to it.
      const server = createServer(app as unknown as RequestListener);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      this.servers.push(server);
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      this.apps.set(key, async (req) => {
        const url = new URL(req.url);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
        const headers = new Headers(req.headers);
        // Express builds absolute URLs from Host; keep the origin the test used.
        headers.set("x-forwarded-host", url.host);
        headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
        return globalThis.fetch(`${local}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}) });
      });
      return;
    }
    this.apps.set(key, app as Handler);
  }

  /** `fetch` for this network: routes to mounted apps and the verifier, and nowhere else. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const origin = new URL(request.url).origin;
    const app = this.apps.get(origin);
    if (!app) throw new Error(`nothing is mounted at ${origin} in this test network; call net.mount("${origin}", app) first`);
    return app(request);
  };

  /** A seller: a fresh account, a delivery key it publishes, and this network's verifier and facilitator. */
  seller(options: { challengeUrl?: string; overrides?: Partial<SellerConfig> } = {}): TestSeller {
    const account = Keypair.random();
    const deliverySeed = Keypair.random().rawSecretKey();
    const deliveryKey = Keypair.fromRawEd25519Seed(Buffer.from(deliverySeed)).rawPublicKey().toString("hex");
    this.deliveryKeys.set(account.publicKey(), deliveryKey);
    if (options.challengeUrl) this.challengeUrls.set(account.publicKey(), options.challengeUrl);
    const config: SellerConfig = {
      network: TEST_NETWORK,
      sellerAddress: account.publicKey(),
      deliverySecret: Buffer.from(deliverySeed).toString("hex"),
      verifierPublicKey: this.verifierPublicKey,
      verifierUrl: VERIFIER_ORIGIN,
      usdcSac: TEST_USDC,
      facilitatorUrl: FACILITATOR_URL,
      pactContractId: TEST_PACT_CONTRACT,
      ...options.overrides,
    };
    return { config, facilitator: this.facilitator, address: account.publicKey(), deliveryKey };
  }

  /** A funded agent wired to this network. `balance` in USDC (default 10); `maxSpend` gates each purchase. */
  agent(options: { balance?: string; maxSpend?: string } = {}): TestAgent {
    const keypair = Keypair.random();
    this.usdc.fund(keypair.publicKey(), options.balance ?? "10");
    const wallet = new WalletKeypair(keypair.secret());
    const payment: PaymentProvider = {
      pay: async (request) => ({
        headers: {
          "PAYMENT-SIGNATURE": encodePaymentSignatureHeader({
            x402Version: 2,
            accepted: request.requirement,
            payload: { [TEST_PAYMENT_MARK]: true, payer: request.buyer, nonce: request.nonce.toString() },
          } as PaymentPayload),
        },
      }),
    };
    const chainReader: PactChainReader = {
      getPact: async (id) => this.chain.get(id),
      latestLedger: async () => this.chain.ledger,
    };
    const agent = createPactwright({
      network: {
        network: "testnet",
        passphrase: TEST_PASSPHRASE,
        rpcUrl: "https://rpc.pactwright.test",
        usdcSac: TEST_USDC,
        receiptAnchor: TEST_PACT_CONTRACT,
        facilitatorUrl: FACILITATOR_URL,
        pactContract: TEST_PACT_CONTRACT,
      },
      wallet,
      verifierUrl: VERIFIER_ORIGIN,
      payment,
      fetchImpl: this.fetch,
      chainReader,
      adapters: {
        discovery: new DiscoveryBazaar({ listings: [] }),
        reputation: new ReputationIdentity(),
        gate: new GateManual({ maxAutoApproveAmount: options.maxSpend ?? "100" }),
        verifier: new VerifierWitness({ verifierUrl: VERIFIER_ORIGIN, fetchImpl: this.fetch }),
      },
    });
    return { agent, address: keypair.publicKey(), keypair };
  }

  /** Reads a paid route's 402 and returns a listing and condition to buy it with. */
  async offer(url: string): Promise<Offer> {
    const res = await this.fetch(url, { method: "POST", headers: { "X-Pactwright-Nonce": "0" } });
    if (res.status !== 402) throw new Error(`${url} answered HTTP ${res.status}, not 402: it is not a pact-protected route`);
    const required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((n) => res.headers.get(n), await res.json().catch(() => undefined));
    const requirement = required.accepts.find((r) => r.scheme === "exact") ?? required.accepts.find((r) => r.scheme === "pact");
    if (!requirement) throw new Error(`${url} offers neither the exact nor the pact scheme`);
    const extra = requirement.extra.pactwright as { condition: Record<string, unknown>; verifier: string; refundWindowLedgers?: number; silence?: "refund" | "pay" };
    return {
      requirement,
      condition: extra.condition,
      listing: {
        resourceUrl: url,
        seller: requirement.payTo,
        mode: requirement.scheme === "pact" ? "escrow" : "exact-refund",
        price: fromStroops(BigInt(requirement.amount)),
        verifier: extra.verifier,
        refundWindowLedgers: extra.refundWindowLedgers ?? 0,
        ...(extra.silence ? { silence: extra.silence } : {}),
        score: 1,
      },
    };
  }

  /**
   * Publishes the delivered body as evidence and asks the verifier for a verdict on it. For an escrow
   * pact, the verdict is also recorded on the modelled contract, as `record_verdict` would.
   */
  async verdict(pact: Pact, options: { milestone?: "delivery" | `dispute-${number}`; mimeType?: string } = {}): Promise<VerdictOutput> {
    const evidence = this.putEvidence(pact.body);
    const verifier = new VerifierWitness({ verifierUrl: VERIFIER_ORIGIN, fetchImpl: this.fetch });
    const out = await verifier.requestVerdict({
      terms: pact.terms,
      evidence: [{ ...evidence, mimeType: options.mimeType ?? "application/octet-stream" }],
      ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}),
      ...(options.milestone ? { milestone: options.milestone } : {}),
    });
    if (pact.terms.mode === "escrow" && (options.milestone ?? "delivery") === "delivery") {
      this.chain.recordVerdict(pact.terms.pactId, out.verdict, toStroops(out.amount));
    }
    return out;
  }

  /** Stores bytes as evidence the verifier can load; returns the item to send. */
  putEvidence(bytes: Uint8Array): { uri: string; sha256: string } {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const uri = `https://evidence.pactwright.test/${sha256}`;
    this.evidence.set(uri, bytes);
    return { uri, sha256 };
  }

  /** Closes any sockets opened for Express apps. */
  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers.length = 0;
  }

  // ------------------------------------------------------------------------------------- facilitator

  readonly facilitator: FacilitatorClient = {
    verify: async (payload: PaymentPayload, requirement: PaymentRequirements) => {
      const failure = this.failures.shift();
      if (failure?.kind === "unauthorized") throw facilitatorError(401, "missing_auth_header");
      if (failure?.kind === "verify-outage") throw new Error("fetch failed: the test facilitator is down");
      if (failure?.kind === "settle-outage") this.failures.unshift(failure);
      if (failure?.kind === "reject") return { isValid: false, invalidReason: failure.reason ?? "rejected_by_test" };
      const problem = this.paymentProblem(payload, requirement);
      if (problem) return { isValid: false, invalidReason: problem };
      return { isValid: true, payer: testPayer(payload)! };
    },
    settle: async (payload: PaymentPayload, requirement: PaymentRequirements) => {
      const failure = this.failures[0]?.kind === "settle-outage" ? this.failures.shift() : undefined;
      if (failure) throw facilitatorError(504, undefined);
      const problem = this.paymentProblem(payload, requirement);
      if (problem) return { success: false, errorReason: problem, transaction: "", network: requirement.network, payer: testPayer(payload) ?? "" };
      const payer = testPayer(payload)!;
      const amount = BigInt(requirement.amount);
      const transaction = randomTx();
      if (requirement.scheme === "pact") {
        const extra = requirement.extra.pactwright as {
          condition: Record<string, unknown>;
          silence?: "refund" | "pay";
          deadlines: { verdictLedgers: number; settleLedgers: number };
          meter?: unknown;
        };
        const nonce = BigInt((payload.payload as { nonce: string }).nonce);
        const condHash = conditionHash(extra.condition);
        const pactId = derivePactId(requirement.extra.pactContract as string, payer, requirement.payTo, nonce, condHash);
        this.chain.open({
          pactId,
          buyer: payer,
          seller: requirement.payTo,
          cap: amount,
          conditionHash: condHash,
          verdictDeadline: this.chain.ledger + extra.deadlines.verdictLedgers,
          settleDeadline: this.chain.ledger + extra.deadlines.settleLedgers,
          silence: extra.silence === "pay" ? 2 : 1,
          metered: Boolean(extra.meter),
        });
        this.settlements.push({ transaction, scheme: "pact", payer, payTo: requirement.payTo, amount, pactId });
        return { success: true, transaction, network: requirement.network, payer, extensions: { pactwright: { pactId } } };
      }
      this.usdc.transfer(payer, requirement.payTo, amount);
      this.settlements.push({ transaction, scheme: "exact", payer, payTo: requirement.payTo, amount });
      return { success: true, transaction, network: requirement.network, payer };
    },
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: TEST_NETWORK }, { x402Version: 2, scheme: "pact", network: TEST_NETWORK }], extensions: [], signers: {} }),
  } as unknown as FacilitatorClient;

  /** What is wrong with a payment, judged against the seller's own requirement. Null when nothing is. */
  private paymentProblem(payload: PaymentPayload, requirement: PaymentRequirements): string | null {
    const payer = testPayer(payload);
    if (!payer) return "not_a_test_network_payment";
    const a = payload.accepted;
    if (a.scheme !== requirement.scheme || a.network !== requirement.network) return "scheme_mismatch";
    if (a.payTo !== requirement.payTo) return "payee_mismatch";
    if (a.asset !== requirement.asset) return "asset_mismatch";
    if (a.amount !== requirement.amount) return "amount_mismatch";
    if (this.usdc.stroops(payer) < BigInt(requirement.amount)) return "insufficient_funds";
    return null;
  }
}

/** The payer of a payment made by a test-network agent, or null for any other payload. */
function testPayer(payload: PaymentPayload): string | null {
  const p = payload.payload as Record<string, unknown> | undefined;
  return p?.[TEST_PAYMENT_MARK] === true && typeof p.payer === "string" ? p.payer : null;
}

/** The shape the x402 HTTP client throws for a non-2xx facilitator answer. */
function facilitatorError(statusCode: number, invalidReason: string | undefined): Error {
  return Object.assign(new Error(`facilitator answered HTTP ${statusCode}`), { statusCode, ...(invalidReason ? { invalidReason } : {}) });
}

/** Without a model, a condition that needs one is refused, which the verifier turns into "no verdict". */
const noModel: ModelAdapter = {
  name: "none",
  read: async () => "refusal",
};

export function createTestNetwork(options: TestNetworkOptions = {}): TestNetwork {
  return new TestNetwork(options);
}

export type { ChainPact, PactTerms };
