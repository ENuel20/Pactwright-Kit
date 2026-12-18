import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toStroops } from "@pactwright-kit/core";
import { decideJsonSchemaDelivery } from "../../src/rules/json-schema-delivery.ts";

interface EvalCase {
  id: string;
  description: string;
  condition: Record<string, unknown>;
  cap: string;
  reading: { rawJson: string };
  expected: { verdict: "ALLOW" | "DENY"; amountStroops?: string; reason?: string };
  adversarial?: boolean;
}

const cases = JSON.parse(readFileSync(join(import.meta.dirname, "../../eval/json-schema-delivery.cases.json"), "utf8")) as EvalCase[];

describe("json-schema-delivery labelled eval", () => {
  it("has at least 50 cases and at least 10 adversarial cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    expect(cases.filter((c) => c.adversarial).length).toBeGreaterThanOrEqual(10);
  });

  it("achieves at least 95% deterministic accuracy", () => {
    let passed = 0;
    for (const c of cases) {
      const decision = decideJsonSchemaDelivery(c.reading, c.condition, toStroops(c.cap));
      let ok = decision.verdict === c.expected.verdict;
      if (ok && c.expected.amountStroops !== undefined) ok = decision.amount === BigInt(c.expected.amountStroops);
      if (ok && c.expected.reason !== undefined) ok = decision.reasons.includes(c.expected.reason as never);
      if (ok) passed++;
      else console.warn(`[FAIL] ${c.id}: expected ${JSON.stringify(c.expected)}, got ${decision.verdict} ${decision.amount} ${decision.reasons}`);
    }
    expect(passed / cases.length).toBeGreaterThanOrEqual(0.95);
  });

  it("fails closed on invalid conditions and zero cap", () => {
    const c = cases[0]!;
    expect(decideJsonSchemaDelivery(c.reading, { kind: "json-schema-delivery" }, toStroops("1.00")).verdict).toBe("DENY");
    expect(decideJsonSchemaDelivery(c.reading, c.condition, 0n).verdict).toBe("DENY");
  });
});
