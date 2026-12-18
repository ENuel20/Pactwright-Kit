import { describe, it, expect, vi } from "vitest";
import {
  createIdempotencyCache,
  IdempotencyCacheError,
  type CachedPaidResponse,
} from "../src/idempotency-cache.ts";

const PACT_A = "a".repeat(64);
const PACT_B = "b".repeat(64);
const PACT_C = "c".repeat(64);

function makeDeliveredResponse(body: string, receipt = "sha256=" + "1".repeat(64) + "; sig=AAAA"): CachedPaidResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json", "x-custom": "ok" },
    bodyBytes: new TextEncoder().encode(body),
    deliveryReceipt: receipt,
  };
}

describe("IdempotencyCache (#243)", () => {
  it("executes the handler exactly once and replays exact status, headers, bodyBytes, and deliveryReceipt on retries", async () => {
    const cache = createIdempotencyCache({ maxEntries: 10, ttlMs: 60_000 });
    const handler = vi.fn(async () => makeDeliveredResponse('{"translation":"hola"}'));

    const first = await cache.execute(PACT_A, handler);
    expect(first.kind).toBe("fresh");
    if (first.kind === "fresh") {
      expect(first.cached).toBe(true);
      expect(first.response.status).toBe(200);
      expect(new TextDecoder().decode(first.response.bodyBytes)).toBe('{"translation":"hola"}');
      expect(first.response.deliveryReceipt).toContain("sha256=");
    }

    // Retry with uppercase hex pact_id still hits the same cache key
    const second = await cache.execute(PACT_A.toUpperCase(), handler);
    expect(second.kind).toBe("replay");
    if (second.kind === "replay") {
      expect(second.response.status).toBe(200);
      expect(second.response.headers).toEqual({ "content-type": "application/json", "x-custom": "ok" });
      expect(new TextDecoder().decode(second.response.bodyBytes)).toBe('{"translation":"hola"}');
      expect(second.response.deliveryReceipt).toBe("sha256=" + "1".repeat(64) + "; sig=AAAA");

      // Mutating returned bodyBytes/headers does not corrupt cached entry
      second.response.bodyBytes[0] = 0;
      second.response.headers["x-custom"] = "mutated";
    }

    const third = await cache.execute(PACT_A, handler);
    expect(third.kind).toBe("replay");
    if (third.kind === "replay") {
      expect(new TextDecoder().decode(third.response.bodyBytes)).toBe('{"translation":"hola"}');
      expect(third.response.headers["x-custom"]).toBe("ok");
    }

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent in-flight duplicate requests so the handler executes only once", async () => {
    const cache = createIdempotencyCache({ inFlightPolicy: "coalesce" });
    let resolveWork!: (value: CachedPaidResponse) => void;
    const handler = vi.fn(
      () =>
        new Promise<CachedPaidResponse>((resolve) => {
          resolveWork = resolve;
        }),
    );

    const p1 = cache.execute(PACT_A, handler);
    const p2 = cache.execute(PACT_A, handler);

    // execute() checks terminal state asynchronously before it starts the handler.
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    resolveWork(makeDeliveredResponse("coalesced-payload"));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(r1.kind).toBe("fresh");
    expect(r2.kind).toBe("replay");
    if (r1.kind === "fresh" && r2.kind === "replay") {
      expect(r2.response.deliveryReceipt).toBe(r1.response.deliveryReceipt);
      expect(new TextDecoder().decode(r2.response.bodyBytes)).toBe("coalesced-payload");
    }
  });

  it("returns 409 Conflict for concurrent duplicate requests when inFlightPolicy is conflict", async () => {
    const cache = createIdempotencyCache({ inFlightPolicy: "conflict" });
    let resolveWork!: (value: CachedPaidResponse) => void;
    const handler = vi.fn(
      () =>
        new Promise<CachedPaidResponse>((resolve) => {
          resolveWork = resolve;
        }),
    );

    const p1 = cache.execute(PACT_A, handler);
    const r2 = await cache.execute(PACT_A, handler);

    expect(r2.kind).toBe("conflict");
    if (r2.kind === "conflict") {
      expect(r2.status).toBe(409);
    }

    resolveWork(makeDeliveredResponse("done"));
    const r1 = await p1;
    expect(r1.kind).toBe("fresh");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("never caches 5xx error responses", async () => {
    const cache = createIdempotencyCache();
    let calls = 0;
    const handler = vi.fn(async (): Promise<CachedPaidResponse> => {
      calls++;
      if (calls === 1) {
        return {
          status: 503,
          headers: { "content-type": "application/json" },
          bodyBytes: new TextEncoder().encode('{"error":"upstream down"}'),
          deliveryReceipt: "",
        };
      }
      return makeDeliveredResponse('{"ok":true}');
    });

    const first = await cache.execute(PACT_A, handler);
    expect(first.kind).toBe("fresh");
    if (first.kind === "fresh") {
      expect(first.cached).toBe(false);
      expect(first.response.status).toBe(503);
    }
    expect(cache.get(PACT_A)).toBeUndefined();

    // Subsequent retry re-executes and now succeeds + caches
    const second = await cache.execute(PACT_A, handler);
    expect(second.kind).toBe("fresh");
    if (second.kind === "fresh") {
      expect(second.cached).toBe(true);
      expect(second.response.status).toBe(200);
    }
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("refuses terminal pacts (Settled and Released) even if previously cached", async () => {
    const externalTerminal = new Set<string>([PACT_B]);
    const cache = createIdempotencyCache({
      isTerminal: (id) => (externalTerminal.has(id) ? "Released" : false),
    });

    const handler = vi.fn(async () => makeDeliveredResponse("delivered"));
    const first = await cache.execute(PACT_A, handler);
    expect(first.kind).toBe("fresh");

    // Mark PACT_A Settled -> subsequent replay must be refused with 409
    cache.markTerminal(PACT_A, "Settled");
    const afterSettled = await cache.execute(PACT_A, handler);
    expect(afterSettled.kind).toBe("terminal");
    if (afterSettled.kind === "terminal") {
      expect(afterSettled.status).toBe(409);
      expect(afterSettled.state).toBe("Settled");
    }

    // External Released pact is refused without calling handler
    const releasedRes = await cache.execute(PACT_B, handler);
    expect(releasedRes.kind).toBe("terminal");
    if (releasedRes.kind === "terminal") {
      expect(releasedRes.status).toBe(409);
      expect(releasedRes.state).toBe("Released");
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("enforces bounded LRU size and TTL expiration", async () => {
    let now = 1_000;
    const cache = createIdempotencyCache({
      maxEntries: 2,
      ttlMs: 500,
      now: () => now,
    });

    expect(cache.set(PACT_A, makeDeliveredResponse("a"))).toBe(true);
    expect(cache.set(PACT_B, makeDeliveredResponse("b"))).toBe(true);
    // Access A so B becomes least-recently-used
    expect(cache.get(PACT_A)).toBeDefined();
    expect(cache.set(PACT_C, makeDeliveredResponse("c"))).toBe(true);

    expect(cache.size).toBe(2);
    expect(cache.get(PACT_B)).toBeUndefined();
    expect(cache.get(PACT_A)).toBeDefined();
    expect(cache.get(PACT_C)).toBeDefined();

    // Advance past TTL -> entries expire
    now += 500;
    expect(cache.get(PACT_A)).toBeUndefined();
    expect(cache.get(PACT_C)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("fails closed on invalid configuration, invalid pact_id, or malformed handler response", async () => {
    expect(() => createIdempotencyCache({ maxEntries: 0 })).toThrow(IdempotencyCacheError);
    expect(() => createIdempotencyCache({ maxEntries: 1.5 })).toThrow(IdempotencyCacheError);
    expect(() => createIdempotencyCache({ ttlMs: -10 })).toThrow(IdempotencyCacheError);
    expect(() => createIdempotencyCache({ ttlMs: Number.POSITIVE_INFINITY })).toThrow(IdempotencyCacheError);
    expect(() =>
      createIdempotencyCache({ inFlightPolicy: "invalid" as unknown as "coalesce" }),
    ).toThrow(IdempotencyCacheError);

    const cache = createIdempotencyCache();
    expect(() => cache.get("not-a-hex-pact-id")).toThrow(IdempotencyCacheError);
    await expect(cache.execute("1234", async () => makeDeliveredResponse("x"))).rejects.toThrow(
      IdempotencyCacheError,
    );
    await expect(
      cache.execute(PACT_A, null as unknown as () => Promise<CachedPaidResponse>),
    ).rejects.toThrow(IdempotencyCacheError);

    // Malformed response shape fails closed
    await expect(
      cache.execute(PACT_A, async () => ({
        status: 999,
        headers: {},
        bodyBytes: new Uint8Array(),
        deliveryReceipt: "r",
      })),
    ).rejects.toThrow(IdempotencyCacheError);
  });
});
