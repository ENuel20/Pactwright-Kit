import { describe, expect, it } from "vitest";
import { decideSqlAnalyticsResult } from "../../src/rules/sql-analytics-result.ts";

const condition = {
  kind: "sql-analytics-result",
  requiredColumns: ["day", "users", "revenue"],
  minRows: 2,
  maxRows: 4,
  maxNullRatio: 0.34,
  minTimestamp: "2026-01-01T00:00:00.000Z",
  maxTimestamp: "2026-01-31T23:59:59.000Z",
};
const rows = [
  { day: "2026-01-10", users: 10, revenue: 100 },
  { day: "2026-01-11", users: 20, revenue: 200 },
  { day: "2026-01-12", users: 30, revenue: null },
];
const reading = { columns: ["day", "users", "revenue"], rows, latestTimestamp: "2026-01-12T00:00:00.000Z", refusal: false, notes: "ok" };
const cap = 10_000_000n;

describe("sql-analytics-result", () => {
  it("allows a valid result set within all bounds", () => {
    const d = decideSqlAnalyticsResult(reading, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("denies missing columns, row bounds, null ratios and stale timestamps", () => {
    expect(decideSqlAnalyticsResult({ ...reading, columns: ["day", "users"] }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, rows: rows.slice(0, 1) }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, rows: [...rows, { day: "d", users: 1, revenue: 1 }, { day: "e", users: 1, revenue: 1 }] }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, rows: [{ day: null, users: 1, revenue: 1 }, { day: null, users: 2, revenue: 2 }] }, { ...condition, maxNullRatio: 0 }, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, latestTimestamp: "2025-01-01T00:00:00.000Z" }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, latestTimestamp: "not-a-date" }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, latestTimestamp: undefined }, condition, cap).verdict).toBe("DENY");
  });

  it("denies refusals and fails closed on invalid inputs and conditions", () => {
    expect(decideSqlAnalyticsResult({ ...reading, refusal: true, rows: [] }, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult({ ...reading, rows: "bad" } as never, condition, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(reading, { ...condition, requiredColumns: [] }, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(reading, { ...condition, minRows: 5, maxRows: 2 }, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(reading, { ...condition, maxNullRatio: 1.5 }, cap).verdict).toBe("DENY");
    expect(decideSqlAnalyticsResult(reading, condition, 0n).verdict).toBe("DENY");
  });
});
