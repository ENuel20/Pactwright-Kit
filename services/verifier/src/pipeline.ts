/**
 * delivery receipt → evidence hash check → model reads (structured output) → rules decide
 * → envelope (+ attestation for escrow). ROADMAP V-02. Core-team-only path.
 *
 * A model refusal (stop_reason "refusal") yields no verdict: the pact falls back to its
 * silence policy rather than guessing.
 */
import { createHash } from "node:crypto";
import type { z } from "zod";
import { deliveryMessage, toStroops, type PactTerms } from "@pactwright-kit/core";
import { Keypair, StrKey } from "@stellar/stellar-base";
import type { EvidenceItem, VerdictEnvelope } from "./types.ts";
import { getRuleSet } from "./rules/index.ts";
import { getModelFreeRuleSet } from "./rules/model-free.ts";
import { llmAdapter } from "./models/llm.ts";
import type { ModelAdapter, ModelReading } from "./models/types.ts";
import { signVerdict } from "./sign.ts";
import type { RuleDecision } from "./rules/types.ts";
import { challengeNonDelivery } from "./non-delivery.ts";
import { awaitWithDeadline, createDeadlineGuard, type DeadlineGuard } from "./deadline-guard.ts";

export interface PipelineInput {
  terms: PactTerms;
  evidence: EvidenceItem[];
  deliveryReceipt?: string;
  milestone: "delivery" | `dispute-${number}`;
  minAmount?: string;
  /** Correlates every log line written while handling one HTTP request. */
  requestId?: string;
}

export interface PipelineResult {
  envelope?: VerdictEnvelope;
  /** `verdict-v1 sha256=<hex> uri=<uri>` */
  envelopeRef?: string;
  /** Escrow only: base64 XDR attestation + signature. */
  attestation?: { xdr: string; signature: string };
  /** Stroops owed to the seller (partial delivery). */
  amount: bigint;
  /** True when pact is below verify.minAmount threshold (receipt only, no envelope). */
  receiptOnly?: boolean;
}

export interface PipelineOptions {
  verifierKey?: Keypair;
  modelAdapter?: ModelAdapter;
  fetchImpl?: typeof fetch;
  evidenceLoader?: (item: EvidenceItem) => Promise<Uint8Array>;
  ledgerSeq?: number;
  /** The pact's `verdict_deadline` read from the chain; wins over the one in the request's terms. */
  verdictDeadline?: number;
  settledLedger?: number;
  /** Public base URL serving `/v1/envelopes/<sha256>`, used in envelope references. */
  envelopeBaseUrl?: string;
  /** How long to wait for the seller's delivery challenge answer. */
  nonDeliveryTimeoutMs?: number;
  /**
   * The pact's own seller's challenge endpoint, from a source the requester can't edit (ADR-020).
   * Without it, a request with no delivery receipt gets no verdict.
   */
  sellerWebhookUrl?: string;
}

export function parseDeliveryHeader(header: string): { bodySha256: string; signature: string } | null {
  const match = header.match(/sha256=([0-9a-fA-F]{64});\s*sig=([A-Za-z0-9+/=]+)/);
  if (!match || !match[1] || !match[2]) return null;
  return { bodySha256: match[1].toLowerCase(), signature: match[2] };
}

