import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { VerificationEnvelope } from "@pactwright-kit/witness-core";
import { DuplicateVerdictError, type VerdictStore } from "../src/store.ts";
import { SqliteVerdictStore } from "../src/store-sqlite.ts";

const PACT = "ab".repeat(32);
const SHA = "11".repeat(32);
const dirs: string[] = [];
const stores: SqliteVerdictStore[] = [];

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close().catch(() => undefined)));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function envelopeFor(milestone: string, pactId = PACT, note = "original"): VerificationEnvelope {
  return {
    agreementId: pactId,
    milestoneId: milestone,
    verifier: "03".repeat(32),
    verifierType: "automated_agent",
    criteria: [],
    evidence: [],
    proofHash: SHA,
    signature: "c2ln",
    verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" },
    timestamp: "2026-12-19T00:00:00.000Z",
    conditionHash: SHA,
    note,
  } as unknown as VerificationEnvelope;
}

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "pactwright-verifier-sqlite-"));
  dirs.push(dir);
  return join(dir, "verifier.db");
}

async function openMemory(): Promise<SqliteVerdictStore> {
  const store = await SqliteVerdictStore.connect(":memory:");
  stores.push(store);
  return store;
}

function storeContract(name: string, open: () => Promise<SqliteVerdictStore>) {
  describe(name, () => {
    it("enforces one envelope per (pact, milestone)", async () => {
      const store = await open();
      await store.put(envelopeFor("delivery"), "1".repeat(64));
      const dup = await store.put(envelopeFor("delivery"), "2".repeat(64)).catch((e: unknown) => e);
      expect(dup).toBeInstanceOf(DuplicateVerdictError);
      expect(dup).toMatchObject({ name: "DuplicateVerdictError", pactId: PACT, milestone: "delivery", existing: "1".repeat(64) });
      await store.put(envelopeFor("dispute-1"), "3".repeat(64));
      expect(await store.find(PACT, "dispute-1")).toBe("3".repeat(64));
      expect(await store.find(PACT, "dispute-2")).toBeUndefined();
      expect((await store.get("1".repeat(64)))?.milestoneId).toBe("delivery");
      expect(await store.get("f".repeat(64))).toBeUndefined();
    });
  });
}

storeContract("SqliteVerdictStore (:memory:)", openMemory);
storeContract("SqliteVerdictStore (temp file)", async () => {
  const store = await SqliteVerdictStore.connect(tempDb());
  stores.push(store);
  return store;
});

