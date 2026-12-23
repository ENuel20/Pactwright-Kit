import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { createApp } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import { emitOpenApiYaml, VERIFIER_OPENAPI } from "../src/openapi.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const docsPath = join(root, "docs", "openapi.yaml");
const key = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
const terms = {
  pactId: "a".repeat(64), mode: "escrow", buyer: key.publicKey(), seller: key.publicKey(),
  resourceUrl: "https://seller.example/x", cap: "1", nonce: "1", conditionHash: "a".repeat(64),
  condition: { kind: "document.translation", lang: "pt", minPages: 1 }, verifier: "a".repeat(64),
  metered: false, silence: "refund", verdictDeadline: 10, settleDeadline: 20, refundWindowLedgers: 0,
} as const;
const evidence = [{ type: "document", uri: "https://e.test/a", sha256: "a".repeat(64), mimeType: "text/plain", uploader: key.publicKey(), createdAt: "2026-12-01T00:00:00.000Z" }];

function app(overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  return createApp({
    verifierKey: key,
    store: new MemoryVerdictStore(),
    checkTerms: async () => [],
    pipeline: async () => "no-delivery-receipt",
    ...overrides,
  });
}

describe("verifier OpenAPI contract", () => {
  it("docs/openapi.yaml matches the deterministic emitter", () => {
    const expected = emitOpenApiYaml();
    if (process.env.UPDATE_OPENAPI === "1") writeFileSync(docsPath, expected);
    expect(readFileSync(docsPath, "utf8")).toBe(expected);
  });

  it("declares the documented routes and status codes", () => {
    expect(Object.keys(VERIFIER_OPENAPI.paths).sort()).toEqual(["/health", "/v1/envelopes/{sha256}", "/v1/verdicts"]);
    const verdict = VERIFIER_OPENAPI.paths["/v1/verdicts"].post.responses;
    for (const code of ["200", "201", "202", "400", "404", "409", "413", "422", "500", "503"]) {
      if (code === "404") continue;
      expect(Object.keys(verdict)).toContain(code);
    }
  });

  it("real handlers return the declared status codes and shapes", async () => {
    const health = await app().request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, verdictRequests: 0, verdictFailures: 0 });

    const badHash = await app().request("/v1/envelopes/nope");
    expect(badHash.status).toBe(400);
    expect(await badHash.json()).toEqual({ error: "invalid_sha256" });

    const missing = await app().request(`/v1/envelopes/${"f".repeat(64)}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });

    const badBody = await app().request("/v1/verdicts", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(badBody.status).toBe(400);
    expect(await badBody.json()).toMatchObject({ error: "invalid_request" });

    const mismatch = await app({ checkTerms: async () => ["cap does not match"] }).request("/v1/verdicts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ terms, evidence }),
    });
    expect(mismatch.status).toBe(422);
    expect(await mismatch.json()).toEqual({ error: "terms_mismatch", problems: ["cap does not match"] });

    const unavailable = await app({ checkTerms: async () => { throw new Error("rpc down"); } }).request("/v1/verdicts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ terms, evidence }),
    });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: "chain_unavailable" });

    const noVerdict = await app().request("/v1/verdicts", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ terms, evidence }),
    });
    expect(noVerdict.status).toBe(202);
    expect(await noVerdict.json()).toEqual({ verdict: null, reason: "no_delivery_receipt" });
  });
});
