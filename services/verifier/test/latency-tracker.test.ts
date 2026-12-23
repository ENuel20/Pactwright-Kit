import { describe, expect, it } from "vitest";
import { LatencyTracker } from "../src/latency-tracker.ts";

describe("LatencyTracker", () => {
  it("returns null percentiles for a kind with no samples", () => {
    const tracker = new LatencyTracker();
    expect(tracker.snapshotFor("document.translation")).toEqual({
      count: 0,
      p50: null,
      p95: null,
      p99: null,
      maxMs: null,
    });
    expect(tracker.snapshot()).toEqual({});
  });

  it("computes p50, p95, p99 and max per kind", () => {
    const tracker = new LatencyTracker();
    for (let i = 1; i <= 100; i++) tracker.record("document.translation", i);
    expect(tracker.snapshotFor("document.translation")).toEqual({
      count: 100,
      p50: 50,
      p95: 95,
      p99: 99,
      maxMs: 100,
    });
    tracker.record("code.review", 5);
    expect(tracker.snapshot()["code.review"]!.p50).toBe(5);
    expect(tracker.snapshot()["document.translation"]!.count).toBe(100);
  });

  it("keeps a bounded ring buffer and forgets the oldest samples", () => {
    const tracker = new LatencyTracker(10);
    for (let i = 1; i <= 25; i++) tracker.record("k", i);
    const snap = tracker.snapshotFor("k");
    expect(snap.count).toBe(10);
    expect(snap.maxMs).toBe(25);
    expect(snap.p50).toBe(20);
    tracker.reset();
    expect(tracker.snapshotFor("k").count).toBe(0);
  });

  it("rejects invalid input instead of recording NaN", () => {
    const tracker = new LatencyTracker();
    expect(() => tracker.record("k", Number.NaN)).toThrow(RangeError);
    expect(() => tracker.record("k", -1)).toThrow(RangeError);
    expect(() => new LatencyTracker(0)).toThrow(RangeError);
  });
});
