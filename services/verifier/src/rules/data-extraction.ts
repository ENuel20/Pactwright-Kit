/** `data-extraction` rules: structured field extraction with proportional partial payment. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const DATA_EXTRACTION_POLICY_VERSION = "pactwright/data-extraction@1";
const VERIFIER = "rules:data-extraction@1";

const modelOutput = z.object({
  extracted: z.record(z.string(), z.unknown()),
  refusal: z.boolean().default(false),
  notes: z.string().default(""),
});
export type DataExtractionReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("data-extraction"),
  requiredFields: z.array(z.string().min(1)).min(1),
  minPartialRatio: z.number().min(0).max(1).default(0.5),
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string, mandatory = true): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory };
}

function present(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function decideDataExtraction(
  rawOutput: DataExtractionReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const pc = ConditionSchema.safeParse(rawCondition);
  const po = modelOutput.safeParse(rawOutput);
  if (!pc.success || !po.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for data-extraction")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: DATA_EXTRACTION_POLICY_VERSION };
  }
  const c = pc.data;
  const o = po.data;
  if (o.refusal) {
    const criteria = [criterion("refusal", false, "TASK_NOT_DONE", "model refused to read the evidence")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["TASK_NOT_DONE"], policyVersion: DATA_EXTRACTION_POLICY_VERSION };
  }
  const fields = [...new Set(c.requiredFields)];
  const verified = fields.filter((f) => present(o.extracted[f]));
  const ratio = verified.length / fields.length;
  const criteria: CriterionResult[] = fields.map((f) =>
    criterion(`field_${f.slice(0, 24)}`, verified.includes(f), "ITEMS_MISMATCH", verified.includes(f) ? `${f} extracted` : `${f} missing`, false),
  );
  criteria.push(
    criterion(
      "partial_ratio",
      verified.length > 0 && ratio >= c.minPartialRatio,
      "TASK_NOT_DONE",
      `${verified.length}/${fields.length} fields verified (${ratio.toFixed(2)}); minimum partial ratio ${c.minPartialRatio}`,
    ),
  );

  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: DATA_EXTRACTION_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: DATA_EXTRACTION_POLICY_VERSION };
  }
  if (verified.length < fields.length) {
    const prorated = (capStroops * BigInt(verified.length)) / BigInt(fields.length);
    const amount = prorated > 0n ? prorated : 1n;
    return { verdict: "ALLOW", amount, criteria, reasons: ["ITEMS_MISMATCH"], policyVersion: DATA_EXTRACTION_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: DATA_EXTRACTION_POLICY_VERSION };
}

const instructions = [
  "The delivered evidence is a document containing structured entities or table rows.",
  "Extract each required field into `extracted`; leave missing fields out rather than inventing values.",
  "Set refusal=true if the evidence cannot be read. Code decides completeness and payment.",
].join("\n");

export const dataExtraction: RuleSet<typeof modelOutput> = {
  kind: "data-extraction",
  modelOutput,
  instructions,
  decide: decideDataExtraction,
};
