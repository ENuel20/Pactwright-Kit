import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import { decideDataExtraction } from "../../src/rules/data-extraction.ts";

interface EvalCase {
  id: string;
  condition: Record<string, unknown>;
  cap: string;
  reading: Record<string, unknown>;
  expected: { verdict: "ALLOW" | "DENY"; amountStroops?: string; reason?: string };
}
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/data-extraction.cases.json"), "utf8")) as EvalCase[];

describe("data-extraction labelled eval", () => {
  it("has at least 50 cases across allow, partial allow, deny and refusal", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    expect(cases.some((c) => c.expected.verdict === "ALLOW" && c.expected.amountStroops === "10000000")).toBe(true);
    expect(cases.some((c) => c.expected.verdict === "ALLOW" && c.expected.amountStroops !== "10000000")).toBe(true);
    expect(cases.some((c) => c.expected.verdict === "DENY" && (c.reading as { refusal?: boolean }).refusal === true)).toBe(true);
  });

  it("achieves at least 95% accuracy with exact stroop amounts", () => {
    let passed = 0;
    for (const c of cases) {
      const d = decideDataExtraction(c.reading as never, c.condition, toStroops(c.cap));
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
    expect(decideDataExtraction({ extracted: null } as never, c.condition, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideDataExtraction(c.reading as never, { kind: "data-extraction", requiredFields: [] }, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideDataExtraction(c.reading as never, c.condition, 0n).verdict).toBe("DENY");
  });
});
