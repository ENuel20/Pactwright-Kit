/**
 * `pactwright demo`: one real purchase on testnet, start to finish (ROADMAP K-24).
 *
 * Reads the seller's 402 and shows what it offers, refuses anything above `--max` or off testnet, pays
 * with the agent's key through the facilitator, and checks the delivery receipt against the seller's
 * key before saying the purchase worked. `--dry-run` stops after showing the terms and needs no key.
 */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-base";
import { createPactwright, type Pact } from "@pactwright-kit/agent";
import { GateManual, ReputationIdentity, VerifierWitness, WalletKeypair, DiscoveryBazaar } from "@pactwright-kit/adapters";
import { deliveryMessage, toStroops, fromStroops } from "@pactwright-kit/core";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";

/** The hosted demo seller (services/demo-seller in the Kit). */
export const DEFAULT_DEMO_SELLER = "https://pactwright-demo-seller.vercel.app/fortune";
const TESTNET = "stellar:testnet";
const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const DEFAULT_RPC = "https://soroban-testnet.stellar.org";
const DEFAULT_MAX = "0.05";

export interface DemoCommandOptions {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Replaces the x402 payment signer; tests use it so nothing touches the network. */
  payment?: Parameters<typeof createPactwright>[0]["payment"];
}

interface Args {
  seller: string;
  secret?: string;
  max: string;
  rpcUrl: string;
  dryRun: boolean;
}

function parseArgs(args: string[], env: NodeJS.ProcessEnv): Args | string {
  const out: Args = {
    seller: env.DEMO_SELLER_URL ?? DEFAULT_DEMO_SELLER,
    secret: env.AGENT_SECRET_KEY,
    max: DEFAULT_MAX,
    rpcUrl: env.STELLAR_RPC_URL ?? DEFAULT_RPC,
    dryRun: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--seller") out.seller = value();
      else if (a === "--secret") out.secret = value();
      else if (a === "--max") out.max = value();
      else if (a === "--rpc") out.rpcUrl = value();
      else if (a === "--dry-run") out.dryRun = true;
      else return `unknown option ${a}`;
    } catch (e) {
      return (e as Error).message;
    }
  }
  try {
    toStroops(out.max);
  } catch {
    return `--max must be a USDC amount like 0.05, not "${out.max}"`;
  }
  return out;
}

const USAGE = `usage: pactwright demo [--seller <url>] [--secret <S…>] [--max <usdc>] [--rpc <url>] [--dry-run]

Buys once from a pact-protected seller on testnet and checks what came back.
  --seller   the paid URL (default ${DEFAULT_DEMO_SELLER}, or DEMO_SELLER_URL)
  --secret   the paying agent's secret key (or AGENT_SECRET_KEY); needs testnet USDC
  --max      refuse to pay more than this (default ${DEFAULT_MAX} USDC)
  --rpc      Soroban RPC (default ${DEFAULT_RPC}, or STELLAR_RPC_URL)
  --dry-run  show the seller's terms and stop; needs no key`;

/** What the seller's 402 offers, as the demo reads it. */
export interface DemoOffer {
  requirement: PaymentRequirements;
  mode: "exact-refund" | "escrow";
  price: string;
  condition: Record<string, unknown>;
  deliveryKey: string;
  /** The verifier the seller named: it goes into the pact terms, and the verifier refuses any other. */
  verifier: string;
  refundWindowLedgers: number;
}

