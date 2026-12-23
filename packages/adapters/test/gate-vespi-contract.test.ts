import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { GateVespi } from "../src/index.ts";

describe("GateVespi fail-closed contract suite (P7-12, #287)", () => {
  const agent = Keypair.random().publicKey();
  const baseUrl = "https://vespi.mock.internal";

  it("approves budget and forwards auth header and request payload on 200 OK", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${baseUrl}/v1/budget-approvals`);
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers.Authorization).toBe("Bearer vespi-secret-key");

      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        agent,
        amount: "25.00",
        asset: "USDC",
        expires_at: "2099-01-01T00:00:00.000Z",
      });

      return new Response(
        JSON.stringify({
          approved: true,
          approved_amount: "25.00",
          funding_tx: "tx_vespi_approved_001",
          expires_at: "2099-01-01T00:00:00.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const gate = new GateVespi({
      vespiApiUrl: `${baseUrl}/`,
      apiKey: "vespi-secret-key",
      fetchImpl,
    });

    const result = await gate.approveBudget({
      agent,
      amount: "25.00",
      asset: "USDC",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });

    expect(result).toEqual({
      approved: true,
      fundingTx: "tx_vespi_approved_001",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("approves budget when Vespi responds with status: 'approved' and higher approved_amount", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          status: "approved",
          approved_amount: "30.00",
          funding_tx: "tx_vespi_higher_002",
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
    const result = await gate.approveBudget({
      agent,
      amount: "25.00",
      asset: "USDC",
    });

    expect(result).toEqual({
      approved: true,
      fundingTx: "tx_vespi_higher_002",
    });
  });

  it("auto-approves below threshold without calling Vespi, and calls Vespi above threshold", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ approved: false }), { status: 200 });
    }) as unknown as typeof fetch;

    const gate = new GateVespi({
      vespiApiUrl: baseUrl,
      autoApproveBelow: "10.00",
      fetchImpl,
    });

    const under = await gate.approveBudget({ agent, amount: "10.00", asset: "USDC" });
    expect(under).toEqual({ approved: true });
    expect(fetchImpl).not.toHaveBeenCalled();

    const over = await gate.approveBudget({ agent, amount: "10.01", asset: "USDC" });
    expect(over).toEqual({ approved: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails closed on explicit denied responses and never leaks fundingTx", async () => {
    const responses = [
      { approved: false, funding_tx: "tx_should_not_leak" },
      { status: "denied", funding_tx: "tx_should_not_leak" },
      { status: "pending" },
      {},
    ];

    for (const payload of responses) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as unknown as typeof fetch;

      const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
      const result = await gate.approveBudget({ agent, amount: "15.00", asset: "USDC" });
      expect(result).toEqual({ approved: false });
      expect(result.fundingTx).toBeUndefined();
    }
  });

  it("fails closed on request timeout / AbortError", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "AbortError");
    }) as unknown as typeof fetch;

    const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
    const result = await gate.approveBudget({ agent, amount: "15.00", asset: "USDC" });

    expect(result).toEqual({ approved: false });
  });

  it("fails closed on network error", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as typeof fetch;

    const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
    const result = await gate.approveBudget({ agent, amount: "15.00", asset: "USDC" });

    expect(result).toEqual({ approved: false });
  });

  it("fails closed on HTTP 500 and other non-2xx statuses", async () => {
    for (const status of [400, 401, 403, 429, 500, 502, 503]) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify({ approved: true, funding_tx: "tx_bad" }), { status });
      }) as unknown as typeof fetch;

      const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
      const result = await gate.approveBudget({ agent, amount: "20.00", asset: "USDC" });
      expect(result).toEqual({ approved: false });
    }
  });

  it("fails closed on invalid JSON and non-object JSON payloads", async () => {
    const badBodies = [
      "<html>502 Bad Gateway</html>",
      "{not-valid-json",
      "",
      "null",
      "[]",
      '"approved"',
      "true",
      "42",
    ];

    for (const body of badBodies) {
      const fetchImpl = vi.fn(async () => {
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch;

      const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
      const result = await gate.approveBudget({ agent, amount: "20.00", asset: "USDC" });
      expect(result).toEqual({ approved: false });
    }
  });

  it("fails closed when Vespi approves a lower or malformed amount than requested", async () => {
    const mismatchedPayloads = [
      { approved: true, approved_amount: "10.00", funding_tx: "tx_short_1" },
      { approved: true, amount: "24.99", funding_tx: "tx_short_2" },
      { status: "approved", approved_amount: "0", funding_tx: "tx_zero" },
      { approved: true, approved_amount: "-5.00", funding_tx: "tx_neg" },
      { approved: true, approved_amount: "not-a-number", funding_tx: "tx_nan" },
    ];

    for (const payload of mismatchedPayloads) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as unknown as typeof fetch;

      const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
      const result = await gate.approveBudget({ agent, amount: "25.00", asset: "USDC" });
      expect(result).toEqual({ approved: false });
      expect(result.fundingTx).toBeUndefined();
    }
  });

  it("fails closed when Vespi returns an expired or invalid grant expiry", async () => {
    const expiredPayloads = [
      { approved: true, expires_at: "2020-01-01T00:00:00.000Z", funding_tx: "tx_exp_1" },
      { approved: true, expires_at: "not-a-timestamp", funding_tx: "tx_exp_2" },
    ];

    for (const payload of expiredPayloads) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as unknown as typeof fetch;

      const gate = new GateVespi({ vespiApiUrl: baseUrl, fetchImpl });
      const result = await gate.approveBudget({ agent, amount: "25.00", asset: "USDC" });
      expect(result).toEqual({ approved: false });
    }
  });

  it("fails closed on invalid inputs without calling Vespi or auto-approving", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ approved: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const gate = new GateVespi({
      vespiApiUrl: baseUrl,
      autoApproveBelow: "100.00",
      fetchImpl,
    });

    const invalidRequests = [
      { agent, amount: "", asset: "USDC" as const },
      { agent, amount: "0", asset: "USDC" as const },
      { agent, amount: "-5.00", asset: "USDC" as const },
      { agent, amount: "NaN", asset: "USDC" as const },
      { agent, amount: "Infinity", asset: "USDC" as const },
      { agent, amount: "abc", asset: "USDC" as const },
      { agent: "", amount: "5.00", asset: "USDC" as const },
      { agent: "   ", amount: "5.00", asset: "USDC" as const },
      { agent, amount: "5.00", asset: "USDC" as const, expiresAt: "2020-01-01T00:00:00.000Z" },
      { agent, amount: "5.00", asset: "USDC" as const, expiresAt: "invalid-date" },
    ];

    for (const req of invalidRequests) {
      const result = await gate.approveBudget(req);
      expect(result).toEqual({ approved: false });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
