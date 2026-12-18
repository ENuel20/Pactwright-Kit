import { describe, expect, it } from "vitest";
import { sweepEvidenceRetention, type EvidenceStore } from "../../src/evidence/retention.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 16);
const cutoff = NOW - 30 * DAY;

function store(blobs: { key: string; createdAt: number | string | Date }[], fail?: string): EvidenceStore & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    async listEvidence() { return blobs; },
    async deleteEvidence(key) { if (key === fail) throw new Error("storage unavailable"); deleted.push(key); },
  };
}

describe("evidence retention sweeper", () => {
  it("retains a blob exactly on the cutoff and deletes one 1ms older", async () => {
    const s = store([
      { key: "old", createdAt: cutoff - 1 },
      { key: "edge", createdAt: cutoff },
      { key: "new", createdAt: NOW },
    ]);
    const summary = await sweepEvidenceRetention(s, { retentionDays: 30, now: NOW });
    expect(summary).toEqual({ scanned: 3, deleted: 1, retained: 2, errors: [] });
    expect(s.deleted).toEqual(["old"]);
  });

  it("is dry-runnable, idempotent and reports delete errors", async () => {
    const blobs = [{ key: "old", createdAt: cutoff - 1 }, { key: "bad", createdAt: cutoff - 2 }];
    const s = store(blobs, "bad");
    const dry = await sweepEvidenceRetention(s, { retentionDays: 30, now: NOW, dryRun: true });
    expect(dry).toEqual({ scanned: 2, deleted: 2, retained: 0, errors: [] });
    expect(s.deleted).toEqual([]);
    const first = await sweepEvidenceRetention(s, { retentionDays: 30, now: NOW });
    expect(first.deleted).toBe(1);
    expect(first.errors).toEqual([{ key: "bad", message: "storage unavailable" }]);
    expect(first.scanned).toBe(first.deleted + first.retained + first.errors.length);
  });

  it("accepts ISO timestamps and rejects invalid retention settings", async () => {
    const s = store([{ key: "old", createdAt: new Date(cutoff - 1).toISOString() }]);
    expect((await sweepEvidenceRetention(s, { retentionDays: 1, now: new Date(NOW) })).deleted).toBe(1);
    await expect(sweepEvidenceRetention(s, { retentionDays: 0 })).rejects.toThrow(RangeError);
    await expect(sweepEvidenceRetention(s, { retentionDays: Number.NaN })).rejects.toThrow(RangeError);
  });
});
