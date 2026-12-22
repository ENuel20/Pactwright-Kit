import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ProviderNeutralLLMAdapter } from "../src/models/llm.ts";

const schema = z.object({ detectedLanguage: z.string(), pageCount: z.number(), isTranslationOfSource: z.boolean(), untranslatedSegments: z.number(), notes: z.string() });
const okBody = JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ detectedLanguage: "es", pageCount: 1, isTranslationOfSource: true, untranslatedSegments: 0, notes: "" }) } }],
});
const evidence = [{ mimeType: "text/plain", data: Buffer.from("Hola") }];
const success = () => new Response(okBody, { status: 200 });

describe("verifier model retries", () => {
  it("retries a 429 once and then succeeds", async () => {
    const statuses = [429, 200];
    const fetchImpl = vi.fn(async () => {
      const status = statuses.shift()!;
      return status === 200 ? success() : new Response("busy", { status, headers: { "retry-after": "0" } });
    }) as unknown as typeof fetch;
    const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl, timeoutMs: 5000 });
    const reading = await adapter.read(schema, "i", evidence);
    expect(reading).not.toBe("refusal");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("stops after one retry when two 503 responses arrive", async () => {
    const fetchImpl = vi.fn(async () => new Response("busy", { status: 503, headers: { "retry-after": "0" } })) as unknown as typeof fetch;
    const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl, timeoutMs: 5000 });
    await expect(adapter.read(schema, "i", evidence)).rejects.toThrow(/HTTP 503/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 400", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch;
    const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl, timeoutMs: 5000 });
    await expect(adapter.read(schema, "i", evidence)).rejects.toThrow(/HTTP 400/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not start a retry that cannot finish inside the timeout", async () => {
    const fetchImpl = vi.fn(async () => new Response("busy", { status: 503, headers: { "retry-after": "10" } })) as unknown as typeof fetch;
    const adapter = new ProviderNeutralLLMAdapter({ apiKey: "k", modelId: "m", fetchImpl, timeoutMs: 50 });
    const start = Date.now();
    await expect(adapter.read(schema, "i", evidence)).rejects.toThrow(/HTTP 503/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
