/**
 * Automatic permissionless `release` fallback helper (`reclaimExpiredPact`, Issue #279).
 *
 * Checks the pact's on-chain state and current ledger locally against the contract's
 * three release conditions (ARCHITECTURE_ESSENTIALS §4) before submitting `release`
 * via `/pact/submit`, avoiding wasted sponsored transactions.
 *
 * Eligible conditions for `release`:
 * 1. State is `Denied`
 * 2. State is `Funded` AND `!metered` AND `silence == Refund` AND `ledger > verdict_deadline`
 * 3. State is `Funded` OR `Allowed` AND `ledger > settle_deadline`
 */
import { xdr } from "@stellar/stellar-sdk";
import {
  submitPactCall,
  type PactSubmitOptions,
  type PactSubmitResult,
} from "@pactwright-kit/contracts-client/submit";
import type { PactwrightConfig } from "./client.ts";
import {
  rpcPactReader,
  type OnChainState,
  type PactChainReader,
  type RawPact,
} from "./pact-read.ts";

export type ReclaimCondition =
  "denied" | "verdict_deadline_silence_refund" | "settle_deadline_expired";

export type ReleaseEligibility =
  | { eligible: true; condition: ReclaimCondition; state: OnChainState; reason: string }
  | { eligible: false; state?: OnChainState; reason: string };

export interface ReclaimOptions {
  /** Override chain reader (defaults to `config.chainReader ?? rpcPactReader(config)`). */
  chainReader?: PactChainReader;
  /** Override facilitator URL (defaults to `config.facilitatorUrl ?? config.network.facilitatorUrl`). */
  facilitatorUrl?: string;
  /** Optional facilitator API key sent as `Authorization: Bearer ...`. */
  apiKey?: string;
  /** Override pact contract ID (defaults to `config.network.pactContract`). */
  pactContractId?: string;
  fetchImpl?: typeof fetch;
  /** Injectable submit function for testing (defaults to `submitPactCall`). */
  submitFn?: (
    fn: "release",
    args: Array<{ toXDR(): Buffer }>,
    options: PactSubmitOptions,
  ) => Promise<PactSubmitResult>;
}

export type ReclaimResult =
  | {
      reclaimed: true;
      pactId: string;
      condition: ReclaimCondition;
      state: OnChainState;
      ledger: number;
      transaction: string;
      reason: string;
      feeStroops?: number;
    }
  | {
      reclaimed: false;
      pactId: string;
      reason: string;
      state?: OnChainState;
      ledger?: number;
    };

const STATES: Record<number, OnChainState> = {
  1: "funded",
  2: "allowed",
  3: "denied",
  4: "settled",
  5: "released",
};

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Pure local check of whether a pact is eligible for permissionless `release` at `ledger`.
 * Mirrors the contract's strict ledger comparisons and fails closed on unknown states or invalid ledgers.
 */
