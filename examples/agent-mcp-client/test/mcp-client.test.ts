import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Pactwright } from "@pactwright-kit/agent";
import { createServer } from "@pactwright-kit/mcp";
import { runMcpClientFlow, safeDisputePact, safeGetPact, parseToolResponse } from "../src/index.ts";

function createMockAgent(overrides: Partial<Pactwright> = {}): Pactwright {
  return {
    find: vi.fn(async () => [
      {
        resourceUrl: "https://seller.test/translate",
        seller: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        mode: "exact-refund" as const,
        price: "0.75",
        verifier: "02".repeat(32),
        refundWindowLedgers: 17280,
        score: 95,
      },
    ]),
    buy: vi.fn(async () => ({
      terms: {
        pactId: "ab".repeat(32),
        mode: "exact-refund" as const,
        buyer: "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO",
        seller: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        resourceUrl: "https://seller.test/translate",
        cap: "0.75",
        nonce: "1",
        conditionHash: "02".repeat(32),
        condition: { kind: "document.translation", lang: "es", minPages: 1 },
        verifier: "03".repeat(32),
        metered: false,
        refundWindowLedgers: 17280,
      },
      body: new Uint8Array(new TextEncoder().encode("Hola mundo")),
      deliveryReceipt: "sha256=" + "cd".repeat(32) + "; sig=dGVzdA==",
      paymentTx: "tx_mcp_example_001",
    })),
    await: vi.fn(async () => "settled" as const),
    pact: vi.fn(async (pactId: string) => ({
      found: false as const,
      pactId,
      reason: "the pact contract has no pact with this id",
    })),
    dispute: vi.fn(async () => ({
      verdict: "DENY" as const,
      amount: "0",
      envelopeRef: "verdict-v1 sha256=" + "dd".repeat(32),
      milestone: "dispute-1" as const,
    })),
    certificate: vi.fn(async () => ({
      pactId: "ab".repeat(32),
      transition: "settled" as const,
      toSeller: "0.75",
      toBuyer: "0",
      leaf: "0a".repeat(32),
      status: "pending" as const,
      receiptAnchor: "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGTV3",
      txs: [{ stage: "settled", hash: "tx_cert" }],
    })),
    ...overrides,
  };
}

