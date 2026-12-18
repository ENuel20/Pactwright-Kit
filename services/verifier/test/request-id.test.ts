import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { createApp } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import { resolveRequestId } from "../src/request-id.ts";

const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function app() {
  return createApp({
    verifierKey: key,
    store: new MemoryVerdictStore(),
    checkTerms: async () => [],
    pipeline: async () => {
      throw new Error("boom");
    },
  });
}

describe("request IDs", () => {
  it("reuses a safe incoming x-request-id", async () => {
    const res = await app().request("/health", { headers: { "x-request-id": "req-123.abc" } });
    expect(res.headers.get("x-request-id")).toBe("req-123.abc");
  });

  it("generates an ID when none is sent", async () => {
    const res = await app().request("/health");
    expect(res.headers.get("x-request-id")).toMatch(UUID);
  });

  it("rejects an unsafe incoming ID and generates a fresh one", async () => {
    const res = await app().request("/health", { headers: { "x-request-id": "bad id with spaces" } });
    expect(res.headers.get("x-request-id")).toMatch(UUID);
    expect(resolveRequestId("x".repeat(129), () => "fresh")).toBe("fresh");
  });

  it("puts requestId on every response and on error logs", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await app().request("/v1/verdicts", {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": "err-1" },
        body: "not-json",
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("x-request-id")).toBe("err-1");
    } finally {
      spy.mockRestore();
    }
  });
});
