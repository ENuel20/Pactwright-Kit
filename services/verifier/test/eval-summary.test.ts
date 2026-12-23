import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvalSummary } from "../scripts/eval-summary.mjs";

const condition = { kind: "sql-analytics-result", requiredColumns: ["day"], minRows: 1, maxRows: 5, maxNullRatio: 0 };
const goodCase = (i: number) => ({
  id: `c${i}`,
  condition,
  cap: "1.00",
  reading: { columns: ["day"], rows: [{ day: `2026-01-${String((i % 28) + 1).padStart(2, "0")}` }], latestTimestamp: "2026-01-01T00:00:00.000Z", refusal: false, notes: "" },
  expected: { verdict: "ALLOW", amountStroops: "10000000" },
});
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "pw-eval-summary-"));
  mkdirSync(join(root, "eval"), { recursive: true });
  return root;
}

describe("eval-summary", () => {
  it("discovers eval/*.cases.json, prints a Markdown table and passes valid suites", async () => {
    const root = tempRoot();
    try {
      writeFileSync(join(root, "eval", "sql-analytics-result.cases.json"), JSON.stringify(Array.from({ length: 50 }, (_, i) => goodCase(i))));
      const logs: string[] = [];
      expect(await runEvalSummary(root, (m: string) => logs.push(m))).toBe(true);
      expect(logs.join("\n")).toContain("| Condition | Cases | Passed | Accuracy | Status |");
      expect(logs.join("\n")).toContain("| sql-analytics-result | 50 | 50 | 100.0% | PASS |");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails when a kind has fewer than 50 cases", async () => {
    const root = tempRoot();
    try {
      writeFileSync(join(root, "eval", "sql-analytics-result.cases.json"), JSON.stringify(Array.from({ length: 49 }, (_, i) => goodCase(i))));
      const logs: string[] = [];
      expect(await runEvalSummary(root, (m: string) => logs.push(m))).toBe(false);
      expect(logs.join("\n")).toContain("FAIL (<50 cases)");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails when accuracy is below 90% and when a rule is missing or files are absent", async () => {
    const root = tempRoot();
    try {
      const cases = Array.from({ length: 50 }, (_, i) => {
        const c = goodCase(i);
        if (i < 6) c.expected = { verdict: "DENY", amountStroops: "0" } as never;
        return c;
      });
      writeFileSync(join(root, "eval", "sql-analytics-result.cases.json"), JSON.stringify(cases));
      const logs: string[] = [];
      expect(await runEvalSummary(root, (m: string) => logs.push(m))).toBe(false);
      expect(logs.join("\n")).toContain("FAIL (<90% accuracy)");

      writeFileSync(join(root, "eval", "unknown-rule.cases.json"), JSON.stringify(Array.from({ length: 50 }, (_, i) => goodCase(i))));
      expect(await runEvalSummary(root, () => {})).toBe(false);
      rmSync(join(root, "eval"), { recursive: true, force: true });
      expect(await runEvalSummary(root, () => {})).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
