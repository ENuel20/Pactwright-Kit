/**
 * `code.review` rules (ROADMAP P9-09).
 *
 * Second condition kind in the verifier.
 * Condition: `{ kind: "code.review", minCoveragePct: number, maxCriticalIssues?: number }`.
 */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const CODE_REVIEW_POLICY_VERSION = "pactwright/code.review@1";
const VERIFIER = "rules:code.review@1";

const modelOutput = z.object({
  syntaxValid: z.boolean(),
  testsPassing: z.boolean(),
  coveragePct: z.number().int().min(0).max(100),
  criticalIssues: z.number().int().nonnegative(),
  notes: z.string(),
  refusal: z.boolean().default(false),
});
export type CodeReviewReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("code.review"),
  minCoveragePct: z.number().int().min(1).max(100).default(80),
  maxCriticalIssues: z.number().int().nonnegative().default(0),
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string, mandatory = true): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory };
}

export function decideCodeReview(
  output: CodeReviewReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const parsed = ConditionSchema.safeParse(rawCondition);
  const parsedOutput = modelOutput.safeParse(output);
  if (!parsed.success || !parsedOutput.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is not valid for code.review")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: CODE_REVIEW_POLICY_VERSION };
  }

  const condition = parsed.data;
  const reading = parsedOutput.data;
  if (reading.refusal) {
    const criteria = [criterion("refusal", false, "TASK_NOT_DONE", "model refused to read the evidence")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["TASK_NOT_DONE"], policyVersion: CODE_REVIEW_POLICY_VERSION };
  }

  const criteria: CriterionResult[] = [
    criterion("syntax_valid", reading.syntaxValid, "TASK_NOT_DONE", "code syntax is valid without compiler errors"),
    criterion("tests_passing", reading.testsPassing, "TASK_NOT_DONE", "all automated tests are passing"),
    criterion(
      "critical_issues",
      reading.criticalIssues <= condition.maxCriticalIssues,
      "TASK_NOT_DONE",
      `${reading.criticalIssues} critical issues detected, max allowed is ${condition.maxCriticalIssues}`,
    ),
    criterion(
      "test_coverage",
      reading.coveragePct >= condition.minCoveragePct,
      "ITEMS_MISMATCH",
      `achieved ${reading.coveragePct}% coverage of ${condition.minCoveragePct}% required`,
      false, // non-mandatory -> pro-rata payment
    ),
  ];

  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: CODE_REVIEW_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: CODE_REVIEW_POLICY_VERSION };
  }

  // Calculate pro-rata payment if test coverage is below required
  const coverageRatio = BigInt(Math.min(reading.coveragePct, condition.minCoveragePct));
  const prorated = (capStroops * coverageRatio) / BigInt(condition.minCoveragePct);
  const amount = prorated > 0n ? prorated : 1n;
  const reasons: ReasonCode[] = amount < capStroops ? ["ITEMS_MISMATCH"] : witness.reasons;

  return { verdict: "ALLOW", amount, criteria, reasons, policyVersion: CODE_REVIEW_POLICY_VERSION };
}

export const codeReview: RuleSet<typeof modelOutput> = {
  kind: "code.review",
  modelOutput,
  decide: decideCodeReview,
};
