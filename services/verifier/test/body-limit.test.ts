import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { createApp } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import { maxBodyBytes } from "../src/request-id.ts";

const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8));
const previous = process.env.VERIFIER_MAX_BODY_BYTES;

afterEach(() => {
  if (previous === undefined) delete process.env.VERIFIER_MAX_BODY_BYTES;
  else process.env.VERIFIER_MAX_BODY_BYTES = previous;
});

function app() {
  return createApp({
    verifierKey: key,
    store: new MemoryVerdictStore(),
    checkTerms: async () => [],
    pipeline: async () => "no-verdict",
  });
}

describe("POST /v1/verdicts body size cap", () => {
  it("defaults to 64 KiB and can be configured", () => {
    delete process.env.VERIFIER_MAX_BODY_BYTES;
    expect(maxBodyBytes()).toBe(65536);
    process.env.VERIFIER_MAX_BODY_BYTES = "1024";
    expect(maxBodyBytes()).toBe(1024);
    process.env.VERIFIER_MAX_BODY_BYTES = "not-a-number";
    expect(maxBodyBytes()).toBe(65536);
  });

  it("returns 413 payload_too_large for a body over the cap before parsing it", async () => {
    process.env.VERIFIER_MAX_BODY_BYTES = "64";
    const res = await app().request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(200) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  it("accepts a body exactly at the cap", async () => {
    process.env.VERIFIER_MAX_BODY_BYTES = "2";
    const res = await app().request("/v1/verdicts", { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
  });
});
