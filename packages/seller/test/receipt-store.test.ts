import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileReceiptStore, MemoryReceiptStore } from "../src/receipt-store.ts";

const rec = (id: string, receipt = "sha256=abc; sig=xyz") => ({ pactId: id, receipt, storedAt: 1 });

describe("receipt stores", () => {
  it("evicts the least-recently-used entry past maxEntries", () => {
    const store = new MemoryReceiptStore({ maxEntries: 2 });
    store.set(rec("a"));
    store.set(rec("b"));
    expect(store.get("a")?.receipt).toBeTruthy();
    store.set(rec("c"));
    expect(store.get("a")).toBeTruthy();
    expect(store.get("b")).toBeNull();
    expect(store.get("c")).toBeTruthy();
    expect(store.size).toBe(2);
  });

  it("expires entries after ttlMs and deletes explicitly", () => {
    let now = 1000;
    const store = new MemoryReceiptStore({ ttlMs: 500, now: () => now });
    store.set(rec("a"));
    expect(store.get("a")).toBeTruthy();
    now = 1501;
    expect(store.get("a")).toBeNull();
    store.set(rec("b"));
    store.delete("B");
    expect(store.get("b")).toBeNull();
  });

  it("persists entries to disk and reloads them", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-receipt-store-"));
    try {
      const file = join(dir, "receipts.json");
      const store = new FileReceiptStore(file);
      store.set(rec("a", "r1"));
      expect(JSON.parse(readFileSync(file, "utf8"))[0].receipt).toBe("r1");
      const reloaded = new FileReceiptStore(file);
      expect(reloaded.get("A")?.receipt).toBe("r1");
      reloaded.delete("a");
      expect(new FileReceiptStore(file).get("a")).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("drops expired entries on reload and fails closed on invalid files and inputs", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-receipt-store-"));
    try {
      const file = join(dir, "receipts.json");
      writeFileSync(file, JSON.stringify([{ pactId: "a", receipt: "r", storedAt: 1, expiresAt: 5 }]));
      expect(new FileReceiptStore(file, { now: () => 10 }).get("a")).toBeNull();
      writeFileSync(file, "not json");
      expect(() => new FileReceiptStore(file)).toThrow(/not valid JSON/);
      expect(() => new MemoryReceiptStore({ maxEntries: 0 })).toThrow(/maxEntries/);
      expect(() => new MemoryReceiptStore({ ttlMs: -1 })).toThrow(/ttlMs/);
      const store = new MemoryReceiptStore();
      expect(() => store.set({ pactId: "", receipt: "x", storedAt: 1 })).toThrow(/pactId/);
      expect(() => store.set({ pactId: "a", receipt: "", storedAt: 1 })).toThrow(/receipt/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
