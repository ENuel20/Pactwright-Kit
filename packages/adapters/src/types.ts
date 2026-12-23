/** Adapter interfaces. ARCHITECTURE.md §8.6. */
import type { Mode, PactTerms, Verdict } from "@pactwright-kit/core";
export type { Mode, PactTerms, Verdict };

export interface SearchQuery {
  query: string;
  maxPrice?: string;
  modes?: Mode[];
}

export interface SellerListing {
  resourceUrl: string;
  seller: string;
  mode: Mode;
  price: string;
  verifier: string;
  silence?: "refund" | "pay";
  refundWindowLedgers: number;
  /** M0: the seller's RefundVault float, shown to buyers. */
  refundFloat?: string;
}

export interface RankedListing extends SellerListing {
  score: number;
  explanation?: string;
}

export interface BudgetRequest {
  agent: string;
  amount: string;
  asset: "USDC";
  expiresAt?: string;
  /** The listing's seller, when the caller knows it. A gate with a seller rule cannot approve without it. */
  seller?: string;
  /** The listing's mode, when the caller knows it. A gate with a mode rule cannot approve without it. */
  mode?: Mode;
}

export interface BudgetResult {
  approved: boolean;
  fundingTx?: string;
}

/**
 * SEP-43: the base64 XDR `HashIdPreimage` (envelope type `SorobanAuthorization`) a wallet signs
 * when it authorizes a Soroban call, and, as a return value, the base64 ed25519 signature over its
 * sha256. This is what `AssembledTransaction.signAuthEntries` and the x402 Stellar signers use.
 */
export type AuthEntry = string;

/** An evidence item the verifier can load: `uri` must resolve under its evidence bucket. */
export interface VerdictEvidence {
  uri: string;
  sha256: string;
  mimeType: string;
  /** Default `document`. */
  type?: "document" | "invoice_photo" | "receipt_photo" | "delivery_note_photo" | "task_photo";
  /** Default: the pact's buyer. */
  uploader?: string;
  /** Default: now. */
  createdAt?: string;
}

export interface VerdictInput {
  terms: PactTerms;
  evidence: VerdictEvidence[];
  deliveryReceipt?: string;
  /** `delivery` (default), or `dispute-<n>` for a dispute inside the refund window. */
  milestone?: "delivery" | `dispute-${number}`;
}

export interface VerdictOutput {
  verdict: Verdict;
  /** Decimal USDC, e.g. "1.00". */
  amount: string;
  /** `verdict-v1 sha256=<hex> …`: the signed envelope's reference (fetch it at `/v1/envelopes/<hex>`). */
  envelopeRef: string;
  /** The on-chain attestation, for escrow pacts; absent for disputes and exact-refund pacts. */
  attestation?: unknown;
}

export interface Discovery {
  search(query: SearchQuery): Promise<SellerListing[]>;
}

export interface Reputation {
  rank(listings: SellerListing[]): Promise<RankedListing[]>;
}

export interface Gate {
  approveBudget(request: BudgetRequest): Promise<BudgetResult>;
}

export interface Wallet {
  address(): string;
  signAuthEntry(entry: AuthEntry): Promise<AuthEntry>;
}

export interface Verifier {
  requestVerdict(input: VerdictInput): Promise<VerdictOutput>;
  verifyEnvelope(envelopeRef: string): Promise<boolean>;
}
