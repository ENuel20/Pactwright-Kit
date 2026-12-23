/** `sql-analytics-result` rules: required columns, row bounds, null ratios and freshness bounds. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const SQL_ANALYTICS_RESULT_POLICY_VERSION = "pactwright/sql-analytics-result@1";
const VERIFIER = "rules:sql-analytics-result@1";

const modelOutput = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  latestTimestamp: z.string().optional(),
  refusal: z.boolean().default(false),
  notes: z.string().default(""),
});
export type SqlAnalyticsResultReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("sql-analytics-result"),
  requiredColumns: z.array(z.string().min(1)).min(1),
  minRows: z.number().int().nonnegative().default(0),
  maxRows: z.number().int().nonnegative().optional(),
  keyColumns: z.array(z.string().min(1)).optional(),
  maxNullRatio: z.number().min(0).max(1).default(0),
  minTimestamp: z.string().datetime().optional(),
  maxTimestamp: z.string().datetime().optional(),
}).refine((c) => c.maxRows === undefined || c.minRows <= c.maxRows, { message: "minRows must not exceed maxRows" });

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined;
}

export function decideSqlAnalyticsResult(
  rawOutput: SqlAnalyticsResultReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const pc = ConditionSchema.safeParse(rawCondition);
  const po = modelOutput.safeParse(rawOutput);
  if (!pc.success || !po.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for sql-analytics-result")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: SQL_ANALYTICS_RESULT_POLICY_VERSION };
  }
  const c = pc.data;
  const o = po.data;
  if (o.refusal) {
    const criteria = [criterion("refusal", false, "TASK_NOT_DONE", "model refused to read the result set")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["TASK_NOT_DONE"], policyVersion: SQL_ANALYTICS_RESULT_POLICY_VERSION };
  }
  const columns = new Set(o.columns);
  const missingCols = [...new Set(c.requiredColumns)].filter((col) => !columns.has(col));
  const criteria: CriterionResult[] = [
    criterion("columns", missingCols.length === 0, "CONDITION_MISMATCH", missingCols.length === 0 ? "all required columns present" : `missing columns: ${missingCols.join(", ")}`),
    criterion("min_rows", o.rows.length >= c.minRows, "ITEMS_MISMATCH", `${o.rows.length} rows; minimum ${c.minRows}`),
  ];
  if (c.maxRows !== undefined) {
    criteria.push(criterion("max_rows", o.rows.length <= c.maxRows, "ITEMS_MISMATCH", `${o.rows.length} rows; maximum ${c.maxRows}`));
  }
  const keyCols = c.keyColumns ?? c.requiredColumns;
  for (const key of keyCols) {
    if (!columns.has(key)) continue;
    const nulls = o.rows.filter((r) => isNullish(r[key])).length;
    const ratio = o.rows.length === 0 ? 0 : nulls / o.rows.length;
    criteria.push(
      criterion(
        `null_ratio_${key.slice(0, 20)}`,
        ratio <= c.maxNullRatio,
        "ITEMS_MISMATCH",
        `${key} null ratio ${ratio.toFixed(3)}; maximum ${c.maxNullRatio}`,
      ),
    );
  }
  if (c.minTimestamp !== undefined || c.maxTimestamp !== undefined) {
    const value = o.latestTimestamp;
    const parsed = value ? Date.parse(value) : Number.NaN;
    const min = c.minTimestamp ? Date.parse(c.minTimestamp) : Number.NEGATIVE_INFINITY;
    const max = c.maxTimestamp ? Date.parse(c.maxTimestamp) : Number.POSITIVE_INFINITY;
    const ok = Number.isFinite(parsed) && parsed >= min && parsed <= max;
    criteria.push(criterion("freshness", ok, "TASK_NOT_DONE", ok ? `latest timestamp ${value} is within bounds` : `latest timestamp ${value ?? "missing"} is missing or outside the allowed bounds`));
  }
  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: SQL_ANALYTICS_RESULT_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: SQL_ANALYTICS_RESULT_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: SQL_ANALYTICS_RESULT_POLICY_VERSION };
}

const instructions = [
  "The delivered evidence is a SQL analytics result set.",
  "Report its column names, rows as objects, the latest timestamp present in the freshness column if any,",
  "and whether reading was refused. Do not decide; code checks columns, bounds and null ratios.",
].join("\n");

export const sqlAnalyticsResult: RuleSet<typeof modelOutput> = {
  kind: "sql-analytics-result",
  modelOutput,
  instructions,
  decide: decideSqlAnalyticsResult,
};
