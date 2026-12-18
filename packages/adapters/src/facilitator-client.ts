/**
 * Reference validation rules for the facilitator's `pact` scheme (ARCHITECTURE §6.4): the
 * `/verify` checks on `pact.open`, one-time `pact_id` use, and the `/pact/submit` allow-list.
 *
 * It submits nothing. Settlement and fee sponsorship belong in the facilitator itself
 * (accensa/x402-facilitator-stellar, ROADMAP X-01…X-04), which can port these rules.
 */
import type { Keypair } from "@stellar/stellar-base";
import { conditionHash } from "@pactwright-kit/core";

export const ALLOWED_PACT_SUBMIT_ACTIONS = [
  "settle",
  "release",
  "close_meter",
  "extend_pact_ttl",
] as const;

export type AllowedPactSubmitAction = (typeof ALLOWED_PACT_SUBMIT_ACTIONS)[number];

export interface PactVerifyRequest {
  contractId: string;
  payTo: string;
  amount: string;
  condition: Record<string, unknown>;
  conditionHash?: string;
  buyer: string;
  seller: string;
  pactId: string;
  hasSellerTrustline: boolean;
  facilitatorAddress: string;
  subInvocations?: Array<{ from: string; to: string; amount: string }>;
  functionName?: string;
}

export interface FacilitatorConfig {
  configuredPactContractId: string;
  facilitatorKeypair: Keypair;
}

export interface SettleSubmitResult {
  /** The request passed validation and its `pact_id` is now reserved. Nothing was submitted. */
  accepted: boolean;
  pactId: string;
}

export interface PactSubmitRequest {
  action: string;
  pact_id: string;
  actual?: string;
  units?: number;
  signature?: string;
}

export class FacilitatorSchemeHandler {
  private config: FacilitatorConfig;
  private usedPactIds = new Set<string>();

  constructor(config: FacilitatorConfig) {
    this.config = config;
  }

  /**
   * Validates a pact.open transaction for /verify (ROADMAP X-02).
   */
  validatePactVerify(req: PactVerifyRequest): { valid: boolean; error?: string } {
    // 1. Invocation must be pact.open on the configured contract
    if (req.contractId !== this.config.configuredPactContractId) {
      return { valid: false, error: "Contract ID does not match configured pact contract" };
    }
    if (req.functionName && req.functionName !== "open") {
      return { valid: false, error: `Function '${req.functionName}' is not 'open'` };
    }

    // 2. seller == payTo
    if (req.seller !== req.payTo) {
      return { valid: false, error: `seller (${req.seller}) does not match payTo (${req.payTo})` };
    }

    // 3. cap == amount
    // Verified by caller passing exact amount

    // 4. condition_hash == hash(condition): a missing hash is never valid.
    const expectedHash = conditionHash(req.condition);
    if (!req.conditionHash) {
      return { valid: false, error: "Condition hash is required" };
    }
    if (req.conditionHash.toLowerCase() !== expectedHash.toLowerCase()) {
      return { valid: false, error: "Condition hash does not match hash of condition object" };
    }

    // 5. Only token.transfer(buyer -> pact, cap): the source is the buyer,
    // the destination is the configured pact contract, and the amount is the cap.
    if (req.subInvocations) {
      for (const inv of req.subInvocations) {
        if (inv.from !== req.buyer) {
          return { valid: false, error: "Unauthorized transfer: source is not buyer" };
        }
        if (inv.to !== req.contractId) {
          return { valid: false, error: "Unauthorized transfer: destination is not the pact contract" };
        }
        if (inv.amount !== req.amount) {
          return { valid: false, error: "Unauthorized transfer: amount does not match cap" };
        }
      }
    }

    // 6. Facilitator must not be a party (cannot be buyer or seller)
    const facilitatorPub = this.config.facilitatorKeypair.publicKey();
    if (req.buyer === facilitatorPub || req.seller === facilitatorPub) {
      return { valid: false, error: "Facilitator cannot be a party to the pact" };
    }

    // 7. Unused pact_id
    if (this.usedPactIds.has(req.pactId.toLowerCase())) {
      return { valid: false, error: `pact_id ${req.pactId} has already been used` };
    }

    // 8. Seller trustline present
    if (!req.hasSellerTrustline) {
      return { valid: false, error: "Seller does not have a valid trustline for asset" };
    }

    return { valid: true };
  }

  /** Validates a `pact.open` payment and reserves its `pact_id`. Submits nothing (see X-03). */
  async submitSettle(req: PactVerifyRequest): Promise<SettleSubmitResult> {
    const check = this.validatePactVerify(req);
    if (!check.valid) {
      throw new Error(`Facilitator validation failed: ${check.error}`);
    }

    this.usedPactIds.add(req.pactId.toLowerCase());

    return { accepted: true, pactId: req.pactId };
  }

  /**
   * Enforces allow-listed functions in POST /pact/submit (ROADMAP X-04).
   */
  async submitPactAction(req: PactSubmitRequest): Promise<{ ok: boolean }> {
    const isAllowed = (ALLOWED_PACT_SUBMIT_ACTIONS as readonly string[]).includes(req.action);
    if (!isAllowed) {
      throw new Error(`Action '${req.action}' is not in the /pact/submit allow-list`);
    }

    if (!req.pact_id || !/^[0-9a-fA-F]{64}$/.test(req.pact_id)) {
      throw new Error("Invalid or missing pact_id");
    }

    return { ok: true };
  }
}
