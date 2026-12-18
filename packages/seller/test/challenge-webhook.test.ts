import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { MemoryReceiptStore } from "../src/receipt-store.ts";
import { createChallengeWebhookHandler } from "../src/hooks/challenge-webhook.ts";

const pactId = "ab".repeat(32);
const secret = "shared-secret-value";
function makeStore() {
  const store = new MemoryReceiptStore();
  store.set({ pactId, receipt: "sha256=abc; sig=xyz", storedAt: 1 });
  return store;
}
const post = (body: string, headers: Record<string, string> = {}) =>
  new Request("https://seller.example/webhooks/verifier/challenge", { method: "POST", headers, body });

describe("createChallengeWebhookHandler", () => {
  it("returns the stored receipt for an authenticated bearer request", async () => {
    const handler = createChallengeWebhookHandler({ store: makeStore(), secret });
    const res = await handler(post(JSON.stringify({ type: "non_delivery_challenge", pactId }), { authorization: `Bearer ${secret}` }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ pactId, delivered: true, receipt: "sha256=abc; sig=xyz" });
  });

  it("accepts a valid HMAC signature and rejects a wrong one", async () => {
    const handler = createChallengeWebhookHandler({ store: makeStore(), secret, auth: "hmac" });
    const body = JSON.stringify({ pactId });
    const good = createHmac("sha256", secret).update(body).digest("hex");
    expect((await handler(post(body, { "x-pactwright-signature": good }))).status).toBe(200);
    expect((await handler(post(body, { "x-pactwright-signature": "00".repeat(32) }))).status).toBe(401);
    expect((await handler(post(body, { authorization: `Bearer ${secret}` }))).status).toBe(401);
  });

  it("returns 404 for an unknown pact and validates inputs fail-closed", async () => {
    const handler = createChallengeWebhookHandler({ store: makeStore(), secret });
    const auth = { authorization: `Bearer ${secret}` };
    expect((await handler(post(JSON.stringify({ pactId: "cd".repeat(32) }), auth))).status).toBe(404);
    expect((await handler(post("{", auth))).status).toBe(400);
    expect((await handler(post(JSON.stringify({ pactId: "not-hex" }), auth))).status).toBe(400);
    expect((await handler(post(JSON.stringify({ pactId })))).status).toBe(401);
    expect((await handler(new Request("https://seller.example/x", { headers: auth }))).status).toBe(405);
    expect(() => createChallengeWebhookHandler({ store: makeStore(), secret: "" })).toThrow(/secret/);
  });

  it("allows unauthenticated requests only when no secret is configured and returns 503 on store failure", async () => {
    const open = createChallengeWebhookHandler({ store: makeStore() });
    expect((await open(post(JSON.stringify({ pactId })))).status).toBe(200);
    const broken = createChallengeWebhookHandler({ store: { get: () => { throw new Error("boom"); }, set: () => {}, delete: () => {} } });
    expect((await broken(post(JSON.stringify({ pactId })))).status).toBe(503);
  });
});
