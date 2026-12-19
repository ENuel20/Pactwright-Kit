/**
 * Partial-delivery amounts stay exact in 7-decimal stroops (issue #226 / ROADMAP V-55).
 * Every registered rule is exercised with tricky caps and exact fractional payments.
 * No floating-point tolerance: every amount is checked as a bigint and as a decimal string.
 */
import { describe, expect, it } from "vitest";
import { fromStroops, toStroops } from "@pactwright-kit/core";
import { getRuleSet, ruleSets } from "../../src/rules/index.ts";

const CAPS = [
  { cap: "0.0000001", stroops: 1n },
  { cap: "0.0000003", stroops: 3n },
  { cap: "1.0000000", stroops: 10_000_000n },
  { cap: "999999.9999999", stroops: 9_999_999_999_999n },
] as const;

const RATIOS = [
  { name: "1/3", num: 1, den: 3 },
  { name: "2/3", num: 2, den: 3 },
  { name: "0.5", num: 1, den: 2 },
  { name: "0.99", num: 99, den: 100 },
] as const;

const EXPECTED_STRINGS: Record<string, string> = {
  "0.0000001|1/3": "0.0000001",
  "0.0000001|2/3": "0.0000001",
  "0.0000001|0.5": "0.0000001",
  "0.0000001|0.99": "0.0000001",
  "0.0000003|1/3": "0.0000001",
  "0.0000003|2/3": "0.0000002",
  "0.0000003|0.5": "0.0000001",
  "0.0000003|0.99": "0.0000002",
  "1.0000000|1/3": "0.3333333",
  "1.0000000|2/3": "0.6666666",
  "1.0000000|0.5": "0.5",
  "1.0000000|0.99": "0.99",
  "999999.9999999|1/3": "333333.3333333",
  "999999.9999999|2/3": "666666.6666666",
  "999999.9999999|0.5": "499999.9999999",
  "999999.9999999|0.99": "989999.9999999",
};

function expectedPartialStroops(cap: bigint, num: number, den: number): bigint {
  const raw = (cap * BigInt(num)) / BigInt(den);
  return raw > 0n ? raw : 1n;
}

function assertAmountInvariants(amount: bigint, cap: bigint): void {
  expect(amount).toBeGreaterThanOrEqual(0n);
  expect(amount).toBeLessThanOrEqual(cap);
  const decimal = fromStroops(amount);
  expect(decimal).toMatch(/^\d+(?:\.\d{1,7})?$/);
  expect(decimal.split(".")[1]?.length ?? 0).toBeLessThanOrEqual(7);
  expect(toStroops(decimal)).toBe(amount);
}

interface Scenario {
  condition: Record<string, unknown>;
  reading: Record<string, unknown>;
}

const PARTIAL_RULES: Record<
  string,
  (num: number, den: number) => Scenario
> = {
  "code.review": (num, den) => ({
    condition: { kind: "code.review", minCoveragePct: den, maxCriticalIssues: 0 },
    reading: {
      syntaxValid: true,
      testsPassing: true,
      coveragePct: num,
      criticalIssues: 0,
      notes: "",
      refusal: false,
    },
  }),
  "document.translation": (num, den) => ({
    condition: { kind: "document.translation", lang: "en", minPages: den, maxUntranslatedSegments: 0 },
    reading: {
      detectedLanguage: "en",
      pageCount: num,
      isTranslationOfSource: true,
      untranslatedSegments: 0,
      notes: "",
      refusal: false,
    },
  }),
  "data-extraction": (num, den) => ({
    condition: {
      kind: "data-extraction",
      requiredFields: Array.from({ length: den }, (_, i) => `field_${i}`),
      minPartialRatio: num / den,
    },
    reading: {
      extracted: Object.fromEntries(Array.from({ length: num }, (_, i) => [`field_${i}`, `value_${i}`])),
      refusal: false,
      notes: "",
    },
  }),
  "json-schema-delivery": (num, den) => ({
    condition: {
      kind: "json-schema-delivery",
      schema: {
        type: "object",
        properties: { records: { type: "array", items: { type: "object" } } },
        required: ["records"],
      },
      recordArray: "records",
      minItems: den,
    },
    reading: {
      rawJson: JSON.stringify({ records: Array.from({ length: num }, () => ({})) }),
    },
  }),
  "web-scrape-completeness": (num, den) => ({
    condition: {
      kind: "web-scrape-completeness",
      requestedUrls: Array.from({ length: den }, (_, i) => `https://example.com/page-${i}`),
      minTextLength: 10,
      detectBlockPages: true,
    },
    reading: {
      pages: Array.from({ length: num }, (_, i) => ({
        url: `https://example.com/page-${i}`,
        text: "x".repeat(20),
        isBlockedPage: false,
        statusCode: 200,
      })),
      notes: "",
    },
  }),
};

