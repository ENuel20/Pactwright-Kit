import { dataExtraction } from "./data-extraction.ts";
import { jsonSchemaDelivery } from "./json-schema-delivery.ts";
import { securityAuditReport } from "./security-audit-report.ts";
import { sqlAnalyticsResult } from "./sql-analytics-result.ts";
import { webScrapeCompleteness } from "./web-scrape-completeness.ts";
import { mediaAssetDelivery } from "./media-asset-delivery.ts";
import { apiSlaResponse } from "./api-sla-response.ts";
import { summarizationQuality } from "./summarization-quality.ts";
import { documentTranslation, POLICY_VERSION as DOCUMENT_TRANSLATION_VERSION } from "./document-translation.ts";
import { codeReview, CODE_REVIEW_POLICY_VERSION } from "./code-review.ts";
import type { RuleSet } from "./types.ts";

export const ruleSets: Record<string, RuleSet> = {
  [documentTranslation.kind]: documentTranslation,
  [codeReview.kind]: codeReview,
  [dataExtraction.kind]: dataExtraction,
  [jsonSchemaDelivery.kind]: jsonSchemaDelivery,
  [securityAuditReport.kind]: securityAuditReport,
  [sqlAnalyticsResult.kind]: sqlAnalyticsResult,
  [webScrapeCompleteness.kind]: webScrapeCompleteness,
  [mediaAssetDelivery.kind]: mediaAssetDelivery,
  [apiSlaResponse.kind]: apiSlaResponse,
  [summarizationQuality.kind]: summarizationQuality,
};

export function getRuleSet(kind: string): RuleSet | undefined {
  return ruleSets[kind];
}

export interface ConditionDescriptor {
  id: string;
  kind: string;
  version: string;
  usesLlm: boolean;
  deterministic: boolean;
  requiredFields: string[];
  optionalFields: string[];
}

const metadata: Record<string, Omit<ConditionDescriptor, "id" | "kind">> = {
  [documentTranslation.kind]: {
    version: DOCUMENT_TRANSLATION_VERSION,
    usesLlm: true,
    deterministic: true,
    requiredFields: ["lang", "minPages"],
    optionalFields: ["maxUntranslatedSegments"],
  },
  [codeReview.kind]: {
    version: CODE_REVIEW_POLICY_VERSION,
    usesLlm: true,
    deterministic: true,
    requiredFields: ["minCoveragePct"],
    optionalFields: ["maxCriticalIssues"],
  },
};

/** Dynamically derived from the registered rule sets so discovery cannot drift from docs. */
export function listConditions(): ConditionDescriptor[] {
  return Object.values(ruleSets).map((rule) => {
    const meta = metadata[rule.kind];
    return {
      id: rule.kind,
      kind: rule.kind,
      version: meta?.version ?? "pactwright/unknown@1",
      usesLlm: meta?.usesLlm ?? true,
      deterministic: meta?.deterministic ?? true,
      requiredFields: meta?.requiredFields ?? [],
      optionalFields: meta?.optionalFields ?? [],
    };
  });
}
