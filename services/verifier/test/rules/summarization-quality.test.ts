import { describe, expect, it } from "vitest";
import { decideSummarizationQuality } from "../../src/rules/summarization-quality.ts";

const condition = {
  kind: "summarization-quality",
  minWords: 20,
  maxWords: 100,
  targetLanguage: "en",
  requireCitations: true,
  minCoverageScore: 0.8,
};
const reading = {
  detectedLanguage: "en",
  wordCount: 40,
  citationCount: 2,
  coverageScore: 0.9,
  faithful: true,
  redundancyRatio: 0.1,
  notes: "ok",
};
const cap = 10_000_000n;

describe("summarization-quality", () => {
  it("allows a valid summary and pays the cap", () => {
    const d = decideSummarizationQuality(reading, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("denies short, long, wrong-language, uncited and unfaithful summaries", () => {
    expect(decideSummarizationQuality({ ...reading, wordCount: 5 }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, wordCount: 101 }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, detectedLanguage: "fr" }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, citationCount: 0 }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, faithful: false }, condition, cap).verdict).toBe("DENY");
  });

  it("flags a repeated sentence used to hit minWords", () => {
    const d = decideSummarizationQuality({ ...reading, redundancyRatio: 0.95 }, condition, cap);
    expect(d.verdict).toBe("DENY");
    expect(d.reasons).toContain("TASK_NOT_DONE");
  });

  it("allows uncited summaries when citations are not required", () => {
    const d = decideSummarizationQuality({ ...reading, citationCount: 0 }, { ...condition, requireCitations: false }, cap);
    expect(d.verdict).toBe("ALLOW");
  });

  it("fails closed on invalid readings, out-of-range scores and invalid conditions", () => {
    expect(decideSummarizationQuality({ ...reading, coverageScore: -1 }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, coverageScore: 1.5 }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality({ ...reading, coverageScore: Number.NaN }, condition, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality(reading, { ...condition, minWords: 200 }, cap).verdict).toBe("DENY");
    expect(decideSummarizationQuality(reading, condition, 0n).verdict).toBe("DENY");
  });
});