const BAD_CONDITIONS: Record<string, Record<string, unknown>> = {
  "code.review": { kind: "code.review", minCoveragePct: 0 },
  "document.translation": { kind: "document.translation", lang: "english", minPages: 0 },
  "data-extraction": { kind: "data-extraction", requiredFields: [] },
  "json-schema-delivery": { kind: "json-schema-delivery" },
  "web-scrape-completeness": { kind: "web-scrape-completeness", requestedUrls: [] },
};

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const NON_PARTIAL_RULES: Record<string, { allow: Scenario; deny: Scenario }> = {
  "api-sla-response": {
    allow: {
      condition: {
        kind: "api-sla-response",
        contentType: "application/json",
        mustBeNonEmpty: true,
        forbiddenPatterns: ["error"],
        requiredJsonPaths: ["ok"],
        maxLatencyMs: 1000,
      },
      reading: {
        contentType: "application/json",
        bodyText: '{"ok":true}',
        statusCode: 200,
        latencyMs: 100,
        notes: "",
      },
    },
    deny: {
      condition: { kind: "api-sla-response", mustBeNonEmpty: true },
      reading: {
        contentType: "text/plain",
        bodyText: "",
        statusCode: 500,
        latencyMs: 100,
        notes: "",
      },
    },
  },
  "media-asset-delivery": {
    allow: {
      condition: {
        kind: "media-asset-delivery",
        allowedFormats: ["png"],
        minWidth: 1,
        minHeight: 1,
        minBytes: 1,
        maxBytes: 1000,
      },
      reading: { base64: png(10, 10).toString("base64"), notes: "" },
    },
    deny: {
      condition: { kind: "media-asset-delivery", allowedFormats: ["png"] },
      reading: { base64: Buffer.from("not an image").toString("base64"), notes: "" },
    },
  },
  "security-audit-report": {
    allow: {
      condition: {
        kind: "security-audit-report",
        requiredSections: ["scope", "methodology", "findings"],
        minFindings: 0,
        maxCriticalIssues: 0,
        expectedCommit: "abc1234",
        requireVerifiedCommit: true,
      },
      reading: {
        sections: ["scope", "methodology", "findings"],
        findingsCount: 0,
        criticalIssues: 0,
        commitHash: "abc1234",
        verifiedCommit: true,
        notes: "clean",
      },
    },
    deny: {
      condition: { kind: "security-audit-report", minFindings: 1 },
      reading: {
        sections: ["scope"],
        findingsCount: 0,
        criticalIssues: 1,
        commitHash: "abc1234",
        verifiedCommit: false,
        notes: "",
      },
    },
  },
  "sql-analytics-result": {
    allow: {
      condition: {
        kind: "sql-analytics-result",
        requiredColumns: ["id"],
        minRows: 1,
        maxRows: 10,
        maxNullRatio: 0,
      },
      reading: { columns: ["id"], rows: [{ id: 1 }], notes: "", refusal: false },
    },
    deny: {
      condition: { kind: "sql-analytics-result", requiredColumns: ["id"] },
      reading: { columns: [], rows: [], notes: "", refusal: true },
    },
  },
  "summarization-quality": {
    allow: {
      condition: {
        kind: "summarization-quality",
        minWords: 2,
        maxWords: 10,
        targetLanguage: "en",
        requireCitations: false,
        minCoverageScore: 0.5,
      },
      reading: {
        detectedLanguage: "en",
        wordCount: 5,
        citationCount: 0,
        coverageScore: 0.9,
        faithful: true,
        redundancyRatio: 0.1,
        notes: "",
      },
    },
    deny: {
      condition: { kind: "summarization-quality", minWords: 1, maxWords: 5, targetLanguage: "en" },
      reading: {
        detectedLanguage: "fr",
        wordCount: 20,
        citationCount: 0,
        coverageScore: 0.1,
        faithful: false,
        redundancyRatio: 0.9,
        notes: "",
      },
    },
  },
};