export async function runPipeline(
  input: PipelineInput,
  options?: PipelineOptions,
): Promise<PipelineResult | "no-verdict" | "no-delivery-receipt"> {
  const { terms, evidence, milestone } = input;
  // Fail closed before any chain/network work, signing or LLM call when the pact can no longer
  // record a verdict on-chain. A deadline requires the current ledger to check it. Only the delivery
  // verdict is recorded on-chain; disputes are judged after the deadline, inside the refund window.
  let deadlineGuard: DeadlineGuard | undefined;
  const verdictDeadline = options?.verdictDeadline ?? terms.verdictDeadline;
  if (milestone === "delivery" && verdictDeadline !== undefined) {
    if (options?.ledgerSeq === undefined) {
      throw new TypeError("ledgerSeq is required to check verdictDeadline");
    }
    deadlineGuard = createDeadlineGuard(verdictDeadline, options.ledgerSeq);
    deadlineGuard.assertActive();
  }
  console.info(JSON.stringify({ level: "info", msg: "verdict pipeline start", requestId: input.requestId ?? null, pactId: terms.pactId }));
  let deliveryReceipt = input.deliveryReceipt;

  // Resolve verifier signing key
  let verifierKey = options?.verifierKey;
  if (!verifierKey) {
    const secret = process.env.VERIFIER_SECRET_KEY;
    // Never sign with a throwaway key: its verdicts would be rejected on-chain or, worse, trusted.
    if (!secret) throw new Error("VERIFIER_SECRET_KEY is not set");
    verifierKey = Keypair.fromSecret(secret);
  }

  const model = options?.modelAdapter ?? llmAdapter;
  const capStroops = toStroops(terms.cap);

  // Check refund window for disputes (ROADMAP P7-05, FR-S6)
  if (milestone.startsWith("dispute-") && terms.refundWindowLedgers && options?.settledLedger && options?.ledgerSeq) {
    if (options.ledgerSeq > options.settledLedger + terms.refundWindowLedgers) {
      const expiredDecision: RuleDecision = {
        verdict: "DENY",
        amount: 0n,
        criteria: [
          {
            id: "refund_window",
            verifier: verifierKey.publicKey(),
            result: "FAIL",
            code: "EVIDENCE_OUT_OF_WINDOW",
            reason: `Dispute submitted after refund window closed (${options.ledgerSeq} > ${options.settledLedger} + ${terms.refundWindowLedgers})`,
            mandatory: true,
          },
        ],
        reasons: ["EVIDENCE_OUT_OF_WINDOW"],
        policyVersion: "pactwright/dispute@1",
      };

      const signRes = await signVerdict({
        terms,
        decision: expiredDecision,
        evidence,
        verifierKey,
        milestone,
        ledgerSeq: options.ledgerSeq,
        envelopeBaseUrl: options.envelopeBaseUrl,
      });

      return {
        envelope: signRes.envelope,
        envelopeRef: signRes.envelopeRef,
        amount: 0n,
      };
    }
  }

  // 1. Delivery receipt check
  if (!deliveryReceipt) {
    // Challenge seller for delivery receipt
    const challengeRes = await challengeNonDelivery(terms.pactId, {
      ...(options?.sellerWebhookUrl ? { sellerWebhookUrl: options.sellerWebhookUrl } : {}),
      fetchImpl: options?.fetchImpl,
      timeoutMs: options?.nonDeliveryTimeoutMs,
    });
    if (challengeRes.status === "delivered" && challengeRes.deliveryReceipt) {
      deliveryReceipt = challengeRes.deliveryReceipt;
    } else if (challengeRes.status === "unanswered") {
      // ADR-020: without an answer from the pact's own seller there is no verdict; escrow falls to
      // its silence policy. Signing DENY here would let anyone refund a pact the seller delivered.
      return "no-delivery-receipt";
    } else {
      // The seller's own endpoint answered without a receipt: non-delivery DENY (FR-V6)
      const denyDecision: RuleDecision = {
        verdict: "DENY",
        amount: 0n,
        criteria: [
          {
            id: "delivery_receipt",
            verifier: verifierKey.publicKey(),
            result: "FAIL",
            code: "TASK_NOT_DONE",
            reason: challengeRes.reason ?? "No delivery receipt provided by seller",
            mandatory: true,
          },
        ],
        reasons: ["TASK_NOT_DONE"],
        policyVersion: "pactwright/delivery@1",
      };

      const signRes = await signVerdict({
        terms,
        decision: denyDecision,
        evidence,
        verifierKey,
        milestone,
        ledgerSeq: options?.ledgerSeq,
        envelopeBaseUrl: options?.envelopeBaseUrl,
      });

      return {
        envelope: signRes.envelope,
        envelopeRef: signRes.envelopeRef,
        attestation: signRes.attestation,
        amount: 0n,
      };
    }
  }

  // Verify delivery receipt format
  const parsedReceipt = parseDeliveryHeader(deliveryReceipt);
  if (!parsedReceipt) {
    const denyDecision: RuleDecision = {
      verdict: "DENY",
      amount: 0n,
      criteria: [
        {
          id: "delivery_receipt",
          verifier: verifierKey.publicKey(),
          result: "FAIL",
          code: "MERCHANT_MISMATCH",
          reason: "Delivery receipt format invalid or signature missing",
          mandatory: true,
        },
      ],
      reasons: ["MERCHANT_MISMATCH"],
      policyVersion: "pactwright/delivery@1",
    };

    const signRes = await signVerdict({
      terms,
      decision: denyDecision,
      evidence,
      verifierKey,
      milestone,
      ledgerSeq: options?.ledgerSeq,
      envelopeBaseUrl: options?.envelopeBaseUrl,
    });

    return {
      envelope: signRes.envelope,
      envelopeRef: signRes.envelopeRef,
      attestation: signRes.attestation,
      amount: 0n,
    };
  }

  // The receipt must be signed by the seller's declared delivery key (FR-V2, ARCHITECTURE §4.3)
  // and cover a body the buyer actually submitted as evidence.
  const receiptProblem = checkDeliveryReceipt(terms, parsedReceipt, evidence);
  if (receiptProblem) {
    const signRes = await signVerdict({
      terms,
      decision: {
        verdict: "DENY",
        amount: 0n,
        criteria: [
          {
            id: "delivery_receipt",
            verifier: verifierKey.publicKey(),
            result: "FAIL",
            code: "MERCHANT_MISMATCH",
            reason: receiptProblem,
            mandatory: true,
          },
        ],
        reasons: ["MERCHANT_MISMATCH"],
        policyVersion: "pactwright/delivery@1",
      },
      evidence,
      verifierKey,
      milestone,
      ledgerSeq: options?.ledgerSeq,
      envelopeBaseUrl: options?.envelopeBaseUrl,
    });
    return { envelope: signRes.envelope, envelopeRef: signRes.envelopeRef, attestation: signRes.attestation, amount: 0n };
  }

  // V-09: Below verify.minAmount, skip model verification; return receipt-only outcome.
  const minAmount = input.minAmount ?? terms.verify?.minAmount;
  if (minAmount) {
    const minStroops = toStroops(minAmount);
    if (capStroops < minStroops) {
      return {
        receiptOnly: true,
        amount: capStroops,
      };
    }
  }

  // 2. Evidence hash verification
  const evidencePayloads: { mimeType: string; data: Uint8Array }[] = [];
  for (const item of evidence) {
    if (!/^[0-9a-f]{64}$/i.test(item.sha256)) {
      const denyDecision: RuleDecision = {
        verdict: "DENY",
        amount: 0n,
        criteria: [
          {
            id: "evidence_hash",
            verifier: verifierKey.publicKey(),
            result: "FAIL",
            code: "CONDITION_MISMATCH",
            reason: `Invalid evidence sha256 format for URI ${item.uri}`,
            mandatory: true,
          },
        ],
        reasons: ["CONDITION_MISMATCH"],
        policyVersion: "pactwright/evidence@1",
      };

      const signRes = await signVerdict({
        terms,
        decision: denyDecision,
        evidence,
        verifierKey,
        milestone,
        ledgerSeq: options?.ledgerSeq,
        envelopeBaseUrl: options?.envelopeBaseUrl,
      });

      return {
        envelope: signRes.envelope,
        envelopeRef: signRes.envelopeRef,
        attestation: signRes.attestation,
        amount: 0n,
      };
    }

    if (options?.evidenceLoader) {
      const data = await options.evidenceLoader(item);
      const computedHash = createHash("sha256").update(data).digest("hex");
      if (computedHash.toLowerCase() !== item.sha256.toLowerCase()) {
        const denyDecision: RuleDecision = {
          verdict: "DENY",
          amount: 0n,
          criteria: [
            {
              id: "evidence_hash",
              verifier: verifierKey.publicKey(),
              result: "FAIL",
              code: "CONDITION_MISMATCH",
              reason: `Evidence hash mismatch for ${item.uri}: computed ${computedHash}, expected ${item.sha256}`,
              mandatory: true,
            },
          ],
          reasons: ["CONDITION_MISMATCH"],
          policyVersion: "pactwright/evidence@1",
        };

        const signRes = await signVerdict({
          terms,
          decision: denyDecision,
          evidence,
          verifierKey,
          milestone,
          ledgerSeq: options?.ledgerSeq,
          envelopeBaseUrl: options?.envelopeBaseUrl,
        });

        return {
          envelope: signRes.envelope,
          envelopeRef: signRes.envelopeRef,
          attestation: signRes.attestation,
          amount: 0n,
        };
      }
      evidencePayloads.push({ mimeType: item.mimeType, data });
    } else {
      evidencePayloads.push({
        mimeType: item.mimeType,
        data: Buffer.from(`evidence for ${item.uri}`),
      });
    }
  }

  // 3. Select rule set by condition.kind
  const kind = String(terms.condition["kind"] ?? "document.translation");

  // 3a. Conditions decided without a model (V-16): the delivered body, bound by the receipt, decides.
  const modelFree = getModelFreeRuleSet(kind);
  if (modelFree) {
    const deliveredIndex = evidence.findIndex((e) => e.sha256.toLowerCase() === parsedReceipt.bodySha256);
    // Bytes count only when they were loaded and checked against their hash above; the placeholder
    // payload used without a loader is not the delivery.
    const bytes = options?.evidenceLoader && deliveredIndex >= 0 ? (evidencePayloads[deliveredIndex]?.data ?? null) : null;
    const decided = modelFree.decide({ bodySha256: parsedReceipt.bodySha256, bytes }, terms.condition, capStroops);
    if ("needs" in decided) return "no-verdict";
    const signed = await signVerdict({
      terms,
      decision: decided,
      evidence,
      verifierKey,
      milestone,
      ledgerSeq: options?.ledgerSeq,
      envelopeBaseUrl: options?.envelopeBaseUrl,
    });
    return { envelope: signed.envelope, envelopeRef: signed.envelopeRef, attestation: signed.attestation, amount: decided.amount };
  }

  const ruleSet = getRuleSet(kind);
  if (!ruleSet) {
    const denyDecision: RuleDecision = {
      verdict: "DENY",
      amount: 0n,
      criteria: [
        {
          id: "condition_kind",
          verifier: verifierKey.publicKey(),
          result: "FAIL",
          code: "CONDITION_MISMATCH",
          reason: `No verifier rule set registered for condition kind "${kind}"`,
          mandatory: true,
        },
      ],
      reasons: ["CONDITION_MISMATCH"],
      policyVersion: "pactwright/rules@1",
    };

    const signRes = await signVerdict({
      terms,
      decision: denyDecision,
      evidence,
      verifierKey,
      milestone,
      ledgerSeq: options?.ledgerSeq,
      envelopeBaseUrl: options?.envelopeBaseUrl,
    });

    return {
      envelope: signRes.envelope,
      envelopeRef: signRes.envelopeRef,
      attestation: signRes.attestation,
      amount: 0n,
    };
  }

  // 4. Model reads evidence into structured output, bounded by the pact's remaining deadline headroom.
  const instructions = `${ruleSet.instructions ? `${ruleSet.instructions}\n\n` : ""}Evaluate delivered evidence for condition ${JSON.stringify(terms.condition)}`;
  const reading = await readModelWithDeadline(
    model,
    ruleSet.modelOutput,
    instructions,
    evidencePayloads,
    deadlineGuard,
  );

  if (reading === "refusal") {
    // A model refusal yields no verdict (silence policy applies)
    return "no-verdict";
  }

  // 5. Deterministic rule evaluation
  const decision = ruleSet.decide(reading.output, terms.condition, capStroops);

  // 6. Sign envelope and attestation
  const signRes = await signVerdict({
    terms,
    decision,
    evidence,
    verifierKey,
    milestone,
    ledgerSeq: options?.ledgerSeq,
    envelopeBaseUrl: options?.envelopeBaseUrl,
  });

  return {
    envelope: signRes.envelope,
    envelopeRef: signRes.envelopeRef,
    attestation: signRes.attestation,
    amount: decision.amount,
  };
}

