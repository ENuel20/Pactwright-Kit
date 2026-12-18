/** `api-sla-response` rules: deterministic HTTP payload and latency checks. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const API_SLA_RESPONSE_POLICY_VERSION = "pactwright/api-sla-response@1";
const VERIFIER = "rules:api-sla-response@1";

const modelOutput = z.object({
  contentType: z.string(),
  bodyText: z.string(),
  statusCode: z.number().int().min(100).max(599),
  latencyMs: z.number().nonnegative(),
  notes: z.string(),
});
export type ApiSlaResponseReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("api-sla-response"),
  contentType: z.string().min(1).optional(),
  mustBeNonEmpty: z.boolean().default(true),
  forbiddenPatterns: z.array(z.string().min(1)).default([]),
  requiredJsonPaths: z.array(z.string().min(1)).default([]),
  maxLatencyMs: z.number().nonnegative().optional(),
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function hasPath(root: unknown, path: string): boolean {
  let cur: unknown = root;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return false;
    if (!(key in (cur as Record<string, unknown>))) return false;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur !== undefined && cur !== null;
}

export function decideApiSlaResponse(
  rawOutput: ApiSlaResponseReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const pc = ConditionSchema.safeParse(rawCondition);
  const po = modelOutput.safeParse(rawOutput);
  if (!pc.success || !po.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for api-sla-response")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: API_SLA_RESPONSE_POLICY_VERSION };
  }
  const c = pc.data;
  const o = po.data;
  const criteria: CriterionResult[] = [
    criterion("status", o.statusCode >= 200 && o.statusCode < 300, "TASK_NOT_DONE", `status ${o.statusCode}`),
    criterion("non_empty", !c.mustBeNonEmpty || o.bodyText.trim().length > 0, "TASK_NOT_VISIBLE", "response body is non-empty"),
  ];
  if (c.contentType) {
    const actual = o.contentType.split(";")[0]!.trim().toLowerCase();
    criteria.push(criterion("content_type", actual === c.contentType.toLowerCase(), "CONDITION_MISMATCH", `content-type ${o.contentType}`));
  }
  for (const pattern of c.forbiddenPatterns) {
    const found = o.bodyText.toLowerCase().includes(pattern.toLowerCase());
    criteria.push(criterion(`forbidden_${pattern.slice(0, 16)}`, !found, "TASK_NOT_DONE", found ? `body contains forbidden pattern ${pattern}` : `no forbidden pattern ${pattern}`));
  }
  if (c.requiredJsonPaths.length > 0) {
    let parsed: unknown;
    let ok = true;
    try { parsed = JSON.parse(o.bodyText); } catch { ok = false; }
    for (const path of c.requiredJsonPaths) {
      const present = ok && hasPath(parsed, path);
      criteria.push(criterion(`path_${path}`, present, "ITEMS_MISMATCH", present ? `JSON path ${path} is present` : `JSON path ${path} is missing`));
    }
  }
  if (c.maxLatencyMs !== undefined) {
    criteria.push(criterion("latency", o.latencyMs <= c.maxLatencyMs, "ITEMS_MISMATCH", `latency ${o.latencyMs}ms; max ${c.maxLatencyMs}ms`));
  }
  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: API_SLA_RESPONSE_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: API_SLA_RESPONSE_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: API_SLA_RESPONSE_POLICY_VERSION };
}

const instructions = [
  "The delivered evidence is an HTTP API response.",
  "Report its status code, content-type header, body text, latency in milliseconds and one short note.",
  "Do not decide whether it meets the SLA; code checks it.",
].join("\n");

export const apiSlaResponse: RuleSet<typeof modelOutput> = {
  kind: "api-sla-response",
  modelOutput,
  instructions,
  decide: decideApiSlaResponse,
};
