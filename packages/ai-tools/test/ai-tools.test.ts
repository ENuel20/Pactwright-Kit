/**
 * K-29: the same Pactwright tools in three agent frameworks, each driven through its own tool-calling
 * path, against a seller on an in-memory network (@pactwright-kit/testing) with the real verifier.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { RunContext } from "@openai/agents";
import { clearTerminalPacts, pactHono, type PactRouteOptions } from "@pactwright-kit/seller";
import { createTestNetwork, type TestNetwork } from "@pactwright-kit/testing";
import { pactwrightTools as vercelTools } from "../src/vercel-ai.ts";
import { pactwrightTools as langchainTools } from "../src/langchain.ts";
import { pactwrightTools as openaiTools } from "../src/openai-agents.ts";
import { portableTools } from "../src/core.ts";

const condition = { kind: "json.schema", schema: { type: "object", required: ["answer"] } };
const route: PactRouteOptions<unknown> = {
  mode: "exact-refund",
  price: "0.25",
  asset: "USDC",
  condition: () => condition,
  refundWindowLedgers: 100,
};

let net: TestNetwork;
let seller: ReturnType<TestNetwork["seller"]>;

beforeEach(async () => {
  clearTerminalPacts();
  net = createTestNetwork();
  seller = net.seller();
  const app = new Hono();
  app.use("/answer", pactHono(route, seller.config, seller.facilitator));
  app.post("/answer", (c) => c.json({ answer: 42 }));
  await net.mount("https://shop.test", app);
});
afterEach(() => net.close());

const buyArgs = (key: string) => ({
  resourceUrl: "https://shop.test/answer",
  condition,
  idempotencyKey: key,
  price: "0.25",
  seller: seller.address,
});
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

describe("Vercel AI SDK", () => {
  it("a model's tool call buys, and the next call reads the pact by id", async () => {
    const { agent, address } = net.agent({ balance: "1" });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: "tool-call",
              toolCallId: "c1",
              toolName: "pactwright_buy",
              input: JSON.stringify(buyArgs("ai-1")),
            },
          ],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage,
          warnings: [],
        },
        {
          content: [{ type: "text", text: "Bought." }],
          finishReason: { unified: "stop", raw: undefined },
          usage,
          warnings: [],
        },
      ],
    });
    const tools = vercelTools(agent);
    const result = await generateText({
      model,
      tools,
      prompt: "Buy the answer.",
      stopWhen: stepCountIs(3),
    } as unknown as Parameters<typeof generateText>[0]);

    const output = result.steps[0]!.toolResults[0]!.output as { pactId: string; body: string };
    expect(JSON.parse(output.body)).toEqual({ answer: 42 });
    expect(net.balance(address)).toBe("0.75");
    expect(result.text).toBe("Bought.");

    // Exact-refund pacts have no contract state; the shared context remembers what was bought.
    const read = await tools.pactwright_get_pact!.execute({ pactId: output.pactId });
    expect(read).toMatchObject({ found: false, mode: "exact-refund" });
  });
});

describe("LangChain.js", () => {
  it("each tool is a StructuredTool whose invoke buys and answers JSON text", async () => {
    const { agent, address } = net.agent({ balance: "1" });
    const tools = langchainTools(agent);
    expect(tools.map((t) => t.name)).toEqual([
      "pactwright_find_sellers",
      "pactwright_preview_offer",
      "pactwright_buy",
      "pactwright_get_pact",
      "pactwright_dispute",
      "pactwright_get_certificate",
    ]);
    const buy = tools.find((t) => t.name === "pactwright_buy")!;
    const out = JSON.parse((await buy.invoke(buyArgs("lc-1"))) as string) as { pactId: string };
    expect(out.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(net.balance(address)).toBe("0.75");
  });

  it("a tool failure is text the model can read, not a crash", async () => {
    const { agent } = net.agent();
    const dispute = langchainTools(agent).find((t) => t.name === "pactwright_dispute")!;
    const out = JSON.parse(
      (await dispute.invoke({
        pactId: "ab".repeat(32),
        evidence: [{ uri: "u", sha256: "ab".repeat(32), mimeType: "text/plain" }],
      })) as string,
    );
    expect(out.error).toContain("nothing was filed");
  });
});

describe("OpenAI Agents SDK", () => {
  it("a function tool invoked with the model's JSON arguments buys", async () => {
    const { agent, address } = net.agent({ balance: "1" });
    const buy = openaiTools(agent).find((t) => t.name === "pactwright_buy")!;
    expect(buy.strict).toBe(false);
    const out = JSON.parse(
      (await buy.invoke(new RunContext(), JSON.stringify(buyArgs("oa-1")))) as string,
    ) as { pactId: string };
    expect(out.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(net.balance(address)).toBe("0.75");
  });
});

describe("approveSpend", () => {
  it("refuses a purchase before anything is paid, in every framework", async () => {
    const { agent, address } = net.agent({ balance: "1" });
    const seen: string[] = [];
    const approveSpend = (r: { resourceUrl: string }) => {
      seen.push(r.resourceUrl);
      return false;
    };
    const ai = await vercelTools(agent, { approveSpend }).pactwright_buy!.execute(buyArgs("x1"));
    const lc = JSON.parse(
      (await langchainTools(agent, { approveSpend })
        .find((t) => t.name === "pactwright_buy")!
        .invoke(buyArgs("x2"))) as string,
    );
    const oa = JSON.parse(
      (await openaiTools(agent, { approveSpend })
        .find((t) => t.name === "pactwright_buy")!
        .invoke(new RunContext(), JSON.stringify(buyArgs("x3")))) as string,
    );
    for (const answer of [ai, lc, oa]) expect(answer).toMatchObject({ refused: true });
    expect(seen).toHaveLength(3);
    expect(net.balance(address)).toBe("1");
    expect(net.settlements).toHaveLength(0);
  });

  it("only the buy tool spends money, and `only` narrows the set", () => {
    const { agent } = net.agent();
    const all = portableTools(agent);
    expect(all.filter((t) => t.annotations.destructiveHint).map((t) => t.name)).toEqual([
      "pactwright_buy",
    ]);
    expect(portableTools(agent, { only: ["pactwright_get_pact"] }).map((t) => t.name)).toEqual([
      "pactwright_get_pact",
    ]);
  });
});
