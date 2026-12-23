import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MockLlmProvider } from "../../src/models/mock-provider.ts";

const schema = z.object({ verdict: z.string() });
const evidence = [{ mimeType: "text/plain", data: new Uint8Array([1, 2, 3]) }];
const originalEnv = process.env.NODE_ENV;

afterEach(() => {
  process.env.NODE_ENV = originalEnv;
  vi.restoreAllMocks();
});

describe("MockLlmProvider", () => {
  it("returns queued readings and records every call with its evidence", async () => {
    const provider = new MockLlmProvider({ modelId: "mock-v1", responses: [{ output: { verdict: "ALLOW" } }] });
    const reading = await provider.read(schema, "check this", evidence);
    expect(reading).toMatchObject({ output: { verdict: "ALLOW" }, modelId: "mock-v1" });
    expect(reading).not.toBe("refusal");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.instructions).toBe("check this");
    expect(provider.calls[0]?.evidence[0]?.data).toEqual(new Uint8Array([1, 2, 3]));
    expect(provider.remaining).toBe(0);
    provider.assertCalled(1);
    expect(() => provider.assertCalled(2)).toThrow(/expected 2 calls, got 1/);
  });

  it("supports refusal, 429 errors and simulated latency", async () => {
    const provider = new MockLlmProvider({
      responses: [{ refusal: true }, { status: 429, message: "rate limited" }, { output: { verdict: "DENY" }, delayMs: 12 }],
    });
    await expect(provider.read(schema, "one", evidence)).resolves.toBe("refusal");
    await expect(provider.read(schema, "two", evidence)).rejects.toMatchObject({ status: 429, message: "rate limited" });
    const started = Date.now();
    await expect(provider.read(schema, "three", evidence)).resolves.toMatchObject({ output: { verdict: "DENY" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(8);
    provider.assertCalled(3);
  });

  it("fails clearly when the queue is exhausted and rejects schema-invalid outputs", async () => {
    const provider = new MockLlmProvider({ responses: [{ output: { wrong: true } }] });
    await expect(provider.read(schema, "bad", evidence)).rejects.toThrow();
    await expect(provider.read(schema, "empty", evidence)).rejects.toThrow(/exhausted response queue/);
  });

  it("cannot be constructed in production", () => {
    process.env.NODE_ENV = "production";
    expect(() => new MockLlmProvider()).toThrow(/disabled in production/);
  });
});