describe("partial-amount precision across all condition rules", () => {
  it("covers every registered rule kind", () => {
    const covered = new Set([...Object.keys(PARTIAL_RULES), ...Object.keys(NON_PARTIAL_RULES)]);
    expect(covered).toEqual(new Set(Object.keys(ruleSets)));
  });

  describe.each(Object.entries(PARTIAL_RULES))("%s partial delivery", (kind, makeScenario) => {
    it.each(CAPS)("cap $cap with all partial ratios stays exact in stroops", ({ cap, stroops }) => {
      const rule = getRuleSet(kind);
      expect(rule, `rule ${kind} is registered`).toBeDefined();
      for (const ratio of RATIOS) {
        const { condition, reading } = makeScenario(ratio.num, ratio.den);
        const decision = rule!.decide(reading as never, condition, stroops);
        const expected = expectedPartialStroops(stroops, ratio.num, ratio.den);
        const expectedString = EXPECTED_STRINGS[`${cap}|${ratio.name}`]!;

        expect(decision.verdict, `${kind} ${ratio.name}`).toBe("ALLOW");
        expect(decision.amount, `${kind} ${cap} ${ratio.name}`).toBe(expected);
        expect(fromStroops(decision.amount), `${kind} ${cap} ${ratio.name}`).toBe(expectedString);
        assertAmountInvariants(decision.amount, stroops);
      }
    });

    it("fails closed with amount 0 on zero or negative caps, bad readings and bad conditions", () => {
      const rule = getRuleSet(kind)!;
      const { condition, reading } = makeScenario(1, 3);
      for (const cap of [0n, -1n]) {
        const d = rule.decide(reading as never, condition, cap);
        expect(d.verdict).toBe("DENY");
        expect(d.amount).toBe(0n);
      }
      const badReading = rule.decide({} as never, condition, 10_000_000n);
      expect(badReading.verdict).toBe("DENY");
      expect(badReading.amount).toBe(0n);
      const badCondition = rule.decide(reading as never, BAD_CONDITIONS[kind]!, 10_000_000n);
      expect(badCondition.verdict).toBe("DENY");
      expect(badCondition.amount).toBe(0n);
    });
  });

  describe.each(Object.entries(NON_PARTIAL_RULES))("%s full and denied payments", (kind, scenarios) => {
    it.each(CAPS)("cap $cap pays exactly the cap on ALLOW and 0 on DENY", ({ stroops }) => {
      const rule = getRuleSet(kind);
      expect(rule, `rule ${kind} is registered`).toBeDefined();

      const allow = rule!.decide(scenarios.allow.reading as never, scenarios.allow.condition, stroops);
      expect(allow.verdict).toBe("ALLOW");
      expect(allow.amount).toBe(stroops);
      expect(toStroops(fromStroops(allow.amount))).toBe(stroops);
      assertAmountInvariants(allow.amount, stroops);

      const deny = rule!.decide(scenarios.deny.reading as never, scenarios.deny.condition, stroops);
      expect(deny.verdict).toBe("DENY");
      expect(deny.amount).toBe(0n);
      assertAmountInvariants(deny.amount, stroops);
    });

    it("fails closed on zero or negative caps", () => {
      const rule = getRuleSet(kind)!;
      for (const cap of [0n, -1n]) {
        const d = rule.decide(scenarios.allow.reading as never, scenarios.allow.condition, cap);
        expect(d.verdict).toBe("DENY");
        expect(d.amount).toBe(0n);
      }
    });
  });

  it("pays 1 stroop minimum for a 1-stroop cap at every partial ratio", () => {
    const oneStroop = toStroops("0.0000001");
    for (const kind of Object.keys(PARTIAL_RULES)) {
      const rule = getRuleSet(kind)!;
      for (const ratio of RATIOS) {
        const { condition, reading } = PARTIAL_RULES[kind]!(ratio.num, ratio.den);
        const d = rule.decide(reading as never, condition, oneStroop);
        expect(d.verdict, `${kind} ${ratio.name}`).toBe("ALLOW");
        expect(d.amount, `${kind} ${ratio.name}`).toBe(1n);
        expect(fromStroops(d.amount)).toBe("0.0000001");
        assertAmountInvariants(d.amount, oneStroop);
      }
    }
  });
});
