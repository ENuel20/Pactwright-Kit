import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { conditionHash, canonicalize } from "@pactwright-kit/core";
import { conditionValidate } from "../src/index.ts";

describe("pactwright condition-validate command (#268)", () => {
  beforeEach(() => {
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  it("validates a condition JSON file and prints its canonical JSON and 64-hex condition_hash", async () => {
    const condition = {
      minPages: 4,
      lang: "es",
      kind: "document.translation",
    };
    const logs: string[] = [];
    const errors: string[] = [];

    await conditionValidate(["cond.json"], {
      readFileImpl: () => JSON.stringify(condition),
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(errors).toHaveLength(0);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("Valid condition (document.translation)");
    expect(out).toContain(canonicalize(condition));
    expect(out).toContain(conditionHash(condition));
  });

  it("emits the exact same condition_hash for two semantically identical files with different key ordering", async () => {
    const fileA = JSON.stringify({
      kind: "json.schema",
      maxBytes: 4096,
      schema: {
        required: ["id", "name"],
        type: "object",
        properties: {
          name: { minLength: 1, type: "string" },
          id: { minimum: 1, type: "integer" },
        },
      },
    });
    const fileB = JSON.stringify({
      schema: {
        properties: {
          id: { type: "integer", minimum: 1 },
          name: { type: "string", minLength: 1 },
        },
        type: "object",
        required: ["id", "name"],
      },
      kind: "json.schema",
      maxBytes: 4096,
    });

    const logsA: string[] = [];
    const logsB: string[] = [];

    await conditionValidate(["a.json", "--json"], {
      readFileImpl: () => fileA,
      log: (msg) => logsA.push(msg),
      error: () => {},
    });
    await conditionValidate(["b.json", "--json"], {
      readFileImpl: () => fileB,
      log: (msg) => logsB.push(msg),
      error: () => {},
    });

    const parsedA = JSON.parse(logsA[0]!) as { valid: boolean; canonical: string; conditionHash: string };
    const parsedB = JSON.parse(logsB[0]!) as { valid: boolean; canonical: string; conditionHash: string };

    expect(parsedA.valid).toBe(true);
    expect(parsedB.valid).toBe(true);
    expect(parsedA.conditionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(parsedA.conditionHash).toBe(parsedB.conditionHash);
    expect(parsedA.canonical).toBe(parsedB.canonical);
  });

  it("validates all supported verifier condition kinds", async () => {
    const samples: Record<string, unknown>[] = [
      { kind: "file.sha256", sha256: "ab".repeat(32) },
      { kind: "http.ok" },
      { kind: "http.ok", maxBytes: 512 },
      { kind: "http.ok", minBytes: 10, maxBytes: 1024 },
      { kind: "json.schema", schema: { type: "object", additionalProperties: false } },
      { kind: "document.translation", lang: "fr", minPages: 2 },
      { kind: "code.review", minCoveragePct: 80, maxCriticalIssues: 0 },
      { kind: "data-extraction", requiredFields: ["name"], minPartialRatio: 0.5 },
      { kind: "json-schema-delivery", schema: { type: "object", properties: { rows: { type: "array", items: { type: "string" } } } }, recordArray: "rows", minItems: 1, strict: true },
      { kind: "security-audit-report", requiredSections: ["scope"], minFindings: 1, expectedCommit: "abcdef1" },
      { kind: "sql-analytics-result", requiredColumns: ["id"] },
      { kind: "sql-analytics-result", requiredColumns: ["id"], maxRows: 5 },
      { kind: "sql-analytics-result", requiredColumns: ["id"], minRows: 1, maxRows: 10 },
      { kind: "web-scrape-completeness", requestedUrls: ["https://example.com"] },
      { kind: "media-asset-delivery" },
      { kind: "media-asset-delivery", minBytes: 10 },
      { kind: "media-asset-delivery", allowedFormats: ["png"], minBytes: 100, maxBytes: 5000 },
      { kind: "api-sla-response", contentType: "application/json", maxLatencyMs: 500 },
      { kind: "summarization-quality", maxWords: 100, targetLanguage: "en" },
      { kind: "summarization-quality", minWords: 20, maxWords: 200, targetLanguage: "en" },
    ];

    for (const sample of samples) {
      const logs: string[] = [];
      process.exitCode = 0;
      await conditionValidate(["cond.json", "--json"], {
        readFileImpl: () => JSON.stringify(sample),
        log: (msg) => logs.push(msg),
        error: () => {},
      });
      expect(process.exitCode, `expected valid for ${String(sample.kind)}`).toBe(0);
      const parsed = JSON.parse(logs[0]!) as { valid: boolean; kind: string; conditionHash: string };
      expect(parsed.valid).toBe(true);
      expect(parsed.kind).toBe(sample.kind);
      expect(parsed.conditionHash).toBe(conditionHash(sample));
    }
  });

  it("reports Zod field paths clearly on schema validation failures", async () => {
    const badCondition = {
      kind: "document.translation",
      lang: "english",
      minPages: 0,
    };
    const errors: string[] = [];
    await conditionValidate(["bad.json"], {
      readFileImpl: () => JSON.stringify(badCondition),
      log: () => {},
      error: (msg) => errors.push(msg),
    });

    expect(process.exitCode).toBe(1);
    const text = errors.join("\n");
    expect(text).toContain("lang:");
    expect(text).toContain("minPages:");
  });

  it("fails closed on cross-field constraint violations and unsupported json.schema keywords", async () => {
    const invalidCases: Array<{ label: string; condition: Record<string, unknown>; expectedPath: string }> = [
      {
        label: "http.ok maxBytes < minBytes",
        condition: { kind: "http.ok", minBytes: 500, maxBytes: 100 },
        expectedPath: "maxBytes",
      },
      {
        label: "sql-analytics-result minRows > maxRows",
        condition: { kind: "sql-analytics-result", requiredColumns: ["id"], minRows: 50, maxRows: 10 },
        expectedPath: "maxRows",
      },
      {
        label: "media-asset-delivery minBytes > maxBytes",
        condition: { kind: "media-asset-delivery", minBytes: 1000, maxBytes: 500 },
        expectedPath: "maxBytes",
      },
      {
        label: "summarization-quality minWords > maxWords",
        condition: { kind: "summarization-quality", minWords: 200, maxWords: 50, targetLanguage: "en" },
        expectedPath: "maxWords",
      },
      {
        label: "json.schema unsupported keyword pattern",
        condition: { kind: "json.schema", schema: { type: "string", pattern: "^a+$" } },
        expectedPath: "schema",
      },
      {
        label: "unknown condition kind",
        condition: { kind: "unknown.kind", foo: "bar" },
        expectedPath: "kind",
      },
    ];

    for (const tc of invalidCases) {
      const logs: string[] = [];
      process.exitCode = 0;
      await conditionValidate(["cond.json", "--json"], {
        readFileImpl: () => JSON.stringify(tc.condition),
        log: (msg) => logs.push(msg),
        error: () => {},
      });
      expect(process.exitCode, tc.label).toBe(1);
      const parsed = JSON.parse(logs[0]!) as {
        valid: boolean;
        issues: Array<{ path: string; message: string }>;
      };
      expect(parsed.valid, tc.label).toBe(false);
      expect(parsed.issues.some((i) => i.path.includes(tc.expectedPath)), tc.label).toBe(true);
    }
  });

  it("fails closed on missing file arg, unreadable file, malformed JSON, non-object JSON, and unknown option", async () => {
    const missingArgErrors: string[] = [];
    await conditionValidate([], {
      log: () => {},
      error: (msg) => missingArgErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(missingArgErrors[0]).toContain("usage: pactwright condition-validate");

    process.exitCode = 0;
    const unknownOptErrors: string[] = [];
    await conditionValidate(["--bogus", "cond.json"], {
      log: () => {},
      error: (msg) => unknownOptErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(unknownOptErrors[0]).toContain("unknown option");

    process.exitCode = 0;
    const readErrors: string[] = [];
    await conditionValidate(["missing.json"], {
      readFileImpl: () => {
        throw new Error("ENOENT: no such file");
      },
      log: () => {},
      error: (msg) => readErrors.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(readErrors[0]).toContain("ENOENT");

    process.exitCode = 0;
    const jsonErrors: string[] = [];
    await conditionValidate(["broken.json"], {
      readFileImpl: () => "{ not json",
      log: () => {},
      error: (msg) => jsonErrors.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(jsonErrors[0]).toContain("Invalid JSON");

    process.exitCode = 0;
    const arrayLogs: string[] = [];
    await conditionValidate(["array.json", "--json"], {
      readFileImpl: () => "[]",
      log: (msg) => arrayLogs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(arrayLogs[0]!).valid).toBe(false);
  });

  it("prints help with --help without reading any file", async () => {
    const logs: string[] = [];
    await conditionValidate(["--help"], {
      readFileImpl: () => {
        throw new Error("--help must not read files");
      },
      log: (msg) => logs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("usage: pactwright condition-validate");
  });
});
