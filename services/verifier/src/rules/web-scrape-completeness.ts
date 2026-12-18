/** `web-scrape-completeness` rules: URL coverage, text length, block-page detection and pro-rata pay. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const WEB_SCRAPE_COMPLETENESS_POLICY_VERSION = "pactwright/web-scrape-completeness@1";
const VERIFIER = "rules:web-scrape-completeness@1";

const PageReading = z.object({
  url: z.string().min(1),
  text: z.string(),
  isBlockedPage: z.boolean().default(false),
  statusCode: z.number().int().min(100).max(599).optional(),
});
const modelOutput = z.object({
  pages: z.array(PageReading),
  notes: z.string().default(""),
});
export type WebScrapeCompletenessReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("web-scrape-completeness"),
  requestedUrls: z.array(z.string().min(1)).min(1),
  minTextLength: z.number().int().nonnegative().default(100),
  detectBlockPages: z.boolean().default(true),
});

const BLOCK_PATTERN = /captcha|are you a robot|verify you are human|access denied|request blocked|cloudflare challenge/i;

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return url.trim().replace(/\/$/, "");
  }
}

export function decideWebScrapeCompleteness(
  rawOutput: WebScrapeCompletenessReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const pc = ConditionSchema.safeParse(rawCondition);
  const po = modelOutput.safeParse(rawOutput);
  if (!pc.success || !po.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for web-scrape-completeness")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: WEB_SCRAPE_COMPLETENESS_POLICY_VERSION };
  }
  const c = pc.data;
  const o = po.data;
  const byUrl = new Map<string, z.infer<typeof PageReading>>();
  for (const page of o.pages) byUrl.set(normalizeUrl(page.url), page);

  const requested = [...new Set(c.requestedUrls.map(normalizeUrl))];
  const criteria: CriterionResult[] = [];
  let verified = 0;
  for (const url of requested) {
    const page = byUrl.get(url);
    if (!page) {
      criteria.push(criterion(`url_${url.slice(0, 32)}`, false, "TASK_NOT_VISIBLE", `${url} was not delivered`));
      continue;
    }
    if (page.statusCode !== undefined && (page.statusCode < 200 || page.statusCode >= 300)) {
      criteria.push(criterion(`url_${url.slice(0, 32)}`, false, "TASK_NOT_DONE", `${url} returned status ${page.statusCode}`));
      continue;
    }
    if (c.detectBlockPages && (page.isBlockedPage || BLOCK_PATTERN.test(page.text))) {
      criteria.push(criterion(`url_${url.slice(0, 32)}`, false, "TASK_NOT_DONE", `${url} is a block or CAPTCHA page`));
      continue;
    }
    if (page.text.trim().length < c.minTextLength) {
      criteria.push(criterion(`url_${url.slice(0, 32)}`, false, "ITEMS_MISMATCH", `${url} has ${page.text.trim().length} characters; minimum ${c.minTextLength}`));
      continue;
    }
    verified++;
    criteria.push(criterion(`url_${url.slice(0, 32)}`, true, "OK", `${url} verified`));
  }

  if (verified === 0) {
    if (criteria.length === 0) criteria.push(criterion("coverage", false, "TASK_NOT_VISIBLE", "no requested URL was verified"));
    const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: WEB_SCRAPE_COMPLETENESS_POLICY_VERSION });
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: WEB_SCRAPE_COMPLETENESS_POLICY_VERSION };
  }

  if (verified < requested.length) {
    const prorated = (capStroops * BigInt(verified)) / BigInt(requested.length);
    const amount = prorated > 0n ? prorated : 1n;
    return { verdict: "ALLOW", amount, criteria, reasons: ["ITEMS_MISMATCH"], policyVersion: WEB_SCRAPE_COMPLETENESS_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: ["OK"], policyVersion: WEB_SCRAPE_COMPLETENESS_POLICY_VERSION };
}

const instructions = [
  "The delivered evidence is a web scrape result: one text block per fetched URL.",
  "For each page report its URL, exact text, whether it is visibly a CAPTCHA/block page, and HTTP status if known.",
  "Do not decide completeness or payment; code checks coverage, length and blocks.",
].join("\n");

export const webScrapeCompleteness: RuleSet<typeof modelOutput> = {
  kind: "web-scrape-completeness",
  modelOutput,
  instructions,
  decide: decideWebScrapeCompleteness,
};
