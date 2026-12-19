import { createHash } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  AnthropicProvider,
  assertPinnedAnthropicModel,
  buildAnthropicUserContent,
} from "../../src/models/providers/anthropic.ts";

const ReadingSchema = z.object({
  translated: z.boolean(),
  wordCount: z.number().int().nonnegative(),
});

describe("AnthropicProvider", () => {
  it("sends pinned model, explicit effort, structured output schema, and zero sampling params", async () => {
    const rawJson = JSON.stringify({ translated: true, wordCount: 42 });
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "msg_01",
          model: "claude-sonnet-4-20250514",
          stop_reason: "end_turn",
          content: [{ type: "text", text: rawJson }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const provider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      effort: "high",
      apiKey: "sk-ant-test-key",
      fetchImpl,
    });

    const reading = await provider.read(ReadingSchema, "Evaluate translation delivery.", [
      { mimeType: "text/plain", data: new TextEncoder().encode("Bonjour le monde") },
    ]);

    expect(provider.name).toBe("anthropic");
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe("sk-ant-test-key");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(capturedBody.model).toBe("claude-sonnet-4-20250514");
    expect(capturedBody.max_tokens).toBe(4096);

    // Zero sampling params constraint
    expect("temperature" in capturedBody).toBe(false);
    expect("top_p" in capturedBody).toBe(false);
    expect("top_k" in capturedBody).toBe(false);

    // Explicit effort and structured output schema
    const outputConfig = capturedBody.output_config as Record<string, unknown>;
    expect(outputConfig.effort).toBe("high");
    expect((outputConfig.format as Record<string, unknown>).type).toBe("json_schema");

    // Output + raw SHA-256 verification
    expect(reading).not.toBe("refusal");
    if (reading !== "refusal") {
      expect(reading.output).toEqual({ translated: true, wordCount: 42 });
      expect(reading.modelId).toBe("claude-sonnet-4-20250514");
      expect(reading.rawSha256).toBe(createHash("sha256").update(rawJson).digest("hex"));
    }
  });

  it("supports image evidence blocks as base64 sources", async () => {
    const rawJson = JSON.stringify({ translated: true, wordCount: 5 });
    let capturedBody: Record<string, unknown> = {};

    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: rawJson }],
        }),
        { status: 200 },
      );
    });

    const provider = new AnthropicProvider({
      modelId: "claude-opus-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl,
    });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const reading = await provider.read(ReadingSchema, "Inspect image.", [
      { mimeType: "image/png", data: pngBytes },
    ]);

    expect(reading).not.toBe("refusal");
    const messages = capturedBody.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const imageBlock = messages[0]?.content.find((b) => b.type === "image");
    expect(imageBlock).toEqual({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/png",
        data: Buffer.from(pngBytes).toString("base64"),
      },
    });
  });

  it("maps stop_reason === 'refusal' to structured 'refusal' (no verdict)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: "msg_refusal",
            model: "claude-sonnet-4-20250514",
            stop_reason: "refusal",
            content: [{ type: "text", text: "I cannot assist with this content." }],
          }),
          { status: 200 },
        ),
    );

    const provider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl,
    });

    const result = await provider.read(ReadingSchema, "Check document.", [
      { mimeType: "text/plain", data: new TextEncoder().encode("content") },
    ]);
    expect(result).toBe("refusal");
  });

  it("returns 'refusal' when response contains no text content", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [],
          }),
          { status: 200 },
        ),
    );

    const provider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl,
    });

    const result = await provider.read(ReadingSchema, "Check document.", [
      { mimeType: "text/plain", data: new TextEncoder().encode("content") },
    ]);
    expect(result).toBe("refusal");
  });

  it("retries 429 / 529 responses honoring Retry-After", async () => {
    let calls = 0;
    const rawJson = JSON.stringify({ translated: false, wordCount: 0 });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "0.001" },
        });
      }
      return new Response(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: rawJson }],
        }),
        { status: 200 },
      );
    });

    const provider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      maxAttempts: 3,
      fetchImpl,
    });

    const result = await provider.read(ReadingSchema, "Check.", [
      { mimeType: "text/plain", data: new TextEncoder().encode("hi") },
    ]);
    expect(calls).toBe(2);
    expect(result).not.toBe("refusal");
  });

  it("fails closed on unpinned or missing model IDs", () => {
    expect(() => assertPinnedAnthropicModel("")).toThrow(/non-empty pinned/);
    expect(() => assertPinnedAnthropicModel("   ")).toThrow(/non-empty pinned/);
    expect(() => assertPinnedAnthropicModel("claude-3-5-sonnet-latest")).toThrow(/must be pinned/);
    expect(() => assertPinnedAnthropicModel("latest")).toThrow(/must be pinned/);
    expect(
      () => new AnthropicProvider({ modelId: "claude-sonnet-latest", apiKey: "sk-ant" }),
    ).toThrow(/must be pinned/);
  });

  it("fails closed on invalid effort, maxTokens, timeoutMs, maxAttempts, or missing API key", async () => {
    expect(
      () =>
        new AnthropicProvider({
          modelId: "claude-sonnet-4-20250514",
          // @ts-expect-error testing invalid effort runtime rejection
          effort: "extreme",
        }),
    ).toThrow(/Unsupported Anthropic effort/);

    expect(
      () => new AnthropicProvider({ modelId: "claude-sonnet-4-20250514", maxTokens: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new AnthropicProvider({ modelId: "claude-sonnet-4-20250514", timeoutMs: -1 }),
    ).toThrow(RangeError);
    expect(
      () => new AnthropicProvider({ modelId: "claude-sonnet-4-20250514", maxAttempts: 0 }),
    ).toThrow(RangeError);

    const noKeyProvider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "",
      fetchImpl: vi.fn<typeof fetch>(),
    });
    await expect(
      noKeyProvider.read(ReadingSchema, "Check.", [
        { mimeType: "text/plain", data: new TextEncoder().encode("x") },
      ]),
    ).rejects.toThrow(/API key is not configured/);
  });

  it("fails closed on unsupported evidence MIME types", async () => {
    expect(() =>
      buildAnthropicUserContent(ReadingSchema, "Check.", [
        { mimeType: "application/pdf", data: new Uint8Array([1, 2, 3]) },
      ]),
    ).toThrow(/can't be sent to the model/);
  });

  it("fails closed on non-2xx HTTP status, malformed JSON, and schema mismatch", async () => {
    const httpErrProvider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl: vi.fn<typeof fetch>(async () => new Response("Unauthorized", { status: 401 })),
    });
    await expect(
      httpErrProvider.read(ReadingSchema, "Check.", [
        { mimeType: "text/plain", data: new TextEncoder().encode("x") },
      ]),
    ).rejects.toThrow(/Anthropic provider HTTP 401/);

    const badJsonProvider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              stop_reason: "end_turn",
              content: [{ type: "text", text: "{broken" }],
            }),
            { status: 200 },
          ),
      ),
    });
    await expect(
      badJsonProvider.read(ReadingSchema, "Check.", [
        { mimeType: "text/plain", data: new TextEncoder().encode("x") },
      ]),
    ).rejects.toThrow();

    const schemaMismatchProvider = new AnthropicProvider({
      modelId: "claude-sonnet-4-20250514",
      apiKey: "sk-ant-test",
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              stop_reason: "end_turn",
              content: [
                { type: "text", text: JSON.stringify({ translated: "yes", wordCount: -5 }) },
              ],
            }),
            { status: 200 },
          ),
      ),
    });
    await expect(
      schemaMismatchProvider.read(ReadingSchema, "Check.", [
        { mimeType: "text/plain", data: new TextEncoder().encode("x") },
      ]),
    ).rejects.toThrow();
  });
});