/** Runs one model read with its AbortSignal timeout capped to the remaining verdict headroom. */
async function readModelWithDeadline<S extends z.ZodType>(
  model: ModelAdapter,
  schema: S,
  instructions: string,
  evidence: { mimeType: string; data: Uint8Array }[],
  guard?: DeadlineGuard,
): Promise<ModelReading<z.infer<S>> | "refusal"> {
  if (!guard) return await model.read(schema, instructions, evidence);
  guard.assertActive();
  const deadline = guard.createSignal();
  try {
    const pending = model.read(schema, instructions, evidence, {
      signal: deadline.signal,
      timeoutMs: deadline.timeoutMs,
    });
    return await awaitWithDeadline(pending, deadline.signal);
  } finally {
    deadline.dispose();
  }
}

/** Returns why a parsed delivery receipt is unacceptable, or null when it is valid. */
export function checkDeliveryReceipt(
  terms: PactTerms,
  receipt: { bodySha256: string; signature: string },
  evidence: EvidenceItem[],
): string | null {
  if (!terms.deliveryKey) return "pact terms carry no seller delivery key";
  const signature = Buffer.from(receipt.signature, "base64");
  if (signature.length !== 64) return "delivery receipt signature is not 64 bytes";
  const sellerKey = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(terms.deliveryKey, "hex")));
  const digest = Buffer.from(deliveryMessage(terms.pactId, receipt.bodySha256));
  if (!sellerKey.verify(digest, signature)) return "delivery receipt is not signed by the seller's delivery key";
  if (!evidence.some((e) => e.sha256.toLowerCase() === receipt.bodySha256)) {
    return "no evidence item matches the body hash in the delivery receipt";
  }
  return null;
}
