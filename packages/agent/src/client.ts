/** createPactwright(): the buyer-side entry point. ARCHITECTURE §6.1. */
import type { Certificate, NetworkConfig, PactState } from "@pactwright-kit/core";
import type { Discovery, Gate, RankedListing, Reputation, SearchQuery, Verifier, Wallet } from "@pactwright-kit/adapters";
import { buy, type BuyOptions, type Pact, type PaymentProvider } from "./buy.ts";
import { awaitPact, type AwaitOptions } from "./await.ts";
import { getCertificate } from "./certificate.ts";
import { find } from "./find.ts";
import { readPact, rpcPactReader, type PactChainReader, type PactStatus } from "./pact-read.ts";
import { dispute, type DisputeInput, type DisputeResult } from "./dispute.ts";
import type { AgentHooks } from "./hooks.ts";

export interface PactwrightConfig {
  network: NetworkConfig;
  wallet: Wallet;
  verifierUrl: string;
  facilitatorUrl?: string;
  /** Studio, where `certificate()` reads from. Default: `STUDIO_URL`, then the hosted testnet Studio. */
  studioUrl?: string;
  /** Pays for purchases. Default: `x402Payment` with `wallet` (signed auth entries, facilitator-paid fees). */
  payment?: PaymentProvider;
  fetchImpl?: typeof fetch;
  /** Optional custom pact state reader (e.g. for testing or local simulation). */
  pactReader?: (pactId: string) => Promise<PactState>;
  /** Reads pacts from the chain for `pact()`. Default: the configured `pact` contract over RPC. */
  chainReader?: PactChainReader;
  /** Optional lifecycle observability hooks (errors are isolated from settlement). */
  hooks?: AgentHooks;
  adapters: {
    discovery: Discovery;
    reputation: Reputation;
    gate: Gate;
    verifier: Verifier;
  };
}

export interface Pactwright {
  find(query: SearchQuery): Promise<RankedListing[]>;
  buy(listing: RankedListing, options: BuyOptions): Promise<Pact>;
  await(pact: Pact, options?: AwaitOptions): Promise<PactState>;
  certificate(pactId: string): Promise<Certificate>;
  /** The pact's on-chain state, amounts, deadlines and whether it can be released now. */
  pact(pactId: string): Promise<PactStatus>;
  /** A fresh verdict on the pact as the next free `dispute-<n>` milestone. */
  dispute(input: DisputeInput): Promise<DisputeResult>;
}

export function createPactwright(config: PactwrightConfig): Pactwright {
  return {
    find: (query) => find(config, query),
    buy: (listing, options) => buy(config, listing, options),
    await: (pact, options) => awaitPact(config, pact, options),
    certificate: (pactId) => getCertificate(config, pactId),
    pact: (pactId) => readPact(config.chainReader ?? rpcPactReader(config), pactId),
    dispute: (input) => dispute(config, input),
  };
}
