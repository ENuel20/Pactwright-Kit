import { describe, it, expect, vi } from "vitest";
import { DiscoveryBazaar, isValidSellerListing } from "../src/discovery-bazaar/index.ts";
import type { SellerListing } from "../src/types.ts";

function makeListing(overrides: Partial<SellerListing> = {}): SellerListing {
  return {
    resourceUrl: "https://seller.example/api/translate",
    seller: "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO",
    mode: "escrow",
    price: "1.00",
    verifier: "1".repeat(64),
    silence: "refund",
    refundWindowLedgers: 17280,
    ...overrides,
  };
}

describe("DiscoveryBazaar edge cases", () => {
  it("returns empty array cleanly for empty items: [] response", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
    );
    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
    });

    const results = await discovery.search({ query: "" });
    expect(results).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("collects valid listings across multi-page cursor responses", async () => {
    const page1Listing = makeListing({
      resourceUrl: "https://seller1.example/api/translate",
      price: "0.50",
    });
    const page2Listing = makeListing({
      resourceUrl: "https://seller2.example/api/translate-pro",
      mode: "exact-refund",
      price: "1.25",
      refundFloat: "50.00",
    });
    const page3Listing = makeListing({
      resourceUrl: "https://seller3.example/api/ocr",
      price: "2.00",
    });

    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/api/catalog")) {
        return new Response(JSON.stringify({ items: [page1Listing], nextCursor: "cursor-2" }), {
          status: 200,
        });
      }
      if (url.includes("cursor=cursor-2")) {
        return new Response(JSON.stringify({ items: [page2Listing], next_cursor: "cursor-3" }), {
          status: 200,
        });
      }
      if (url.includes("cursor=cursor-3")) {
        return new Response(JSON.stringify({ items: [page3Listing], nextCursor: null }), {
          status: 200,
        });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test/",
      fetchImpl,
    });

    const results = await discovery.search({ query: "translate" });
    expect(requestedUrls).toEqual([
      "https://mock.bazaar.test/api/catalog",
      "https://mock.bazaar.test/api/catalog?cursor=cursor-2",
      "https://mock.bazaar.test/api/catalog?cursor=cursor-3",
    ]);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.resourceUrl)).toEqual([
      "https://seller1.example/api/translate",
      "https://seller2.example/api/translate-pro",
    ]);
  });

  it("stops pagination safely when server repeats a cursor or reaches maxPages", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ items: [makeListing()], nextCursor: "loop-cursor" }), {
          status: 200,
        }),
    );
    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
      maxPages: 5,
    });

    const results = await discovery.search({ query: "" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(2);
  });

  it("skips malformed entries with a warning without crashing discovery for valid sellers", async () => {
    const valid = makeListing({ resourceUrl: "https://good.example/api/translate" });
    const malformedEntries: unknown[] = [
      null,
      "not-an-object",
      {
        resourceUrl: "ftp://bad-scheme.example/api",
        seller: "G1",
        mode: "escrow",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: 10,
      },
      {
        resourceUrl: "https://missing-seller.example/api",
        seller: "",
        mode: "escrow",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: 10,
      },
      {
        resourceUrl: "https://bad-mode.example/api",
        seller: "G1",
        mode: "upto",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: 10,
      },
      {
        resourceUrl: "https://bad-price.example/api",
        seller: "G1",
        mode: "escrow",
        price: "not-a-price",
        verifier: "v",
        refundWindowLedgers: 10,
      },
      {
        resourceUrl: "https://neg-window.example/api",
        seller: "G1",
        mode: "escrow",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: -5,
      },
      {
        resourceUrl: "https://bad-silence.example/api",
        seller: "G1",
        mode: "escrow",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: 10,
        silence: "burn",
      },
      {
        resourceUrl: "https://bad-float.example/api",
        seller: "G1",
        mode: "exact-refund",
        price: "1.00",
        verifier: "v",
        refundWindowLedgers: 10,
        refundFloat: "abc",
      },
      {
        resourceUrl: "https://missing-verifier.example/api",
        seller: "G1",
        mode: "escrow",
        price: "1.00",
        verifier: "",
        refundWindowLedgers: 10,
      },
    ];

    const warnings: Array<{ message: string; entry: unknown }> = [];
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ items: [malformedEntries[0], valid, ...malformedEntries.slice(1)] }),
          { status: 200 },
        ),
    );

    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
      onWarn: (message, entry) => warnings.push({ message, entry }),
    });

    const results = await discovery.search({ query: "" });
    expect(results).toEqual([valid]);
    expect(warnings).toHaveLength(malformedEntries.length);
    for (const w of warnings) {
      expect(w.message).toContain("Skipping malformed Bazaar listing");
    }
  });

  it("fails closed on HTTP 503 service unavailable", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response("Service Unavailable", { status: 503 }),
    );
    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
    });

    await expect(discovery.search({ query: "" })).rejects.toThrow(/HTTP 503/);
  });

  it("fails closed on HTTP 503 on a subsequent page", async () => {
    let call = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      call++;
      if (call === 1) {
        return new Response(JSON.stringify({ items: [makeListing()], nextCursor: "p2" }), {
          status: 200,
        });
      }
      return new Response("Overloaded", { status: 503 });
    });
    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
    });

    await expect(discovery.search({ query: "" })).rejects.toThrow(/HTTP 503/);
  });

  it("aborts and fails closed when a catalog request times out", async () => {
    const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const discovery = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl,
      timeoutMs: 25,
    });

    await expect(discovery.search({ query: "" })).rejects.toThrow(/timed out/i);
  });

  it("fails closed on malformed JSON or invalid top-level payload", async () => {
    const badJsonFetch = vi.fn<typeof fetch>(
      async () => new Response("{not-json", { status: 200 }),
    );
    const d1 = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl: badJsonFetch,
    });
    await expect(d1.search({ query: "" })).rejects.toThrow(/Failed to query Bazaar catalog/);

    const nullPayloadFetch = vi.fn<typeof fetch>(async () => new Response("null", { status: 200 }));
    const d2 = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl: nullPayloadFetch,
    });
    await expect(d2.search({ query: "" })).rejects.toThrow(/invalid payload/);

    const badItemsFetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ items: "wrong" }), { status: 200 }),
    );
    const d3 = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl: badItemsFetch,
    });
    await expect(d3.search({ query: "" })).rejects.toThrow(/entries field must be an array/);

    const badCursorFetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ items: [], nextCursor: 123 }), { status: 200 }),
    );
    const d4 = new DiscoveryBazaar({
      bazaarUrl: "https://mock.bazaar.test",
      fetchImpl: badCursorFetch,
    });
    await expect(d4.search({ query: "" })).rejects.toThrow(/pagination cursor must be a string/);
  });

  it("rejects invalid constructor options fail-closed", () => {
    expect(() => new DiscoveryBazaar({ timeoutMs: 0 })).toThrow(RangeError);
    expect(() => new DiscoveryBazaar({ timeoutMs: -100 })).toThrow(RangeError);
    expect(() => new DiscoveryBazaar({ timeoutMs: Number.NaN })).toThrow(RangeError);
    expect(() => new DiscoveryBazaar({ maxPages: 0 })).toThrow(RangeError);
    expect(() => new DiscoveryBazaar({ maxPages: 1.5 })).toThrow(RangeError);
  });

  it("validates SellerListing helper directly", () => {
    expect(isValidSellerListing(makeListing())).toBe(true);
    expect(isValidSellerListing([])).toBe(false);
    expect(isValidSellerListing({ ...makeListing(), price: "-1.00" })).toBe(false);
  });

  it("logs to console.warn by default when skipping a malformed listing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify([{ bad: true }, makeListing()]), { status: 200 }),
      );
      const discovery = new DiscoveryBazaar({
        bazaarUrl: "https://mock.bazaar.test",
        fetchImpl,
      });
      const results = await discovery.search({ query: "" });
      expect(results).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledOnce();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
