import { documentTranslation } from "./document-translation.ts";
import { codeReview } from "./code-review.ts";
import { dataExtraction } from "./data-extraction.ts";
import { jsonSchemaDelivery } from "./json-schema-delivery.ts";
import { sqlAnalyticsResult } from "./sql-analytics-result.ts";
import { webScrapeCompleteness } from "./web-scrape-completeness.ts";
import { mediaAssetDelivery } from "./media-asset-delivery.ts";
import type { RuleSet } from "./types.ts";

export const ruleSets: Record<string, RuleSet> = {
  [documentTranslation.kind]: documentTranslation,
  [codeReview.kind]: codeReview,
  [dataExtraction.kind]: dataExtraction,
  [jsonSchemaDelivery.kind]: jsonSchemaDelivery,
  [sqlAnalyticsResult.kind]: sqlAnalyticsResult,
  [webScrapeCompleteness.kind]: webScrapeCompleteness,
  [mediaAssetDelivery.kind]: mediaAssetDelivery,
};

export function getRuleSet(kind: string): RuleSet | undefined {
  return ruleSets[kind];
}
