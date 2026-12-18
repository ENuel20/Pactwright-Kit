/** `security-audit-report` rules: required sections, findings, critical issues and commit binding. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const SECURITY_AUDIT_REPORT_POLICY_VERSION = "pactwright/security-audit-report@1";
const VERIFIER = "rules:security-audit-report@1";

const modelOutput = z.object({
  sections: z.array(z.string()),
  findingsCount: z.number().int().nonnegative(),
  criticalIssues: z.number().int().nonnegative(),
  commitHash: z.string(),
  verifiedCommit: z.boolean(),
  notes: z.string(),
});
export type SecurityAuditReportReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("security-audit-report"),
  requiredSections: z.array(z.string().min(1)).min(1).default(["scope", "findings", "remediation"]),
  minFindings: z.number().int().nonnegative().default(1),
  maxCriticalIssues: z.number().int().nonnegative().default(0),
  expectedCommit: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
  requireVerifiedCommit: z.boolean().default(true),
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

export function decideSecurityAuditReport(
  rawOutput: SecurityAuditReportReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const parsedCondition = ConditionSchema.safeParse(rawCondition);
  const parsedOutput = modelOutput.safeParse(rawOutput);
  if (!parsedCondition.success || !parsedOutput.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for security-audit-report")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: SECURITY_AUDIT_REPORT_POLICY_VERSION };
  }
  const condition = parsedCondition.data;
  const output = parsedOutput.data;
  const present = new Set(output.sections.map((s) => s.trim().toLowerCase()));
  const missing = condition.requiredSections.filter((s) => !present.has(s.trim().toLowerCase()));
  const commitOk =
    (!condition.requireVerifiedCommit || (output.verifiedCommit && output.commitHash.trim().length > 0)) &&
    (!condition.expectedCommit || output.commitHash.toLowerCase() === condition.expectedCommit.toLowerCase());

  const criteria: CriterionResult[] = [
    criterion("sections", missing.length === 0, "TASK_NOT_DONE", missing.length === 0 ? "all required sections are present" : `missing sections: ${missing.join(", ")}`),
    criterion("findings", output.findingsCount >= condition.minFindings, "ITEMS_MISMATCH", `${output.findingsCount} findings; at least ${condition.minFindings} required`),
    criterion("critical_issues", output.criticalIssues <= condition.maxCriticalIssues, "TASK_NOT_DONE", `${output.criticalIssues} critical issues; at most ${condition.maxCriticalIssues} allowed`),
    criterion("commit", commitOk, "CONDITION_MISMATCH", commitOk ? "audit is bound to the required commit" : "audit commit is not verified or does not match"),
  ];
  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: SECURITY_AUDIT_REPORT_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: SECURITY_AUDIT_REPORT_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: SECURITY_AUDIT_REPORT_POLICY_VERSION };
}

const instructions = [
  "The delivered evidence is a security audit report.",
  "Report its section names, number of findings, number of critical issues, the audited commit hash,",
  "whether the commit was independently verified, and one short note. Do not decide the verdict.",
].join("\n");

export const securityAuditReport: RuleSet<typeof modelOutput> = {
  kind: "security-audit-report",
  modelOutput,
  instructions,
  decide: decideSecurityAuditReport,
};