export function checkReleaseEligibility(pact: RawPact, ledger: number): ReleaseEligibility {
  if (!Number.isSafeInteger(ledger) || ledger < 0) {
    return { eligible: false, reason: `invalid ledger sequence: ${String(ledger)}` };
  }

  const state = STATES[pact.state];
  if (!state) {
    return { eligible: false, reason: `unknown on-chain pact state: ${String(pact.state)}` };
  }

  if (pact.silence !== 1 && pact.silence !== 2) {
    return {
      eligible: false,
      state,
      reason: `unknown silence policy value: ${String(pact.silence)}`,
    };
  }

  if (state === "settled" || state === "released") {
    return {
      eligible: false,
      state,
      reason: `pact is already in terminal state "${state}"; nothing to release`,
    };
  }

  // Condition 1: Denied -> immediately eligible at any ledger
  if (state === "denied") {
    return {
      eligible: true,
      condition: "denied",
      state,
      reason: "pact was denied by verifier; eligible for immediate release",
    };
  }

  // Condition 3: Funded or Allowed past settle_deadline (strict >)
  if (ledger > pact.settleDeadline) {
    return {
      eligible: true,
      condition: "settle_deadline_expired",
      state,
      reason: `ledger ${ledger} is past settle_deadline ${pact.settleDeadline}; eligible for release`,
    };
  }

  // Condition 2: Funded + non-metered + Silence::Refund (1) past verdict_deadline (strict >)
  if (state === "funded" && !pact.metered && pact.silence === 1 && ledger > pact.verdictDeadline) {
    return {
      eligible: true,
      condition: "verdict_deadline_silence_refund",
      state,
      reason: `ledger ${ledger} is past verdict_deadline ${pact.verdictDeadline} under Silence::Refund; eligible for release`,
    };
  }

  if (state === "funded" && !pact.metered && pact.silence === 1) {
    return {
      eligible: false,
      state,
      reason: `not eligible yet: awaiting verdict until after verdict_deadline (ledger ${pact.verdictDeadline}, current ${ledger})`,
    };
  }

  if (state === "funded" && !pact.metered && pact.silence === 2 && ledger > pact.verdictDeadline) {
    return {
      eligible: false,
      state,
      reason: `not eligible yet: Silence::Pay pact between verdict_deadline (${pact.verdictDeadline}) and settle_deadline (${pact.settleDeadline})`,
    };
  }

  return {
    eligible: false,
    state,
    reason: `not eligible yet: release opens after settle_deadline (ledger ${pact.settleDeadline}, current ${ledger})`,
  };
}

/**
 * Checks on-chain pact state and current ledger locally, and submits a sponsored
 * permissionless `release` transaction via `/pact/submit` ONLY when eligible.
 * Fails closed on malformed pact IDs, missing pacts, missing configuration, or
 * ineligible pacts without submitting any transaction.
 */
export async function reclaimExpiredPact(
  config: PactwrightConfig,
  pactId: string,
  options?: ReclaimOptions,
): Promise<ReclaimResult> {
  if (typeof pactId !== "string") {
    throw new Error("Invalid pactId: expected a 64-character hex string");
  }
  const normalizedId = pactId.trim().toLowerCase();
  if (!HEX64.test(normalizedId)) {
    throw new Error(
      `Invalid pactId ${JSON.stringify(pactId)}: expected 64 lowercase hex characters`,
    );
  }

  const reader = options?.chainReader ?? config.chainReader ?? rpcPactReader(config);
  const [raw, ledger] = await Promise.all([reader.getPact(normalizedId), reader.latestLedger()]);

  if (!raw) {
    return {
      reclaimed: false,
      pactId: normalizedId,
      ledger,
      reason: `pact ${normalizedId} was not found on-chain`,
    };
  }

  const eligibility = checkReleaseEligibility(raw, ledger);
  if (!eligibility.eligible) {
    return {
      reclaimed: false,
      pactId: normalizedId,
      state: eligibility.state,
      ledger,
      reason: eligibility.reason,
    };
  }

  const pactContractId = options?.pactContractId ?? config.network.pactContract;
  if (!pactContractId) {
    throw new Error("Cannot submit release: network.pactContract is not configured");
  }

  const facilitatorUrl =
    options?.facilitatorUrl ?? config.facilitatorUrl ?? config.network.facilitatorUrl;
  if (!facilitatorUrl) {
    throw new Error("Cannot submit release: facilitatorUrl is not configured");
  }

  const network = config.network.network === "pubnet" ? "stellar:pubnet" : "stellar:testnet";
  const submit = options?.submitFn ?? submitPactCall;
  const pactIdArg = xdr.ScVal.scvBytes(Buffer.from(normalizedId, "hex"));

  const submitted = await submit("release", [pactIdArg], {
    facilitatorUrl,
    apiKey: options?.apiKey,
    network,
    rpcUrl: config.network.rpcUrl,
    pactContractId,
    fetchImpl: options?.fetchImpl ?? config.fetchImpl,
  });

  return {
    reclaimed: true,
    pactId: normalizedId,
    condition: eligibility.condition,
    state: eligibility.state,
    ledger,
    transaction: submitted.transaction,
    reason: eligibility.reason,
    ...(submitted.feeStroops !== undefined ? { feeStroops: submitted.feeStroops } : {}),
  };
}
