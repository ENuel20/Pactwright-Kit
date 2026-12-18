/**
 * Files a dispute: a fresh verdict on the same pact, as the next free `dispute-<n>` milestone (ROADMAP
 * K-26, FR-S6). The verifier judges evidence, not argument, so a dispute carries evidence the verifier
 * can load from its evidence bucket. It answers with a signed envelope, never an on-chain attestation;
 * the seller's refund hook acts on it inside the refund window.
 */
import { VerdictExistsError, type VerdictEvidence, type VerdictOutput } from "@pactwright-kit/adapters";
import type { PactTerms } from "@pactwright-kit/core";
import type { PactwrightConfig } from "./client.ts";

export interface DisputeInput {
  terms: PactTerms;
  /** At least one item, under the verifier's evidence bucket. */
  evidence: VerdictEvidence[];
  deliveryReceipt?: string;
  /** How many milestones to try past the ones already taken. Default 10. */
  maxDisputes?: number;
}

export interface DisputeResult extends VerdictOutput {
  milestone: `dispute-${number}`;
}

export async function dispute(config: PactwrightConfig, input: DisputeInput): Promise<DisputeResult> {
  if (input.evidence.length === 0) throw new Error("a dispute needs at least one evidence item the verifier can load");
  const max = input.maxDisputes ?? 10;
  for (let n = 1; n <= max; n++) {
    const milestone = `dispute-${n}` as const;
    try {
      const out = await config.adapters.verifier.requestVerdict({
        terms: input.terms,
        evidence: input.evidence,
        ...(input.deliveryReceipt ? { deliveryReceipt: input.deliveryReceipt } : {}),
        milestone,
      });
      return { ...out, milestone };
    } catch (e) {
      if (e instanceof VerdictExistsError) continue;
      throw e;
    }
  }
  throw new Error(`pact ${input.terms.pactId} already has ${max} disputes; no further milestone was filed`);
}
