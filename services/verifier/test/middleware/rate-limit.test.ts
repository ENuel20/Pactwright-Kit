import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { VerdictRateLimiter, createRateLimitMiddleware } from "../../src/middleware/rate-limit.ts";

describe("VerdictRateLimiter and rate-limit middleware", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces per-IP limits, returns Retry-After, and resets after the window expires", async () => {
    const app = new Hono();
    app.use(
      "*",
      createRateLimitMiddleware({
        ipLimit: { maxRequests: 2, windowMs: 10_000 },
        pactLimit: { maxRequests: 10, windowMs: 10_000 },
        trustProxy: true,
      }),
    );
    app.post("/v1/verdicts", (c) => c.json({ ok: true }, 201));

    const makeReq = () =>
      app.request("/v1/verdicts", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({ terms: { pactId: "pact-1" } }),
      });

    expect((await makeReq()).status).toBe(201);
    vi.advanceTimersByTime(2_000);
    expect((await makeReq()).status).toBe(201);

    const blocked = await makeReq();
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get("retry-after"));
    expect(retryAfter).toBe(8);
    expect(await blocked.json()).toEqual({
      error: "rate_limited",
      scope: "ip",
      retryAfterSeconds: 8,
    });

    // Advance past the first request's window expiration
    vi.advanceTimersByTime(8_001);
    expect((await makeReq()).status).toBe(201);
  });

  it("enforces per-pact_id limits across distinct IPs and normalizes pactId case", async () => {
    const app = new Hono();
    app.use(
      "*",
      createRateLimitMiddleware({
        ipLimit: { maxRequests: 50, windowMs: 60_000 },
        pactLimit: { maxRequests: 2, windowMs: 30_000 },
        trustProxy: true,
      }),
    );
    app.post("/v1/verdicts", (c) => c.json({ ok: true }, 201));

    const sendFromIp = (ip: string, pactId: string) =>
      app.request("/v1/verdicts", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
        },
        body: JSON.stringify({ terms: { pactId } }),
      });

    expect((await sendFromIp("198.51.100.1", "0xABCD")).status).toBe(201);
    expect((await sendFromIp("198.51.100.2", "0xabcd")).status).toBe(201);

    const blocked = await sendFromIp("198.51.100.3", "0xAbCd");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("30");
    expect(await blocked.json()).toEqual({
      error: "rate_limited",
      scope: "pact",
      retryAfterSeconds: 30,
    });

    // Different pact_id is still allowed
    expect((await sendFromIp("198.51.100.3", "0xOTHER")).status).toBe(201);

    // After window passes, original pact_id is allowed again
    vi.advanceTimersByTime(30_001);
    expect((await sendFromIp("198.51.100.4", "0xabcd")).status).toBe(201);
  });

  it("never rate-limits GET /health even when IP is exhausted", async () => {
    const app = new Hono();
    app.use(
      "*",
      createRateLimitMiddleware({
        ipLimit: { maxRequests: 1, windowMs: 60_000 },
        trustProxy: true,
      }),
    );
    app.get("/health", (c) => c.json({ ok: true }));
    app.post("/v1/verdicts", (c) => c.json({ ok: true }, 201));

    const headers = { "x-forwarded-for": "198.51.100.99", "content-type": "application/json" };
    expect(
      (await app.request("/v1/verdicts", { method: "POST", headers, body: "{}" })).status,
    ).toBe(201);
    expect(
      (await app.request("/v1/verdicts", { method: "POST", headers, body: "{}" })).status,
    ).toBe(429);

    // Health checks remain 200 indefinitely
    for (let i = 0; i < 5; i++) {
      const healthRes = await app.request("/health", { method: "GET", headers });
      expect(healthRes.status).toBe(200);
    }
  });

  it("evicts oldest buckets cleanly under a flood of 10k+ distinct IPs without exceeding maxBuckets", () => {
    const limiter = new VerdictRateLimiter({
      ipLimit: { maxRequests: 5, windowMs: 60_000 },
      pactLimit: { maxRequests: 5, windowMs: 60_000 },
      maxBuckets: 1_000,
    });

    for (let i = 0; i < 10_500; i++) {
      const ip = `203.0.${Math.floor(i / 256)}.${i % 256}`;
      const decision = limiter.check({ ip, pactId: `pact-${i}` });
      expect(decision.allowed).toBe(true);
    }

    expect(limiter.ipBucketCount).toBeLessThanOrEqual(1_000);
    expect(limiter.pactBucketCount).toBeLessThanOrEqual(1_000);
    expect(limiter.ipBucketCount).toBe(1_000);
    expect(limiter.pactBucketCount).toBe(1_000);
  });

  it("fails closed on invalid configuration and empty client IP", () => {
    expect(() => new VerdictRateLimiter({ ipLimit: { maxRequests: 0, windowMs: 1000 } })).toThrow(
      RangeError,
    );
    expect(() => new VerdictRateLimiter({ ipLimit: { maxRequests: 5, windowMs: -1 } })).toThrow(
      RangeError,
    );
    expect(
      () => new VerdictRateLimiter({ pactLimit: { maxRequests: 1.5, windowMs: 1000 } }),
    ).toThrow(RangeError);
    expect(
      () => new VerdictRateLimiter({ pactLimit: { maxRequests: 5, windowMs: Number.NaN } }),
    ).toThrow(RangeError);
    expect(() => new VerdictRateLimiter({ maxBuckets: 0 })).toThrow(RangeError);
    expect(() => new VerdictRateLimiter({ maxBuckets: -10 })).toThrow(RangeError);

    const limiter = new VerdictRateLimiter();
    const emptyIp = limiter.check({ ip: "   " });
    expect(emptyIp.allowed).toBe(false);
    expect(emptyIp.scope).toBe("ip");
    expect(emptyIp.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("preserves request body for downstream POST /v1/verdicts handler and handles malformed JSON gracefully", async () => {
    const app = new Hono();
    app.use(
      "*",
      createRateLimitMiddleware({
        ipLimit: { maxRequests: 5, windowMs: 60_000 },
        getClientIp: () => "198.51.100.42",
      }),
    );
    app.post("/v1/verdicts", async (c) => {
      const raw = await c.req.text();
      return c.json({ received: raw }, 200);
    });

    const res1 = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pact_id: "pact-body-check" }),
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ received: JSON.stringify({ pact_id: "pact-body-check" }) });

    const res2 = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-valid-json",
    });
    expect(res2.status).toBe(200);
  });

  it("supports reset(), non-verdict passthrough, x-real-ip, and pactId extraction variants", async () => {
    const limiter = new VerdictRateLimiter({
      ipLimit: { maxRequests: 1, windowMs: 10_000 },
      pactLimit: { maxRequests: 1, windowMs: 10_000 },
    });
    const app = new Hono();
    app.use("*", createRateLimitMiddleware({ limiter, trustProxy: true }));
    app.get("/v1/conditions", (c) => c.json({ conditions: [] }));
    app.post("/v1/verdicts", (c) => c.json({ ok: true }, 201));

    // Non-verdict route passes through untouched
    expect((await app.request("/v1/conditions")).status).toBe(200);

    // x-real-ip + top-level pactId
    const r1 = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "x-real-ip": "198.51.100.77", "content-type": "application/json" },
      body: JSON.stringify({ pactId: "pact-top" }),
    });
    expect(r1.status).toBe(201);

    // Second request from same IP is blocked until reset()
    const r2 = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "x-real-ip": "198.51.100.77", "content-type": "application/json" },
      body: JSON.stringify({ terms: { pact_id: "pact-nested" } }),
    });
    expect(r2.status).toBe(429);

    limiter.reset();
    expect(limiter.ipBucketCount).toBe(0);
    expect(limiter.pactBucketCount).toBe(0);

    // Allowed again after reset, using fallback IP header
    const r3 = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terms: { pact_id: "pact-nested" } }),
    });
    expect(r3.status).toBe(201);
  });
});
