import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import { decideSqlAnalyticsResult } from "../../src/rules/sql-analytics-result.ts";

interface EvalCase {
  id: string;
  condition: Record<string, unknown>;
  cap: string;
  reading: Record<string, unknown>;
  expected: { verdict: "ALLOW" | "DENY"; amountStroops?: string };
}
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/sql-analytics-result.cases.json"), "utf8")) as EvalCase[];

describe("sql-analytics-result labelled eval", () => {
  it("has at least 50 cases and achieves at least 95% accuracy", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    let passed = 0;
    for (const c of cases) {
      const d = decideSqlAnalyticsResult(c.reading as never, c.condition, toStroops(c.cap));
      let ok = d.verdict === c.expected.verdict;
      if (ok && c.expected.amountStroops !== undefined) ok = d.amount === BigInt(c.expected.amountStroops);
      if (ok) passed++;
      else console.warn(`[FAIL] ${c.id}: expected ${JSON.stringify(c.expected)}, got ${d.verdict} ${d.amount}`);
    }
    expect(passed / cases.length).toBeGreaterThanOrEqual(0.95);
  });

  it("fails closed on invalid readings and conditions", () => {
    const c = cases[0]!;
    expect(decideSqlAnalyticsResult({ columns: null } as never, c.condition, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(c.reading as never, { kind: "sql-analytics-result", requiredColumns: [] }, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(c.reading as never, c.condition, 0n).verdict).toBe("DENY");
  });
});
