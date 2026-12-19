import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PactwrightError, type PactwrightExtra } from "@pactwright-kit/core";
import {
  assertSafeOfferUrl,
  createServer,
  previewOfferTool,
  type PreviewOfferResult,
} from "../src/index.ts";

const SAMPLE_EXTRA: PactwrightExtra = {
  version: 2,
  mode: "escrow",
  condition: { kind: "json.schema", schema: { type: "object" } },
  deliveryKey: "11".repeat(32),
  verifier: "22".repeat(32),
  verifierUrl: "https://verifier.pactwright.test",
  pactContract: "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGTV3",
  silence: "refund",
  deadlines: { verdictLedgers: 120, settleLedgers: 240 },
  refundWindowLedgers: 17280,
};

function make402Body(extra: unknown = SAMPLE_EXTRA) {
  return {
    x402Version: 2,
    accepts: [
      {
        scheme: "pact",
        network: "stellar:testnet",
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        payTo: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        amount: "15000000",
        extra: {
          pactwright: extra,
        },
      },
    ],
  };
}

async function createConnectedClient(options?: {
  fetchImpl?: typeof fetch;
  allowPrivateHosts?: boolean;
}) {
  const server = createServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "preview-offer-test-client", version: "1.0.0" },
    { capabilities: {} },
  );
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

function parseToolText(res: unknown): unknown {
  const r = res as { content: Array<{ type: string; text: string }> };
  return JSON.parse(r.content[0]!.text);
}

