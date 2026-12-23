import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { createServer, getPrompt, prompts, tools } from "../src/index.ts";

const VALID_PACT_ID = "ab".repeat(32);

async function createConnectedClient() {
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "prompts-test-client", version: "1.0.0" },
    { capabilities: {} },
  );
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

function getPromptText(res: { messages: Array<{ content: unknown }> }): string {
  const first = res.messages[0]?.content as { type: string; text: string } | undefined;
  expect(first?.type).toBe("text");
  return first?.text ?? "";
}

describe("Pactwright MCP prompts", () => {
  it("lists all three prompts with typed arguments over the MCP wire", async () => {
    const { client } = await createConnectedClient();
    const res = await client.listPrompts();

    expect(res.prompts).toHaveLength(3);
    const names = res.prompts.map((p) => p.name);
    expect(names).toEqual(["safe-purchase", "verify-receipt", "triage-dispute"]);

    const safePurchase = res.prompts.find((p) => p.name === "safe-purchase");
    expect(safePurchase?.arguments?.map((a) => [a.name, a.required])).toEqual([
      ["query", true],
      ["maxPrice", false],
      ["mode", false],
    ]);

    const verifyReceipt = res.prompts.find((p) => p.name === "verify-receipt");
    expect(verifyReceipt?.arguments?.map((a) => [a.name, a.required])).toEqual([
      ["pactId", true],
      ["deliveryReceipt", false],
    ]);

    const triageDispute = res.prompts.find((p) => p.name === "triage-dispute");
    expect(triageDispute?.arguments?.map((a) => [a.name, a.required])).toEqual([
      ["pactId", true],
      ["reason", true],
      ["evidenceUri", false],
    ]);
  });

  it("renders safe-purchase prompt naming existing MCP tools", async () => {
    const { client } = await createConnectedClient();
    const res = await client.getPrompt({
      name: "safe-purchase",
      arguments: {
        query: "document translation",
        maxPrice: "2.50",
        mode: "escrow",
      },
    });

    const text = getPromptText(res);
    expect(text).toContain("document translation");
    expect(text).toContain("2.50 USDC");
    expect(text).toContain("escrow");
    expect(text).toContain("pactwright_find_sellers");
    expect(text).toContain("pactwright_preview_offer");
    expect(text).toContain("pactwright_buy");
    expect(text).toContain("pactwright_get_pact");
    expect(text).toContain("pactwright_get_certificate");

    // Also works with only required arguments
    const minimal = await client.getPrompt({
      name: "safe-purchase",
      arguments: { query: "ocr" },
    });
    expect(getPromptText(minimal)).toContain("ocr");
  });

  it("renders verify-receipt prompt with and without optional deliveryReceipt", async () => {
    const { client } = await createConnectedClient();
    const withReceipt = await client.getPrompt({
      name: "verify-receipt",
      arguments: {
        pactId: VALID_PACT_ID,
        deliveryReceipt: "sha256=abc; sig=xyz",
      },
    });
    const text1 = getPromptText(withReceipt);
    expect(text1).toContain(VALID_PACT_ID);
    expect(text1).toContain("sha256=abc; sig=xyz");
    expect(text1).toContain("pactwright_get_pact");
    expect(text1).toContain("pactwright_get_certificate");
    expect(text1).toContain("pactwright_dispute");

    const withoutReceipt = await client.getPrompt({
      name: "verify-receipt",
      arguments: { pactId: VALID_PACT_ID },
    });
    expect(getPromptText(withoutReceipt)).toContain("No delivery receipt header was provided");
  });

  it("renders triage-dispute prompt with and without optional evidenceUri", async () => {
    const { client } = await createConnectedClient();
    const withEvidence = await client.getPrompt({
      name: "triage-dispute",
      arguments: {
        pactId: VALID_PACT_ID,
        reason: "Output was truncated mid-sentence",
        evidenceUri: "https://evidence.test/items/1",
      },
    });
    const text1 = getPromptText(withEvidence);
    expect(text1).toContain(VALID_PACT_ID);
    expect(text1).toContain("Output was truncated mid-sentence");
    expect(text1).toContain("https://evidence.test/items/1");
    expect(text1).toContain("pactwright_get_pact");
    expect(text1).toContain("pactwright_dispute");
    expect(text1).toContain("pactwright_get_certificate");

    const withoutEvidence = await client.getPrompt({
      name: "triage-dispute",
      arguments: {
        pactId: VALID_PACT_ID,
        reason: "Missing required fields",
      },
    });
    expect(getPromptText(withoutEvidence)).toContain("No evidence URI provided yet");
  });

  it("only references tool names that actually exist in the MCP tool registry", () => {
    const registeredToolNames = new Set(tools.map((t) => t.name));
    const sampleArgs: Record<string, Record<string, string>> = {
      "safe-purchase": { query: "translate" },
      "verify-receipt": { pactId: VALID_PACT_ID },
      "triage-dispute": { pactId: VALID_PACT_ID, reason: "bad output" },
    };

    for (const prompt of prompts) {
      const result = getPrompt(prompt.name, sampleArgs[prompt.name]);
      const text = getPromptText(result);
      const referenced = text.match(/pactwright_[a-z_]+/g) ?? [];
      expect(referenced.length).toBeGreaterThan(0);
      for (const toolName of referenced) {
        expect(registeredToolNames.has(toolName)).toBe(true);
      }
    }
  });

  it("fails closed with clean validation errors on missing/invalid arguments or unknown prompt", async () => {
    const { client } = await createConnectedClient();

    // Missing required query for safe-purchase
    await expect(client.getPrompt({ name: "safe-purchase", arguments: {} })).rejects.toThrow(
      /query/,
    );

    // Invalid maxPrice decimal
    await expect(
      client.getPrompt({
        name: "safe-purchase",
        arguments: { query: "translate", maxPrice: "-1.00" },
      }),
    ).rejects.toThrow(/maxPrice/);

    // Invalid mode
    await expect(
      client.getPrompt({
        name: "safe-purchase",
        arguments: { query: "translate", mode: "upto" },
      }),
    ).rejects.toThrow(/mode/);

    // Missing required pactId for verify-receipt
    await expect(client.getPrompt({ name: "verify-receipt", arguments: {} })).rejects.toThrow(
      /pactId/,
    );

    // Malformed pactId (not 64 hex)
    await expect(
      client.getPrompt({ name: "verify-receipt", arguments: { pactId: "not-hex" } }),
    ).rejects.toThrow(/pactId/);

    // Missing required reason for triage-dispute
    await expect(
      client.getPrompt({
        name: "triage-dispute",
        arguments: { pactId: VALID_PACT_ID },
      }),
    ).rejects.toThrow(/reason/);

    // Unknown prompt name
    await expect(client.getPrompt({ name: "does-not-exist", arguments: {} })).rejects.toThrow(
      /Prompt not found/,
    );

    // Direct helper throws McpError
    expect(() => getPrompt("safe-purchase", {})).toThrow(McpError);
    expect(() => getPrompt("unknown-prompt")).toThrow(McpError);
  });
});
