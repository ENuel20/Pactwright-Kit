import { describe, expect, it } from "vitest";
import { decideApiSlaResponse } from "../../src/rules/api-sla-response.ts";

const condition = {
  kind: "api-sla-response",
  contentType: "application/json",
  forbiddenPatterns: ["internal server error", "stack trace"],
  requiredJsonPaths: ["data.items", "data.count"],
  maxLatencyMs: 1500,
};
const reading = {
  contentType: "application/json; charset=utf-8",
  bodyText: JSON.stringify({ data: { items: [1, 2], count: 2 } }),
  statusCode: 200,
  latencyMs: 250,
  notes: "ok",
};
const cap = 10_000_000n;

describe("api-sla-response", () => {
  it("allows a valid fast JSON response", () => {
    const d = decideApiSlaResponse(reading, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("denies wrong content type, empty body, forbidden patterns, missing JSON paths and high latency", () => {
    expect(decideApiSlaResponse({ ...reading, contentType: "text/html" }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, bodyText: "  " }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, bodyText: '{"error":"Internal Server Error"}' }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, bodyText: '{"data":{"items":[]}}' }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, latencyMs: 1501 }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, statusCode: 503 }, condition, cap).verdict).toBe("DENY");
  });

  it("denies malformed JSON when JSON paths are required and fails closed on invalid inputs", () => {
    expect(decideApiSlaResponse({ ...reading, bodyText: "not json" }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, latencyMs: Number.NaN }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse({ ...reading, statusCode: 999 }, condition, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse(reading, { ...condition, maxLatencyMs: -1 }, cap).verdict).toBe("DENY");
    expect(decideApiSlaResponse(reading, condition, 0n).verdict).toBe("DENY");
  });
});
