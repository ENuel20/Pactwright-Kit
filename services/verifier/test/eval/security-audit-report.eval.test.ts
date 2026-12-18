import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import { decideSecurityAuditReport } from "../../src/rules/security-audit-report.ts";

interface EvalCase {
  id: string;
  description: string;
  condition: Record<string, unknown>;
  cap: string;
  reading: Record<string, unknown>;
  expected: { verdict: "ALLOW" | "DENY"; amountStroops?: string; reason?: string };
}

const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/security-audit-report.cases.json"), "utf8")) as EvalCase[];

describe("security-audit-report labelled eval", () => {
  it("has at least 50 cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
  });

  it("achieves at least 95% deterministic accuracy with exact amounts", () => {
    let passed = 0;
    for (const c of cases) {
      const d = decideSecurityAuditReport(c.reading as never, c.condition, toStroops(c.cap));
      let ok = d.verdict === c.expected.verdict;
      if (ok && c.expected.amountStroops !== undefined) ok = d.amount === BigInt(c.expected.amountStroops);
      if (ok && c.expected.reason !== undefined) ok = d.reasons.includes(c.expected.reason as never);
      if (ok) passed++;
      else console.warn(`[FAIL] ${c.id}: expected ${JSON.stringify(c.expected)}, got ${d.verdict} ${d.amount} ${d.reasons}`);
    }
    expect(passed / cases.length).toBeGreaterThanOrEqual(0.95);
  });

  it("fails closed on invalid readings and conditions", () => {
    const c = cases[0]!;
    expect(decideSecurityAuditReport({ ...(c.reading as never), criticalIssues: -1 }, c.condition, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideSecurityAuditReport({ ...(c.reading as never), findingsCount: 1.5 }, c.condition, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(c.reading as never, { kind: "security-audit-report", minFindings: -1 }, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(c.reading as never, c.condition, 0n).verdict).toBe("DENY");
  });
});