describe("pactwright_preview_offer", () => {
  it("declares readOnlyHint: true and safe annotations", () => {
    expect(previewOfferTool.name).toBe("pactwright_preview_offer");
    expect(previewOfferTool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it("parses PactwrightExtra v2 terms from a 402 JSON body", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify(make402Body()), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    });

    const { client } = await createConnectedClient({ fetchImpl });
    const res = await client.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/api/fortune" },
    });

    expect(res.isError).toBeFalsy();
    const parsed = parseToolText(res) as PreviewOfferResult;
    expect(parsed.paywalled).toBe(true);
    if (parsed.paywalled) {
      expect(parsed.status).toBe(402);
      expect(parsed.offers).toHaveLength(1);
      expect(parsed.offers[0]?.price).toBe("1.5");
      expect(parsed.offers[0]?.amountStroops).toBe("15000000");
      expect(parsed.offers[0]?.pactwright).toEqual(SAMPLE_EXTRA);
    }
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://seller.example.com/api/fortune",
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
  });

  it("parses PactwrightExtra v2 terms from a base64 PAYMENT-REQUIRED header", async () => {
    const encoded = Buffer.from(JSON.stringify(make402Body()), "utf8").toString("base64");
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response("", {
        status: 402,
        headers: { "PAYMENT-REQUIRED": encoded },
      });
    });

    const { client } = await createConnectedClient({ fetchImpl });
    const res = await client.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/api/header-402", method: "POST" },
    });

    expect(res.isError).toBeFalsy();
    const parsed = parseToolText(res) as PreviewOfferResult;
    expect(parsed.paywalled).toBe(true);
    if (parsed.paywalled) {
      expect(parsed.offers[0]?.scheme).toBe("pact");
      expect(parsed.offers[0]?.pactwright.mode).toBe("escrow");
    }
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://seller.example.com/api/header-402",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("reports paywalled: false when URL returns 200 without 402", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const { client } = await createConnectedClient({ fetchImpl });
    const res = await client.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://public.example.com/free" },
    });

    expect(res.isError).toBeFalsy();
    const parsed = parseToolText(res) as PreviewOfferResult;
    expect(parsed).toEqual({
      url: "https://public.example.com/free",
      paywalled: false,
      status: 200,
    });
  });

  it("blocks non-HTTP(S) schemes and private/loopback SSRF targets by default", () => {
    const blockedUrls = [
      "file:///etc/passwd",
      "ftp://seller.example.com/resource",
      "javascript:alert(1)",
      "https://user:pass@seller.example.com/api",
      "http://localhost:3000/api",
      "http://sub.localhost/api",
      "http://service.local/api",
      "http://metadata.internal/api",
      "http://127.0.0.1:8080/api",
      "http://10.0.0.5/api",
      "http://172.16.0.1/api",
      "http://192.168.1.10/api",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/api",
      "http://0.0.0.0/api",
      "http://[::1]:3000/api",
      "http://[::]/api",
      "http://[fc00::1]/api",
      "http://[fd12:3456::1]/api",
      "http://[fe80::1]/api",
      "http://[::ffff:127.0.0.1]/api",
      "http://[::ffff:169.254.169.254]/api",
    ];

    for (const url of blockedUrls) {
      expect(() => assertSafeOfferUrl(url), `expected SSRF block for ${url}`).toThrow(
        PactwrightError,
      );
    }

    // Invalid URL syntax fails closed too
    expect(() => assertSafeOfferUrl("not a url")).toThrow(PactwrightError);

    // Public HTTP(S) URLs pass
    expect(assertSafeOfferUrl("https://seller.example.com/api").hostname).toBe(
      "seller.example.com",
    );
  });

  it("allows localhost when allowPrivateHosts is opted in, but still blocks file://", async () => {
    // file:// is never allowed even with allowPrivateHosts: true
    expect(() => assertSafeOfferUrl("file:///etc/passwd", { allowPrivateHosts: true })).toThrow(
      /Unsupported URL scheme/,
    );

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify(make402Body()), { status: 402 });
    });

    // Without opt-in, MCP tool rejects localhost before calling fetch
    const { client: strictClient } = await createConnectedClient({ fetchImpl });
    const blockedRes = await strictClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "http://localhost:4000/translate" },
    });
    expect(blockedRes.isError).toBe(true);
    expect((parseToolText(blockedRes) as { error: string }).error).toMatch(/SSRF guard/);
    expect(fetchImpl).not.toHaveBeenCalled();

    // With opt-in, localhost succeeds
    const { client: localClient } = await createConnectedClient({
      fetchImpl,
      allowPrivateHosts: true,
    });
    const okRes = await localClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "http://localhost:4000/translate" },
    });
    expect(okRes.isError).toBeFalsy();
    expect((parseToolText(okRes) as PreviewOfferResult).paywalled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("fails closed on redirects, non-200/402 status codes, malformed 402 payloads, or invalid PactwrightExtra", async () => {
    // 3xx redirect rejected to prevent SSRF bypass
    const redirectFetch = vi.fn<typeof fetch>(async () => {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } });
    });
    const { client: redirectClient } = await createConnectedClient({ fetchImpl: redirectFetch });
    const redirectRes = await redirectClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/redirect" },
    });
    expect(redirectRes.isError).toBe(true);
    expect((parseToolText(redirectRes) as { error: string }).error).toMatch(/redirect/i);

    // 503 server error
    const errFetch = vi.fn<typeof fetch>(async () => new Response("unavailable", { status: 503 }));
    const { client: errClient } = await createConnectedClient({ fetchImpl: errFetch });
    const errRes = await errClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/down" },
    });
    expect(errRes.isError).toBe(true);
    expect((parseToolText(errRes) as { error: string }).error).toMatch(/HTTP 503/);

    // Malformed PAYMENT-REQUIRED header
    const badHeaderFetch = vi.fn<typeof fetch>(
      async () => new Response("", { status: 402, headers: { "PAYMENT-REQUIRED": "!!!not-json" } }),
    );
    const { client: badHeaderClient } = await createConnectedClient({ fetchImpl: badHeaderFetch });
    const badHeaderRes = await badHeaderClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/bad-header" },
    });
    expect(badHeaderRes.isError).toBe(true);
    expect((parseToolText(badHeaderRes) as { error: string }).error).toMatch(/PAYMENT-REQUIRED/);

    // Invalid JSON body
    const badJsonFetch = vi.fn<typeof fetch>(async () => new Response("not json", { status: 402 }));
    const { client: badJsonClient } = await createConnectedClient({ fetchImpl: badJsonFetch });
    const badJsonRes = await badJsonClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/bad-json" },
    });
    expect(badJsonRes.isError).toBe(true);

    // Empty accepts array
    const emptyAcceptsFetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ x402Version: 2, accepts: [] }), { status: 402 }),
    );
    const { client: emptyClient } = await createConnectedClient({ fetchImpl: emptyAcceptsFetch });
    const emptyRes = await emptyClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/empty" },
    });
    expect(emptyRes.isError).toBe(true);

    // 402 without extra.pactwright
    const noPactwrightFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 2,
            accepts: [
              {
                scheme: "exact",
                network: "stellar:testnet",
                asset: "X",
                payTo: "G",
                amount: "100",
                extra: {},
              },
            ],
          }),
          { status: 402 },
        ),
    );
    const { client: noPwClient } = await createConnectedClient({ fetchImpl: noPactwrightFetch });
    const noPwRes = await noPwClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/no-pw" },
    });
    expect(noPwRes.isError).toBe(true);
    expect((parseToolText(noPwRes) as { error: string }).error).toMatch(/no PactwrightExtra v2/);

    // 402 with invalid PactwrightExtra v2 (wrong version)
    const badExtraFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(make402Body({ ...SAMPLE_EXTRA, version: 1 })), { status: 402 }),
    );
    const { client: badExtraClient } = await createConnectedClient({ fetchImpl: badExtraFetch });
    const badExtraRes = await badExtraClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/bad-extra" },
    });
    expect(badExtraRes.isError).toBe(true);
    expect((parseToolText(badExtraRes) as { error: string }).error).toMatch(
      /extra\.pactwright\.version/,
    );

    // 402 with invalid amount stroops
    const badAmountBody = make402Body();
    badAmountBody.accepts[0]!.amount = "not-a-number";
    const badAmountFetch = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify(badAmountBody), { status: 402 }),
    );
    const { client: badAmountClient } = await createConnectedClient({ fetchImpl: badAmountFetch });
    const badAmountRes = await badAmountClient.callTool({
      name: "pactwright_preview_offer",
      arguments: { url: "https://seller.example.com/bad-amount" },
    });
    expect(badAmountRes.isError).toBe(true);
    expect((parseToolText(badAmountRes) as { error: string }).error).toMatch(
      /Incomplete payment requirement/,
    );
  });
});
