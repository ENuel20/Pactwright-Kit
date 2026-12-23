import { describe, expect, it } from "vitest";
import { decideWebScrapeCompleteness } from "../../src/rules/web-scrape-completeness.ts";

const long = "useful scraped content ".repeat(10);
const condition = { kind: "web-scrape-completeness", requestedUrls: ["https://a.example/", "https://b.example/page"], minTextLength: 50, detectBlockPages: true };
const cap = 10_000_000n;

describe("web-scrape-completeness", () => {
  it("allows all requested URLs and pays the cap", () => {
    const d = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }, { url: "https://b.example/page", text: long }], notes: "" }, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("pays pro-rata based on verified URL count", () => {
    const d = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }, { url: "https://b.example/page", text: "short" }], notes: "" }, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(5_000_000n);
    expect(d.reasons).toContain("ITEMS_MISMATCH");
  });

  it("rejects blocked/CAPTCHA pages, error statuses and missing URLs", () => {
    const blocked = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }, { url: "https://b.example/page", text: "Please solve this CAPTCHA" }], notes: "" }, condition, cap);
    expect(blocked.amount).toBe(5_000_000n);
    const flagged = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long, isBlockedPage: true }, { url: "https://b.example/page", text: long }], notes: "" }, condition, cap);
    expect(flagged.amount).toBe(5_000_000n);
    const missing = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }], notes: "" }, condition, cap);
    expect(missing.amount).toBe(5_000_000n);
    const errorPage = decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long, statusCode: 500 }, { url: "https://b.example/page", text: long }], notes: "" }, condition, cap);
    expect(errorPage.amount).toBe(5_000_000n);
  });

  it("denies when no URL is verified and fails closed on invalid inputs", () => {
    expect(decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: "tiny" }], notes: "" }, condition, cap).verdict).toBe("DENY");
    expect(decideWebScrapeCompleteness({ pages: [], notes: "" }, condition, cap).verdict).toBe("DENY");
    expect(decideWebScrapeCompleteness({ pages: "bad" } as never, condition, cap).verdict).toBe("DENY");
    expect(decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }], notes: "" }, { ...condition, requestedUrls: [] }, cap).verdict).toBe("DENY");
    expect(decideWebScrapeCompleteness({ pages: [{ url: "https://a.example", text: long }], notes: "" }, condition, 0n).verdict).toBe("DENY");
  });
});
