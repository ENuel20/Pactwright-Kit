import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import { decideSummarizationQuality } from "../../src/rules/summarization-quality.ts";

interface EvalCase {
  id: string;
  condition: Record<string, unknown>;
  cap: string;
  reading: Record<string, unknown>;
  expected: { verdict: "ALLOW" | "DENY"; amountStroops?: string };
}
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/summarization-quality.cases.json"), "utf8")) as EvalCase[];

describe("summarization-quality labelled eval", () => {
  it("has at least 50 cases and achieves at least 95% accuracy", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    let passed = 0;
    for (const c of cases) {
      const d = decideSummarizationQuality(c.reading as never, c.condition, toStroops(c.cap));
      let ok = d.verdict === c.expected.verdict;
      if (ok && c.expected.amountStroops !== undefined) ok = d.amount === BigInt(c.expected.amountStroops);
      if (ok) passed++;
      else console.warn(`[FAIL] ${c.id}: expected ${JSON.stringify(c.expected)}, got ${d.verdict} ${d.amount}`);
    }
    expect(passed / cases.length).toBeGreaterThanOrEqual(0.95);
  });

  it("fails closed on invalid conditions and zero cap", () => {
    const c = cases[0]!;
    expect(decideSummarizationQuality(c.reading as never, { kind: "summarization-quality", minWords: 200, maxWords: 100 }, 10n)).toEqual(expect.objectContaining({ verdict: "DENY", amount: 0n }));
    expect(decideSummarizationQuality(c.reading as never, c.condition, 0n).verdict).toBe("DENY");
  });
});
