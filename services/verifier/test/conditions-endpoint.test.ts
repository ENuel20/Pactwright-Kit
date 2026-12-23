import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { createApp } from "../src/server.ts";
import { listConditions, ruleSets } from "../src/rules/index.ts";

const deps = (degraded = false) => ({
  verifierKey: Keypair.random(),
  store: {
    get: async () => { if (degraded) throw new Error("db down"); return null; },
    put: async () => { if (degraded) throw new Error("db down"); },
  } as never,
  pipeline: async () => { if (degraded) throw new Error("rpc down"); return "no-verdict" as const; },
  checkTerms: async () => { if (degraded) throw new Error("rpc down"); return []; },
});

describe("GET /v1/conditions", () => {
  it("lists every registered rule dynamically with versions, LLM flag and required fields", async () => {
    const app = createApp(deps());
    const res = await app.request("/v1/conditions");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("max-age=");
    const body = await res.json();
    expect(Array.isArray(body.conditions)).toBe(true);
    expect(body.conditions.map((c: { kind: string }) => c.kind).sort()).toEqual(Object.keys(ruleSets).sort());
    const doc = body.conditions.find((c: { kind: string }) => c.kind === "document.translation");
    expect(doc).toMatchObject({ id: "document.translation", version: "pactwright/document.translation@1", usesLlm: true, deterministic: true, requiredFields: ["lang", "minPages"] });
    const review = body.conditions.find((c: { kind: string }) => c.kind === "code.review");
    expect(review).toMatchObject({ id: "code.review", version: "pactwright/code.review@1", usesLlm: true, deterministic: true, requiredFields: ["minCoveragePct"] });
    expect(listConditions().length).toBe(Object.keys(ruleSets).length);
  });

  it("still serves discovery when the verdict store and RPC are degraded", async () => {
    const app = createApp(deps(true));
    const res = await app.request("/v1/conditions");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBeTruthy();
    const body = await res.json();
    expect(body.conditions.length).toBeGreaterThan(0);
  });

  it("rejects non-GET methods and malformed query inputs without failing open", async () => {
    const app = createApp(deps());
    expect((await app.request("/v1/conditions", { method: "POST", body: "{}" })).status).toBe(404);
    const res = await app.request("/v1/conditions?kind[]=bad");
    expect(res.status).toBe(200);
    expect((await res.json()).conditions).toEqual(listConditions().map((c) => ({ ...c })));
  });
});
