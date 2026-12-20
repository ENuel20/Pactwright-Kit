import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SmartAccountAgent } from "@pactwright-kit/agent";
import { Keypair } from "@pactwright-kit/core";
import { createServer, type BudgetReader } from "../src/index.ts";
import { checkBudgetTool } from "../src/tools/check-budget.ts";

const ADDRESS = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO";

function reader(overrides: Partial<BudgetReader> = {}): BudgetReader {
  return { address: () => ADDRESS, usdcBalance: async () => "12.5", ...overrides };
}

async function connect(budget?: BudgetReader) {
  const server = createServer({ budget });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function text(res: unknown): string {
  return (res as { content: Array<{ text: string }> }).content[0]!.text;
}

async function check(budget?: BudgetReader, args: Record<string, unknown> = {}) {
  const client = await connect(budget);
  return client.callTool({ name: "pactwright_check_budget", arguments: args });
}

describe("pactwright_check_budget", () => {
  it("states all four behaviour hints, on the source object and on the wire", async () => {
    const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
    expect(checkBudgetTool.annotations).toEqual(hints);
    const listed = (await (await connect(reader())).listTools()).tools.find((t) => t.name === "pactwright_check_budget");
    expect(listed?.annotations).toEqual(hints);
    expect(listed?.inputSchema).toMatchObject({ type: "object", properties: {} });
  });

  it("reports the balance and the headroom it gives, as decimal strings", async () => {
    const res = await check(reader());
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({
      address: ADDRESS,
      asset: "USDC",
      trustline: true,
      usdcBalance: "12.5",
      guardrailRemaining: null,
      headroom: "12.5",
      limitedBy: "balance",
    });
  });

  it("limits headroom to the guardrail's remainder when that is lower than the balance", async () => {
    const res = await check(reader({ remainingBudget: () => "3.0000000" }));
    expect(JSON.parse(text(res))).toMatchObject({ usdcBalance: "12.5", guardrailRemaining: "3", headroom: "3", limitedBy: "guardrail" });
  });

  it("limits headroom to the balance when the guardrail allows more than the account holds", async () => {
    const res = await check(reader({ remainingBudget: async () => "100" }));
    expect(JSON.parse(text(res))).toMatchObject({ guardrailRemaining: "100", headroom: "12.5", limitedBy: "balance" });
  });

  it("is exact to the stroop where the guardrail and the balance differ by one", async () => {
    const lower = await check(reader({ usdcBalance: async () => "5.0000001", remainingBudget: () => "5.0000000" }));
    expect(JSON.parse(text(lower))).toMatchObject({ headroom: "5", limitedBy: "guardrail" });
    const equal = await check(reader({ usdcBalance: async () => "5", remainingBudget: () => "5.0000000" }));
    expect(JSON.parse(text(equal))).toMatchObject({ headroom: "5", limitedBy: "balance" });
  });

  it("reports a spent guardrail as zero headroom, and an empty balance as a balance of 0", async () => {
    const spent = await check(reader({ remainingBudget: () => "0" }));
    expect(JSON.parse(text(spent))).toMatchObject({ headroom: "0", limitedBy: "guardrail", trustline: true });
    const empty = await check(reader({ usdcBalance: async () => "0" }));
    expect(JSON.parse(text(empty))).toMatchObject({ trustline: true, usdcBalance: "0", headroom: "0" });
  });

  it("works with a SmartAccountAgent as the guardrail", async () => {
    const agent = new SmartAccountAgent(Keypair.random().publicKey(), "4.25");
    const res = await check(reader({ remainingBudget: () => agent.getRemainingBudget() }));
    expect(JSON.parse(text(res))).toMatchObject({ guardrailRemaining: "4.25", headroom: "4.25" });
  });

  it("says plainly when there is no USDC trustline: no balance, no headroom, never a zero balance", async () => {
    const res = await check(reader({ usdcBalance: async () => null, remainingBudget: () => "9" }));
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(text(res));
    expect(out).toMatchObject({ address: ADDRESS, trustline: false, usdcBalance: null, headroom: "0", limitedBy: "trustline", guardrailRemaining: "9" });
    expect(out.reason).toContain("no USDC trustline");
  });

  it("fails closed when the balance cannot be read", async () => {
    const res = await check(
      reader({
        usdcBalance: vi.fn(async () => {
          throw new Error("rpc unavailable: 503");
        }),
      }),
    );
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res))).toEqual({ error: "rpc unavailable: 503" });
  });

  it("fails closed when the guardrail cannot be read", async () => {
    const res = await check(
      reader({
        remainingBudget: async () => {
          throw new Error("policy store down");
        },
      }),
    );
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error).toBe("policy store down");
  });

  it("fails closed when the address cannot be read", async () => {
    const res = await check(
      reader({
        address: () => {
          throw new Error("no wallet");
        },
      }),
    );
    expect(res.isError).toBe(true);
  });

  it.each(["", "abc", "-1", "1e3", " 5", "5.", ".5", "1.12345678", "NaN"])("refuses a malformed balance %j instead of relaying it", async (bad) => {
    const res = await check(reader({ usdcBalance: async () => bad }));
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error).toContain("invalid amount");
  });

  it.each(["", "-1", "1e3", "abc"])("refuses a malformed guardrail remainder %j instead of relaying it", async (bad) => {
    const res = await check(reader({ remainingBudget: () => bad }));
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error).toContain("invalid amount");
  });

  it("refuses to answer when the server has no budget reader, rather than guessing", async () => {
    const res = await check(undefined);
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res)).error).toBe("Pactwright budget reader is not configured");
  });

  it("refuses an argument it does not take", async () => {
    const usdcBalance = vi.fn(async () => "1");
    const res = await check(reader({ usdcBalance }), { address: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" });
    expect(res.isError).toBe(true);
    expect(usdcBalance).not.toHaveBeenCalled();
  });

  it("has no side effects: the same read twice gives the same answer and reads only", async () => {
    const usdcBalance = vi.fn(async () => "2");
    const client = await connect(reader({ usdcBalance }));
    const first = text(await client.callTool({ name: "pactwright_check_budget", arguments: {} }));
    const second = text(await client.callTool({ name: "pactwright_check_budget", arguments: {} }));
    expect(second).toBe(first);
    expect(usdcBalance).toHaveBeenCalledTimes(2);
  });
});
