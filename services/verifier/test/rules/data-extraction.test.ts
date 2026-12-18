import { describe, expect, it } from "vitest";
import { decideDataExtraction } from "../../src/rules/data-extraction.ts";

const condition = { kind: "data-extraction", requiredFields: ["name", "email", "amount", "date"], minPartialRatio: 0.5 };
const cap = 10_000_000n;
const reading = { extracted: { name: "Ada", email: "ada@example.com", amount: 12.5, date: "2026-01-01" }, refusal: false, notes: "" };

describe("data-extraction", () => {
  it("allows complete extraction and pays the cap", () => {
    const d = decideDataExtraction(reading, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("computes exact proportional payment above minPartialRatio", () => {
    const d = decideDataExtraction({ ...reading, extracted: { name: "Ada", email: "ada@example.com" } }, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(5_000_000n);
    const three = decideDataExtraction({ ...reading, extracted: { name: "Ada", email: "ada@example.com", amount: 1 } }, condition, cap);
    expect(three.amount).toBe(7_500_000n);
  });

  it("denies below minPartialRatio and for refusal", () => {
    expect(decideDataExtraction({ ...reading, extracted: { name: "Ada" } }, condition, cap).verdict).toBe("DENY");
    expect(decideDataExtraction({ ...reading, extracted: { name: "Ada", email: "" } }, condition, cap).verdict).toBe("DENY");
    expect(decideDataExtraction({ ...reading, refusal: true, extracted: {} }, condition, cap).verdict).toBe("DENY");
  });

  it("fails closed on invalid readings, conditions and zero cap", () => {
    expect(decideDataExtraction({ extracted: "not-object" } as never, condition, cap).verdict).toBe("DENY");
    expect(decideDataExtraction(reading, { ...condition, requiredFields: [] }, cap).verdict).toBe("DENY");
    expect(decideDataExtraction(reading, { ...condition, minPartialRatio: 1.5 }, cap).verdict).toBe("DENY");
    expect(decideDataExtraction(reading, condition, 0n).verdict).toBe("DENY");
  });
});
