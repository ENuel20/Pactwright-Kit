import { describe, expect, it } from "vitest";
import { decideDocumentTranslation } from "../../src/rules/document-translation.ts";

const condition = { kind: "document.translation", lang: "pt", minPages: 4, maxUntranslatedSegments: 0 };
const cap = 10_000_000n;
const reading = { detectedLanguage: "pt-BR", pageCount: 4, isTranslationOfSource: true, untranslatedSegments: 0, notes: "ok" };

describe("document-translation edge cases", () => {
  it("denies copy-paste text that is not a translation and wrong target languages", () => {
    expect(decideDocumentTranslation({ ...reading, isTranslationOfSource: false }, condition, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation({ ...reading, detectedLanguage: "en" }, condition, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation({ ...reading, detectedLanguage: "pt-PT" }, condition, cap).verdict).toBe("ALLOW");
  });

  it("denies partially translated sections above the allowed untranslated count", () => {
    expect(decideDocumentTranslation({ ...reading, untranslatedSegments: 1 }, condition, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation({ ...reading, untranslatedSegments: 1 }, { ...condition, maxUntranslatedSegments: 1 }, cap).verdict).toBe("ALLOW");
    expect(decideDocumentTranslation({ ...reading, pageCount: 0 }, condition, cap).verdict).toBe("DENY");
  });

  it("pays pro rata for a partial page delivery and caps full delivery", () => {
    const partial = decideDocumentTranslation({ ...reading, pageCount: 3 }, condition, cap);
    expect(partial.verdict).toBe("ALLOW");
    expect(partial.amount).toBe(7_500_000n);
    expect(partial.reasons).toContain("ITEMS_MISMATCH");
    expect(decideDocumentTranslation({ ...reading, pageCount: 5 }, condition, cap).amount).toBe(cap);
  });

  it("accepts RTL and CJK scripts when the language tag matches", () => {
    for (const [lang, detected] of [["ar", "ar-EG"], ["he", "he"], ["zh", "zh-TW"], ["ja", "ja-JP"]]) {
      const d = decideDocumentTranslation({ ...reading, detectedLanguage: detected }, { ...condition, lang }, cap);
      expect(d.verdict).toBe("ALLOW");
      expect(d.amount).toBe(cap);
    }
  });

  it("fails closed on refusal/empty readings, invalid conditions and zero cap", () => {
    expect(decideDocumentTranslation({} as never, condition, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation({ ...reading, pageCount: -1 }, condition, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation(reading, { ...condition, lang: "not-a-lang" }, cap).verdict).toBe("DENY");
    expect(decideDocumentTranslation(reading, condition, 0n).verdict).toBe("DENY");
  });
});
