/** Witness-compatible verifier client (MVP). ROADMAP K-13. */
import { verifyEnvelope as checkWitnessEnvelope, type VerificationEnvelope } from "@pactwright-kit/witness-core";
import { fromStroops } from "@pactwright-kit/core";
import type { Verifier, VerdictInput, VerdictOutput } from "../types.ts";

/** The verifier answered, but signed nothing: the pact's silence policy decides. */
export class NoVerdictError extends Error {
  constructor(public readonly reason: string) {
    super(`the verifier signed no verdict (${reason}); the pact's silence policy applies`);
    this.name = "NoVerdictError";
  }
}

/** This pact and milestone already have a verdict; fetch it instead of asking again. */
export class VerdictExistsError extends Error {
  constructor(
    public readonly milestone: string,
    public readonly envelopeSha256: string | undefined,
  ) {
    super(`a verdict for milestone ${milestone} already exists${envelopeSha256 ? ` (envelope ${envelopeSha256})` : ""}`);
    this.name = "VerdictExistsError";
  }
}

/** The verifier refused the request itself (invalid input, terms that disagree with the chain, ...). */
export class VerdictRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly problems: string[] = [],
  ) {
    super(`verifier refused the request: HTTP ${status} ${code}${problems.length ? `: ${problems.join("; ")}` : ""}`);
    this.name = "VerdictRequestError";
  }
}

export interface VerifierWitnessOptions {
  verifierUrl?: string;
  verifierPublicKey?: string;
  fetchImpl?: typeof fetch;
}

export class VerifierWitness implements Verifier {
  private readonly verifierUrl: string;
  private readonly verifierPublicKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: VerifierWitnessOptions) {
    this.verifierUrl = options?.verifierUrl ?? process.env.VERIFIER_URL ?? "https://verifier.pactwright.dev";
    this.verifierPublicKey = options?.verifierPublicKey ?? process.env.VERIFIER_PUBLIC_KEY;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  async requestVerdict(input: VerdictInput): Promise<VerdictOutput> {
    const url = `${this.verifierUrl.replace(/\/$/, "")}/v1/verdicts`;
    const milestone = input.milestone ?? "delivery";
    const createdAt = new Date().toISOString();

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        terms: input.terms,
        // The verifier's schema (Witness `EvidenceItem`) needs every field; fill what the caller left out.
        evidence: input.evidence.map((e) => ({
          type: e.type ?? "document",
          uri: e.uri,
          sha256: e.sha256.toLowerCase(),
          mimeType: e.mimeType,
          uploader: e.uploader ?? input.terms.buyer,
          createdAt: e.createdAt ?? createdAt,
        })),
        ...(input.deliveryReceipt ? { deliveryReceipt: input.deliveryReceipt } : {}),
        milestone,
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      problems?: string[];
      issues?: { message?: string; path?: unknown[] }[];
      envelopeSha256?: string;
      verdict?: null;
      reason?: string;
      receiptOnly?: boolean;
      amount?: string;
      envelopeRef?: string;
      envelope?: { verdict?: { decision?: string } };
      attestation?: unknown;
    };

    if (res.status === 409) throw new VerdictExistsError(milestone, data.envelopeSha256);
    if (res.status === 202) throw new NoVerdictError(data.reason ?? "no_verdict");
    if (!res.ok) {
      const problems = data.problems ?? (data.issues ?? []).map((i) => `${(i.path ?? []).join(".")}: ${i.message ?? "invalid"}`);
      throw new VerdictRequestError(res.status, data.error ?? "error", problems);
    }
    if (data.receiptOnly) throw new NoVerdictError("below_min_amount");

    const decision = data.envelope?.verdict?.decision;
    if (decision !== "ALLOW" && decision !== "DENY") throw new Error("the verifier answered without a decision in its envelope");
    if (!data.envelopeRef) throw new Error("the verifier returned a verdict without an envelope reference");
    if (!data.amount || !/^\d+$/.test(data.amount)) throw new Error("the verifier returned a verdict without an amount");

    return {
      verdict: decision,
      // The verifier speaks stroops; the Kit's public types speak decimal USDC.
      amount: fromStroops(BigInt(data.amount)),
      envelopeRef: data.envelopeRef,
      ...(data.attestation ? { attestation: data.attestation } : {}),
    };
  }

  async verifyEnvelope(envelopeRef: string): Promise<boolean> {
    const url = `${this.verifierUrl.replace(/\/$/, "")}/v1/envelopes/${envelopeRef}`;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: { Accept: "application/json" },
      });
    } catch {
      return false;
    }

    if (!res.ok) return false;

    try {
      const envelope = (await res.json()) as VerificationEnvelope;
      const check = checkWitnessEnvelope(envelope);
      if (!check.ok) return false;
      if (this.verifierPublicKey && envelope.verifier !== this.verifierPublicKey) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}
