/** `summarization-quality` rules: length, language, citation, coverage and faithfulness checks. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const SUMMARIZATION_QUALITY_POLICY_VERSION = "pactwright/summarization-quality@1";
const VERIFIER = "rules:summarization-quality@1";

const modelOutput = z.object({
  detectedLanguage: z.string(),
  wordCount: z.number().int().nonnegative(),
  citationCount: z.number().int().nonnegative(),
  coverageScore: z.number().min(0).max(1),
  faithful: z.boolean(),
  redundancyRatio: z.number().min(0).max(1),
  notes: z.string(),
});
export type SummarizationQualityReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("summarization-quality"),
  minWords: z.number().int().min(1).default(1),
  maxWords: z.number().int().min(1),
  targetLanguage: z.string().regex(/^[a-z]{2}$/i),
  requireCitations: z.boolean().default(false),
  minCoverageScore: z.number().min(0).max(1).default(0.7),
}).refine((c) => c.minWords <= c.maxWords, { message: "minWords must not exceed maxWords" });

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function baseLanguage(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? "";
}

export function decideSummarizationQuality(
  rawOutput: SummarizationQualityReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const parsedCondition = ConditionSchema.safeParse(rawCondition);
  const parsedOutput = modelOutput.safeParse(rawOutput);
  if (!parsedCondition.success || !parsedOutput.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for summarization-quality")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: SUMMARIZATION_QUALITY_POLICY_VERSION };
  }
  const condition = parsedCondition.data;
  const output = parsedOutput.data;
  const criteria: CriterionResult[] = [
    criterion("language", baseLanguage(output.detectedLanguage) === condition.targetLanguage.toLowerCase(), "CONDITION_MISMATCH", `detected "${output.detectedLanguage}", required "${condition.targetLanguage}"`),
    criterion("word_count", output.wordCount >= condition.minWords && output.wordCount <= condition.maxWords, "ITEMS_MISMATCH", `${output.wordCount} words; required ${condition.minWords}..${condition.maxWords}`),
    criterion("coverage", output.coverageScore >= condition.minCoverageScore, "TASK_NOT_DONE", `coverage ${output.coverageScore}, required at least ${condition.minCoverageScore}`),
    criterion("faithfulness", output.faithful, "TASK_NOT_DONE", "summary is faithful to the source"),
    criterion("redundancy", output.redundancyRatio <= 0.5, "TASK_NOT_DONE", `redundancy ratio ${output.redundancyRatio} exceeds 0.5`),
  ];
  if (condition.requireCitations) {
    criteria.push(criterion("citations", output.citationCount > 0, "TASK_NOT_DONE", `${output.citationCount} citations; at least one required`));
  }
  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: SUMMARIZATION_QUALITY_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: SUMMARIZATION_QUALITY_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: SUMMARIZATION_QUALITY_POLICY_VERSION };
}

const instructions = [
  "The first evidence item is the source text and the last is the delivered summary.",
  "Report the summary's detected language, word count, citation count, key-point coverage score (0..1),",
  "whether it is faithful to the source, and the fraction of near-duplicate sentences (redundancyRatio).",
].join("\n");

export const summarizationQuality: RuleSet<typeof modelOutput> = {
  kind: "summarization-quality",
  modelOutput,
  instructions,
  decide: decideSummarizationQuality,
};