describe("examples/agent-mcp-client (#295)", () => {
  it("discovers tools, enforces budget check, purchases safely, and inspects pact over InMemoryTransport", async () => {
    const agent = createMockAgent();
    const result = await runMcpClientFlow({
      agent,
      query: "translate",
      maxBudget: "1.00",
      condition: { kind: "document.translation", lang: "es", minPages: 1 },
      idempotencyKey: "mcp-example-key-1",
    });

    expect(result.discoveredTools).toEqual(
      expect.arrayContaining([
        "pactwright_find_sellers",
        "pactwright_buy",
        "pactwright_get_pact",
        "pactwright_dispute",
        "pactwright_get_certificate",
      ]),
    );
    expect(result.budgetApproved).toBe(true);
    expect(result.purchased).toBe(true);
    expect(result.selectedSeller?.resourceUrl).toBe("https://seller.test/translate");
    expect(result.purchase?.pactId).toBe("ab".repeat(32));
    expect(result.purchase?.body).toBe("Hola mundo");
    expect(result.pactStatus).toEqual({
      ok: true,
      data: expect.objectContaining({
        found: false,
        mode: "exact-refund",
        delivered: true,
      }),
    });
    expect(agent.find).toHaveBeenCalledTimes(1);
    expect(agent.buy).toHaveBeenCalledTimes(1);
  });

  it("refuses purchase when seller price exceeds maxBudget without calling buy", async () => {
    const agent = createMockAgent({
      find: vi.fn(async () => [
        {
          resourceUrl: "https://expensive.test/translate",
          seller: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
          mode: "escrow" as const,
          price: "5.00",
          verifier: "02".repeat(32),
          refundWindowLedgers: 17280,
          score: 90,
        },
      ]),
    });

    const result = await runMcpClientFlow({
      agent,
      query: "translate",
      maxBudget: "1.00",
      condition: { kind: "document.translation", lang: "es", minPages: 1 },
    });

    expect(result.budgetApproved).toBe(false);
    expect(result.purchased).toBe(false);
    expect(result.reason).toContain("fails budget check");
    expect(agent.buy).not.toHaveBeenCalled();
  });

  it("gracefully handles refused get_pact and dispute responses without crashing", async () => {
    const agent = createMockAgent({
      pact: vi.fn(async () => {
        throw new Error("RPC node unavailable");
      }),
    });

    const server = createServer({ agent });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "test-refusal-client", version: "0.1.0" },
      { capabilities: {} },
    );

    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

      // Refused get_pact (RPC failure surfaced as MCP isError)
      const pactRes = await safeGetPact(client, "ff".repeat(32));
      expect(pactRes.ok).toBe(false);
      if (!pactRes.ok) {
        expect(pactRes.error).toContain("RPC node unavailable");
      }

      // Refused dispute for unknown pact (no terms stored on server)
      const disputeUnknown = await safeDisputePact(client, "ff".repeat(32), [
        { uri: "https://bucket.test/out.txt", sha256: "ab".repeat(32), mimeType: "text/plain" },
      ]);
      expect(disputeUnknown.ok).toBe(false);
      if (!disputeUnknown.ok) {
        expect(disputeUnknown.error).toContain("nothing was filed");
      }

      // Refused dispute with empty evidence array
      const disputeNoEvidence = await safeDisputePact(client, "ab".repeat(32), []);
      expect(disputeNoEvidence.ok).toBe(false);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it("handles refused dispute during end-to-end flow without crashing", async () => {
    const agent = createMockAgent();
    const result = await runMcpClientFlow({
      agent,
      query: "translate",
      maxBudget: "1.00",
      condition: { kind: "document.translation", lang: "es", minPages: 1 },
      evidence: [], // empty evidence is refused by pactwright_dispute
    });

    expect(result.purchased).toBe(true);
    expect(result.disputeResult?.ok).toBe(false);
  });

  it("fails closed on invalid inputs (empty query, invalid maxBudget, invalid seller price)", async () => {
    const agent = createMockAgent();

    const emptyQuery = await runMcpClientFlow({
      agent,
      query: "   ",
      maxBudget: "1.00",
      condition: {},
    });
    expect(emptyQuery.purchased).toBe(false);
    expect(emptyQuery.reason).toContain("Invalid query");

    for (const badBudget of ["", "0", "-2.50", "NaN", "Infinity", "free"]) {
      const res = await runMcpClientFlow({
        agent,
        query: "translate",
        maxBudget: badBudget,
        condition: {},
      });
      expect(res.purchased).toBe(false);
      expect(res.budgetApproved).toBe(false);
      expect(res.reason).toContain("Invalid maxBudget");
    }

    expect(agent.find).not.toHaveBeenCalled();
    expect(agent.buy).not.toHaveBeenCalled();

    // Seller listing with malformed price must fail closed
    const badPriceAgent = createMockAgent({
      find: vi.fn(async () => [
        {
          resourceUrl: "https://badprice.test/api",
          seller: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
          mode: "exact-refund" as const,
          price: "not-a-price",
          verifier: "02".repeat(32),
          refundWindowLedgers: 17280,
          score: 50,
        },
      ]),
    });

    const badPriceRes = await runMcpClientFlow({
      agent: badPriceAgent,
      query: "translate",
      maxBudget: "1.00",
      condition: {},
    });
    expect(badPriceRes.purchased).toBe(false);
    expect(badPriceRes.budgetApproved).toBe(false);
    expect(badPriceAgent.buy).not.toHaveBeenCalled();
  });

  it("fails closed when seller discovery errors or returns no sellers", async () => {
    const emptyAgent = createMockAgent({
      find: vi.fn(async () => []),
    });
    const noSellers = await runMcpClientFlow({
      agent: emptyAgent,
      query: "nonexistent",
      maxBudget: "1.00",
      condition: {},
    });
    expect(noSellers.purchased).toBe(false);
    expect(noSellers.reason).toContain("No sellers found");
    expect(emptyAgent.buy).not.toHaveBeenCalled();

    const failingAgent = createMockAgent({
      find: vi.fn(async () => {
        throw new Error("Discovery backend timeout");
      }),
    });
    const failed = await runMcpClientFlow({
      agent: failingAgent,
      query: "translate",
      maxBudget: "1.00",
      condition: {},
    });
    expect(failed.purchased).toBe(false);
    expect(failed.reason).toContain("Discovery backend timeout");
    expect(failingAgent.buy).not.toHaveBeenCalled();
  });

  it("parseToolResponse fails closed on non-JSON or empty payloads", () => {
    expect(parseToolResponse({ content: [] })).toEqual({
      ok: false,
      error: "MCP tool returned empty response",
    });
    expect(parseToolResponse({ content: [{ type: "text", text: "not-json" }] })).toEqual({
      ok: false,
      error: "MCP tool returned non-JSON text payload",
    });
    expect(
      parseToolResponse({ isError: true, content: [{ type: "text", text: "plain error" }] }),
    ).toEqual({
      ok: false,
      error: "plain error",
    });
  });
});