export async function readOffer(url: string, fetchImpl: typeof fetch): Promise<DemoOffer> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: "POST", headers: { "X-Pactwright-Nonce": "0" }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`could not reach ${url}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (res.status !== 402) {
    const detail = res.status === 503 ? " (the seller says it is not configured)" : "";
    throw new Error(`${url} answered HTTP ${res.status}${detail}, not 402 Payment Required; it is not a pact-protected route`);
  }
  const body = await res.json().catch(() => undefined);
  let paymentRequired;
  try {
    paymentRequired = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((n) => res.headers.get(n), body);
  } catch {
    throw new Error("the seller's 402 is not valid x402 v2");
  }
  const requirement = paymentRequired.accepts.find((r) => r.scheme === "exact") ?? paymentRequired.accepts.find((r) => r.scheme === "pact");
  if (!requirement) throw new Error("the seller offers neither the exact nor the pact scheme");
  const extra = requirement.extra?.pactwright as
    | { mode?: string; condition?: Record<string, unknown>; deliveryKey?: string; verifier?: string; refundWindowLedgers?: number }
    | undefined;
  if (!extra?.condition || !extra.deliveryKey) throw new Error("the seller's 402 has no Pactwright terms (extra.pactwright)");
  if (!extra.verifier || !/^[0-9a-f]{64}$/i.test(extra.verifier)) throw new Error("the seller's 402 names no verifier key");
  return {
    requirement,
    mode: requirement.scheme === "pact" ? "escrow" : "exact-refund",
    price: fromStroops(BigInt(requirement.amount)),
    condition: extra.condition,
    deliveryKey: extra.deliveryKey,
    verifier: extra.verifier.toLowerCase(),
    refundWindowLedgers: extra.refundWindowLedgers ?? 0,
  };
}

/** Null when the receipt is a valid signature by `deliveryKeyHex` over this pact and body; else why not. */
export function checkReceipt(pact: Pact, deliveryKeyHex: string): string | null {
  const header = pact.deliveryReceipt;
  if (!header) return "the seller sent no delivery receipt";
  const sha = /sha256=([0-9a-f]{64})/i.exec(header)?.[1]?.toLowerCase();
  const sig = /sig=([A-Za-z0-9+/=]+)/.exec(header)?.[1];
  if (!sha || !sig) return "the delivery receipt is malformed";
  const actual = createHash("sha256").update(pact.body).digest("hex");
  if (sha !== actual) return `the receipt covers a body hashing to ${sha}, but ${actual} arrived`;
  let ok: boolean;
  try {
    const signer = new Keypair({ type: "ed25519", publicKey: Buffer.from(deliveryKeyHex, "hex") });
    ok = signer.verify(Buffer.from(deliveryMessage(pact.terms.pactId, sha)), Buffer.from(sig, "base64"));
  } catch {
    return "the seller's delivery key is not a valid ed25519 key";
  }
  return ok ? null : "the receipt is not signed by the seller's delivery key";
}

export async function demo(args: string[], options: DemoCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const parsed = parseArgs(args, env);
  if (typeof parsed === "string") {
    errorLog(`${parsed}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  let offer: DemoOffer;
  try {
    offer = await readOffer(parsed.seller, fetchImpl);
  } catch (e) {
    errorLog(`✗ ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  log(`Seller offers (${parsed.seller}):`);
  log(`  Pay to:     ${offer.requirement.payTo}`);
  log(`  Price:      ${offer.price} USDC on ${offer.requirement.network}`);
  log(`  Mode:       ${offer.mode}`);
  log(`  Condition:  ${String(offer.condition.kind)}`);
  log(`  Signs with: ${offer.deliveryKey}`);

  if (offer.requirement.network !== TESTNET) {
    errorLog(`✗ refusing: the demo only spends testnet money, and this seller is on ${offer.requirement.network}`);
    process.exitCode = 1;
    return;
  }
  if (BigInt(offer.requirement.amount) > toStroops(parsed.max)) {
    errorLog(`✗ refusing: ${offer.price} USDC is more than --max ${parsed.max}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.dryRun) {
    log("Dry run: nothing paid.");
    return;
  }
  if (!parsed.secret) {
    errorLog("✗ no paying key: pass --secret or set AGENT_SECRET_KEY to a testnet account holding USDC (see `pactwright agent-create`)");
    process.exitCode = 2;
    return;
  }

  let wallet: WalletKeypair;
  try {
    wallet = new WalletKeypair(parsed.secret);
  } catch {
    errorLog("✗ --secret is not a Stellar secret key (S…)");
    process.exitCode = 2;
    return;
  }

  const listing = {
    resourceUrl: parsed.seller,
    seller: offer.requirement.payTo,
    mode: offer.mode,
    price: offer.price,
    verifier: offer.verifier,
    refundWindowLedgers: offer.refundWindowLedgers,
    score: 1,
  };
  const pactwright = createPactwright({
    network: { network: "testnet", passphrase: TESTNET_PASSPHRASE, rpcUrl: parsed.rpcUrl, usdcSac: offer.requirement.asset, receiptAnchor: "", facilitatorUrl: "" },
    wallet,
    verifierUrl: "",
    facilitatorUrl: "",
    fetchImpl,
    ...(options.payment ? { payment: options.payment } : {}),
    adapters: {
      discovery: new DiscoveryBazaar({ listings: [] }),
      reputation: new ReputationIdentity(),
      gate: new GateManual({ maxAutoApproveAmount: parsed.max }),
      verifier: new VerifierWitness(),
    },
  });

  log(`Paying ${offer.price} USDC from ${wallet.address()}…`);
  let pact: Pact;
  try {
    pact = await pactwright.buy(listing, { condition: offer.condition, idempotencyKey: `demo_${Date.now()}`, fetchImpl });
  } catch (e) {
    errorLog(`✗ purchase failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }

  const problem = checkReceipt(pact, offer.deliveryKey);
  log(`Pact:       ${pact.terms.pactId}`);
  if (pact.paymentTx) log(`Payment:    https://stellar.expert/explorer/testnet/tx/${pact.paymentTx}`);
  log(`Delivered:  ${new TextDecoder().decode(pact.body)}`);
  if (problem) {
    errorLog(`✗ ${problem}. You paid; keep the pact id to dispute.`);
    process.exitCode = 1;
    return;
  }
  log("✓ Receipt verified: the seller signed exactly these bytes for this pact.");
}