describe("SqliteVerdictStore", () => {
  it("stores the exact signed envelope JSON and leaves the original row untouched on duplicate insert", async () => {
    const store = await openMemory();
    const original = envelopeFor("delivery", PACT, "signed-original");
    await store.put(original, "1".repeat(64));

    const dup = await store.put(envelopeFor("delivery", PACT, "overwrite-attempt"), "2".repeat(64)).catch((e: unknown) => e);
    expect(dup).toBeInstanceOf(DuplicateVerdictError);
    expect((dup as DuplicateVerdictError).existing).toBe("1".repeat(64));
    expect(await store.find(PACT, "delivery")).toBe("1".repeat(64));
    expect(await store.get("1".repeat(64))).toEqual(original);
    expect(await store.get("2".repeat(64))).toBeUndefined();
  });

  it("treats different milestones for one pact, and the same milestone for another pact, as separate rows", async () => {
    const store = await openMemory();
    await store.put(envelopeFor("delivery", PACT), "a".repeat(64));
    await store.put(envelopeFor("delivery", "cd".repeat(32)), "b".repeat(64));
    await store.put(envelopeFor("dispute-1", PACT), "c".repeat(64));
    expect(await store.find(PACT, "delivery")).toBe("a".repeat(64));
    expect(await store.find("cd".repeat(32), "delivery")).toBe("b".repeat(64));
    expect(await store.find(PACT, "dispute-1")).toBe("c".repeat(64));
  });

  it("persists envelopes across close and reopen at the same file path", async () => {
    const path = tempDb();
    const first = await SqliteVerdictStore.connect(path);
    stores.push(first);
    const envelope = envelopeFor("delivery");
    await first.put(envelope, "4".repeat(64));
    await first.close();
    // Closing is idempotent.
    await first.close();

    const second = await SqliteVerdictStore.connect(path);
    stores.push(second);
    expect(await second.find(PACT, "delivery")).toBe("4".repeat(64));
    expect(await second.get("4".repeat(64))).toEqual(envelope);
    const dup = await second.put(envelopeFor("delivery"), "5".repeat(64)).catch((e: unknown) => e);
    expect(dup).toBeInstanceOf(DuplicateVerdictError);
    expect((dup as DuplicateVerdictError).existing).toBe("4".repeat(64));
  });

  it("lets exactly one of several concurrent puts for the same (pact, milestone) succeed", async () => {
    const store = await openMemory();
    const results = await Promise.allSettled(
      ["5", "6", "7", "8"].map((digit) => store.put(envelopeFor("delivery"), digit.repeat(64))),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected).toHaveLength(3);
    for (const result of rejected) {
      expect(result.reason).toBeInstanceOf(DuplicateVerdictError);
      expect((result.reason as DuplicateVerdictError).existing).toBe("5".repeat(64));
    }
    expect(await store.find(PACT, "delivery")).toBe("5".repeat(64));
  });

  it("treats pact ids and milestones as plain bound text, not SQL", async () => {
    const store = await openMemory();
    const trickyPact = `x'); DROP TABLE verifier_envelopes; --`;
    const trickyMilestone = `delivery' OR '1'='1`;
    await store.put(envelopeFor(trickyMilestone, trickyPact), "6".repeat(64));
    expect(await store.find(trickyPact, trickyMilestone)).toBe("6".repeat(64));
    expect(await store.find(PACT, "delivery")).toBeUndefined();
    expect((await store.get("6".repeat(64)))?.agreementId).toBe(trickyPact);
  });

  it("rejects malformed inputs before writing anything", async () => {
    const store = await openMemory();
    const badEnvelopes = [
      null,
      "not-an-envelope",
      { ...envelopeFor("delivery"), agreementId: "" },
      { ...envelopeFor("delivery"), agreementId: "   " },
      { ...envelopeFor("delivery"), milestoneId: "" },
      { ...envelopeFor("delivery"), milestoneId: 7 },
      { ...envelopeFor("delivery"), extra: 1n },
    ];
    for (const envelope of badEnvelopes) {
      await expect(store.put(envelope as never, "1".repeat(64))).rejects.toThrow();
    }
    for (const sha of ["", "xyz", "A".repeat(64), "1".repeat(63), "1".repeat(65)]) {
      await expect(store.put(envelopeFor("delivery"), sha)).rejects.toThrow(/sha256/);
      await expect(store.get(sha)).rejects.toThrow(/sha256/);
    }
    await expect(store.find("", "delivery")).rejects.toThrow(/pactId/);
    await expect(store.find(PACT, "  ")).rejects.toThrow(/milestone/);
    expect(await store.find(PACT, "delivery")).toBeUndefined();
    expect(await store.get("1".repeat(64))).toBeUndefined();
  });

  it("fails closed when the database cannot be opened or used", async () => {
    expect(() => new SqliteVerdictStore("")).toThrow(/location/);
    expect(() => new SqliteVerdictStore("   ")).toThrow(/location/);
    expect(() => new SqliteVerdictStore("bad\0path")).toThrow(/location/);
    expect(() => new SqliteVerdictStore(":memory:", { timeoutMs: -1 })).toThrow(RangeError);
    expect(() => new SqliteVerdictStore(":memory:", { timeoutMs: 1.5 })).toThrow(RangeError);
    await expect(SqliteVerdictStore.connect("")).rejects.toThrow(/location/);

    // A directory path cannot be opened as a SQLite database.
    const dir = mkdtempSync(join(tmpdir(), "pactwright-verifier-sqlite-dir-"));
    dirs.push(dir);
    await expect(SqliteVerdictStore.connect(dir)).rejects.toThrow();

    const store = await openMemory();
    await store.close();
    await expect(store.put(envelopeFor("delivery"), "7".repeat(64))).rejects.toThrow(/closed/);
    await expect(store.find(PACT, "delivery")).rejects.toThrow(/closed/);
    await expect(store.get("7".repeat(64))).rejects.toThrow(/closed/);
  });

  it("throws instead of returning corrupt rows as envelopes", async () => {
    const path = tempDb();
    const store = await SqliteVerdictStore.connect(path);
    stores.push(store);
    await store.close();
    const raw = new DatabaseSync(path);
    try {
      raw
        .prepare("INSERT INTO verifier_envelopes (pact_id, milestone, sha256, envelope) VALUES (?, ?, ?, ?)")
        .run(PACT, "delivery", "8".repeat(64), "{not valid json");
      raw
        .prepare("INSERT INTO verifier_envelopes (pact_id, milestone, sha256, envelope) VALUES (?, ?, ?, ?)")
        .run(PACT, "dispute-1", "9".repeat(64), "[]");
    } finally {
      raw.close();
    }
    const reopened = await SqliteVerdictStore.connect(path);
    stores.push(reopened);
    await expect(reopened.get("8".repeat(64))).rejects.toThrow();
    await expect(reopened.get("9".repeat(64))).rejects.toThrow(/object/);
    // The rows are still looked up by key, and no bogus envelope was invented.
    expect(await reopened.find(PACT, "delivery")).toBe("8".repeat(64));
  });
});

describe("SqliteVerdictStore parity with VerdictStore interface", () => {
  it("is assignable to VerdictStore", () => {
    const store: VerdictStore = new SqliteVerdictStore(":memory:");
    stores.push(store as SqliteVerdictStore);
    expect(store).toBeInstanceOf(SqliteVerdictStore);
  });
});
