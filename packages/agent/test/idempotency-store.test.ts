import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileIdempotencyStore,
  IdempotencyStoreError,
  MemoryIdempotencyStore,
} from "../src/idempotency-store.ts";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pactwright-idempotency-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MemoryIdempotencyStore", () => {
  it("stores, reads, overwrites and deletes idempotency mappings", async () => {
    const store = new MemoryIdempotencyStore();
    expect(await store.get("order-1")).toBeUndefined();
    await store.set("order-1", "pact-a");
    expect(await store.get("order-1")).toBe("pact-a");
    await store.set("order-1", "pact-b");
    expect(await store.get("order-1")).toBe("pact-b");
    expect(await store.delete("order-1")).toBe(true);
    expect(await store.delete("order-1")).toBe(false);
    expect(await store.get("order-1")).toBeUndefined();
  });

  it("expires entries after the default or per-write TTL and prunes them", async () => {
    let now = 1_000;
    const store = new MemoryIdempotencyStore({ ttlMs: 500, now: () => now });
    await store.set("short", "pact-short");
    await store.set("long", "pact-long", { ttlMs: 2_000 });

    now = 1_500;
    expect(await store.get("short")).toBeUndefined();
    expect(await store.get("long")).toBe("pact-long");

    now = 3_001;
    expect(await store.get("long")).toBeUndefined();
    expect(await store.prune()).toBe(0);

    await store.set("expired", "pact-expired", { ttlMs: 10 });
    now = 3_020;
    expect(await store.prune()).toBe(1);
  });

  it("fails closed on invalid keys, pact ids and TTLs", async () => {
    const store = new MemoryIdempotencyStore();
    await expect(store.get("")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("", "pact-a")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "pact-a", { ttlMs: 0 })).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "pact-a", { ttlMs: Number.NaN })).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.delete("")).rejects.toBeInstanceOf(IdempotencyStoreError);
    expect(() => new MemoryIdempotencyStore({ ttlMs: -1 })).toThrow(IdempotencyStoreError);
  });
});

describe("FileIdempotencyStore", () => {
  it("reloads the mapping after a restart (crash recovery)", async () => {
    const dir = await tempDir();
    const file = join(dir, "idempotency.json");

    const before = new FileIdempotencyStore(file);
    await before.set("buyer-1:translate", "aa".repeat(32));
    await before.set("buyer-1:translate:second", "bb".repeat(32));

    // A new instance simulates the agent process restarting after funding a pact.
    const after = new FileIdempotencyStore(file);
    expect(await after.get("buyer-1:translate")).toBe("aa".repeat(32));
    expect(await after.get("buyer-1:translate:second")).toBe("bb".repeat(32));
    expect(await after.get("unknown")).toBeUndefined();

    // Writing through the restarted store keeps the earlier entries.
    await after.set("buyer-1:third", "cc".repeat(32));
    const reloaded = new FileIdempotencyStore(file);
    expect(await reloaded.get("buyer-1:translate")).toBe("aa".repeat(32));
    expect(await reloaded.get("buyer-1:third")).toBe("cc".repeat(32));
  });

  it("removes expired entries on read and prune and persists the cleanup", async () => {
    const dir = await tempDir();
    const file = join(dir, "idempotency.json");
    let now = 10_000;
    const store = new FileIdempotencyStore(file, { now: () => now });

    await store.set("short", "pact-short", { ttlMs: 100 });
    await store.set("long", "pact-long", { ttlMs: 5_000 });

    now = 10_101;
    expect(await store.get("short")).toBeUndefined();
    expect(await store.get("long")).toBe("pact-long");
    expect(await store.prune()).toBe(0);

    // The expired key was removed from disk too, not only from memory.
    const reloaded = new FileIdempotencyStore(file, { now: () => now });
    expect(await reloaded.get("short")).toBeUndefined();
    expect(await reloaded.get("long")).toBe("pact-long");

    now = 15_000;
    expect(await store.prune()).toBe(1);
    const afterPrune = new FileIdempotencyStore(file, { now: () => now });
    expect(await afterPrune.get("long")).toBeUndefined();

    const raw = JSON.parse(await readFile(file, "utf8")) as { entries: Record<string, unknown> };
    expect(raw.entries).toEqual({});
  });

  it("throws a typed error on a corrupted store file and does not overwrite it", async () => {
    const dir = await tempDir();
    const file = join(dir, "idempotency.json");
    const corrupted = "{ not json";
    await writeFile(file, corrupted, "utf8");

    const store = new FileIdempotencyStore(file);
    await expect(store.get("key")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "pact-a")).rejects.toBeInstanceOf(IdempotencyStoreError);
    expect(await readFile(file, "utf8")).toBe(corrupted);
  });

  it("rejects structurally invalid store files instead of ignoring them", async () => {
    const dir = await tempDir();
    for (const [index, content] of [
      { version: 2, entries: {} },
      { version: 1, entries: [] },
      { version: 1, entries: { key: { pactId: "" } } },
      { version: 1, entries: { key: { pactId: "pact-a", expiresAt: "soon" } } },
    ].entries()) {
      const file = join(dir, `invalid-${index}.json`);
      await writeFile(file, JSON.stringify(content), "utf8");
      const store = new FileIdempotencyStore(file);
      await expect(store.get("key")).rejects.toBeInstanceOf(IdempotencyStoreError);
    }
  });

  it("leaves no temporary file after an atomic write", async () => {
    const dir = await tempDir();
    const file = join(dir, "nested", "idempotency.json");
    const store = new FileIdempotencyStore(file);
    await store.set("key", "pact-a");
    expect(await readdir(join(dir, "nested"))).toEqual(["idempotency.json"]);
  });

  it("fails closed on invalid inputs", async () => {
    const dir = await tempDir();
    expect(() => new FileIdempotencyStore("")).toThrow(IdempotencyStoreError);
    expect(() => new FileIdempotencyStore(join(dir, "store.json"), { ttlMs: 0 })).toThrow(IdempotencyStoreError);

    const store = new FileIdempotencyStore(join(dir, "store.json"));
    await expect(store.get("")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("", "pact-a")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "")).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.set("key", "pact-a", { ttlMs: Number.POSITIVE_INFINITY })).rejects.toBeInstanceOf(IdempotencyStoreError);
    await expect(store.delete("")).rejects.toBeInstanceOf(IdempotencyStoreError);
  });
});
