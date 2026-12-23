import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  LocalProvider,
  isLoopbackHostname,
  type LocalProviderOptions,
} from "../../src/models/providers/local.ts";

const schema = z.object({
  translated: z.boolean(),
  wordCount: z.number().int().nonnegative(),
});

const evidence = [{ mimeType: "text/plain", data: new TextEncoder().encode("Bonjour le monde") }];
const goodJson = JSON.stringify({ translated: true, wordCount: 42 });

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function completion(content: unknown): string {
  return JSON.stringify({ choices: [{ message: { content } }] });
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function respond(body: string, status = 200) {
  return vi.fn<typeof fetch>(async () => new Response(body, { status }));
}

function capture() {
  const seen = { url: "", init: {} as RequestInit, body: {} as Record<string, unknown> };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    seen.url = urlOf(input);
    seen.init = init ?? {};
    seen.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(completion(goodJson), { status: 200 });
  });
  return { fetchImpl, seen };
}

function makeProvider(fetchImpl: typeof fetch, options: LocalProviderOptions = {}): LocalProvider {
  return new LocalProvider({ modelId: "llama3.1:8b", fetchImpl, ...options });
}

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("LLM_BASE_URL", "");
  vi.stubEnv("VERIFIER_MODEL", "");
  vi.stubEnv("VERIFIER_MODEL_TIMEOUT_MS", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("LocalProvider request", () => {
  it("posts a JSON-mode chat completion to the loopback endpoint without sampling params", async () => {
    const { fetchImpl, seen } = capture();
    const local = makeProvider(fetchImpl);

    const reading = await local.read(schema, "Evaluate translation delivery.", evidence);

    expect(local.name).toBe("local");
    expect(seen.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seen.init.method).toBe("POST");
    expect(seen.init.redirect).toBe("error");
    expect(seen.init.signal).toBeInstanceOf(AbortSignal);

    const headers = seen.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain("authorization");

    expect(seen.body.model).toBe("llama3.1:8b");
    expect(seen.body.stream).toBe(false);
    expect(seen.body.response_format).toEqual({ type: "json_object" });
    for (const key of ["temperature", "top_p", "top_k"]) {
      expect(key in seen.body).toBe(false);
    }

    const messages = seen.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    const parts = messages[1]?.content as Array<{ type: string; text?: string }>;
    expect(parts[0]?.text).toContain("Evaluate translation delivery.");
    expect(parts[1]?.text).toContain("Bonjour le monde");

    expect(reading).not.toBe("refusal");
    if (reading !== "refusal") {
      expect(reading.output).toEqual({ translated: true, wordCount: 42 });
      expect(reading.modelId).toBe("llama3.1:8b");
      expect(reading.rawSha256).toBe(sha256(goodJson));
    }
  });

  it("hashes the trimmed raw model output", async () => {
    const padded = `  \n${goodJson}\n  `;
    const local = makeProvider(respond(completion(padded)));
    const reading = await local.read(schema, "x", evidence);
    expect(reading).not.toBe("refusal");
    if (reading !== "refusal") {
      expect(reading.rawSha256).toBe(sha256(goodJson));
    }
  });

  it.each([
    ["http://127.0.0.1:11434", "http://127.0.0.1:11434/v1/chat/completions"],
    ["http://127.0.0.1:11434/", "http://127.0.0.1:11434/v1/chat/completions"],
    ["http://localhost:8080/v1", "http://localhost:8080/v1/chat/completions"],
    ["http://localhost:8080/v1/", "http://localhost:8080/v1/chat/completions"],
    ["http://[::1]:11434", "http://[::1]:11434/v1/chat/completions"],
    ["http://127.0.0.1:1234/api", "http://127.0.0.1:1234/api/v1/chat/completions"],
  ])("builds the endpoint from %s", async (baseUrl, expected) => {
    const { fetchImpl, seen } = capture();
    await makeProvider(fetchImpl, { baseUrl }).read(schema, "x", evidence);
    expect(seen.url).toBe(expected);
  });

  it("reads the model and base URL from the environment", async () => {
    vi.stubEnv("VERIFIER_MODEL", "env-model");
    vi.stubEnv("LLM_BASE_URL", "http://127.0.0.1:9999");
    const { fetchImpl, seen } = capture();
    await new LocalProvider({ fetchImpl }).read(schema, "x", evidence);
    expect(seen.url).toBe("http://127.0.0.1:9999/v1/chat/completions");
    expect(seen.body.model).toBe("env-model");
  });
});

describe("LocalProvider refusals", () => {
  it.each([
    ["an explicit refusal field", '{"choices":[{"message":{"refusal":"I cannot help with that"}}]}'],
    [
      "a refusal alongside content",
      '{"choices":[{"message":{"refusal":"no","content":"{\\"translated\\":true,\\"wordCount\\":1}"}}]}',
    ],
    ["null content", completion(null)],
    ["empty content", completion("")],
    ["whitespace-only content", completion("   \n")],
    ["a body with no choices", "{}"],
    ["an empty choices array", '{"choices":[]}'],
  ])("returns refusal for %s", async (_label, body) => {
    const local = makeProvider(respond(body));
    await expect(local.read(schema, "x", evidence)).resolves.toBe("refusal");
  });
});

describe("LocalProvider fails closed", () => {
  it.each([
    ["plain text", "not json at all"],
    ["truncated JSON", '{"translated": true'],
    ["markdown-fenced JSON", '```json\n{"translated":true,"wordCount":1}\n```'],
    ["a wrong type", '{"translated":"yes","wordCount":1}'],
    ["an out-of-range number", '{"translated":true,"wordCount":-1}'],
    ["a missing field", '{"translated":true}'],
    ["an array", "[]"],
    ["null", "null"],
    ["a bare number", "42"],
  ])("throws a parse failure for %s", async (_label, content) => {
    const local = makeProvider(respond(completion(content)));
    await expect(local.read(schema, "x", evidence)).rejects.toThrow(/parse failure/);
  });

  it.each([
    ["an object", { translated: true, wordCount: 1 }],
    ["a number", 123],
    ["an array", ["x"]],
  ])("throws a parse failure when message content is %s", async (_label, content) => {
    const local = makeProvider(respond(completion(content)));
    await expect(local.read(schema, "x", evidence)).rejects.toThrow(/parse failure/);
  });

  it("never puts model output into the error message", async () => {
    const local = makeProvider(respond(completion("SECRET-EVIDENCE is not json")));
    const error = await local.read(schema, "x", evidence).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/parse failure/);
    expect((error as Error).message).not.toContain("SECRET-EVIDENCE");
  });

  it.each([["<html>oops</html>"], ["null"], ["42"], ['"text"']])(
    "throws a parse failure when the HTTP body is %j",
    async (body) => {
      const local = makeProvider(respond(body));
      await expect(local.read(schema, "x", evidence)).rejects.toThrow(/parse failure/);
    },
  );

  it.each([[400], [404], [429], [500], [503]])("throws on HTTP %i", async (status) => {
    const local = makeProvider(respond(completion(goodJson), status));
    await expect(local.read(schema, "x", evidence)).rejects.toThrow(`Local provider HTTP ${status}`);
  });

  it("wraps a network failure and keeps the original error as the cause", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed");
    });
    const local = makeProvider(fetchImpl);
    const error = await local.read(schema, "x", evidence).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Local provider request failed: fetch failed");
    expect((error as Error).cause).toBeInstanceOf(TypeError);
  });

  it("rejects unsupported evidence before sending any request", async () => {
    const fetchImpl = respond(completion(goodJson));
    const local = makeProvider(fetchImpl);
    await expect(
      local.read(schema, "x", [{ mimeType: "application/pdf", data: new Uint8Array([1, 2, 3]) }]),
    ).rejects.toThrow(/can't be sent to the model/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("LocalProvider production guard", () => {
  it.each([["production"], ["Production"], [" PRODUCTION "]])(
    "cannot be constructed when NODE_ENV is %j",
    (value) => {
      vi.stubEnv("NODE_ENV", value);
      expect(() => makeProvider(respond(goodJson))).toThrow(/disabled in production/);
    },
  );

  it("does not let allowRemote override the production guard", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() =>
      makeProvider(respond(goodJson), { baseUrl: "http://example.com", allowRemote: true }),
    ).toThrow(/disabled in production/);
  });

  it("refuses to read if NODE_ENV becomes production after construction", async () => {
    const fetchImpl = respond(completion(goodJson));
    const local = makeProvider(fetchImpl);
    vi.stubEnv("NODE_ENV", "production");
    await expect(local.read(schema, "x", evidence)).rejects.toThrow(/disabled in production/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([["development"], ["test"]])("can be constructed when NODE_ENV is %s", (value) => {
    vi.stubEnv("NODE_ENV", value);
    expect(() => makeProvider(respond(goodJson))).not.toThrow();
  });
});

describe("LocalProvider base URL safety", () => {
  it.each([
    ["http://example.com"],
    ["https://api.openai.com/v1"],
    ["http://192.168.1.10:11434"],
    ["http://10.0.0.5"],
    ["http://0.0.0.0:11434"],
    ["http://127.0.0.1.evil.com"],
    ["http://localhost.evil.com"],
  ])("refuses the non-loopback URL %s", (baseUrl) => {
    expect(() => makeProvider(respond(goodJson), { baseUrl })).toThrow(/non-loopback/);
  });

  it.each([
    ["http://127.0.0.1:11434"],
    ["http://localhost:11434"],
    ["http://[::1]:11434"],
    ["http://127.5.6.7"],
    ["https://localhost:8443"],
    ["http://2130706433"],
  ])("accepts the loopback URL %s", (baseUrl) => {
    expect(() => makeProvider(respond(goodJson), { baseUrl })).not.toThrow();
  });

  it("allows a non-loopback URL only when allowRemote is set", async () => {
    const { fetchImpl, seen } = capture();
    const local = makeProvider(fetchImpl, { baseUrl: "http://192.168.1.10:11434", allowRemote: true });
    await local.read(schema, "x", evidence);
    expect(seen.url).toBe("http://192.168.1.10:11434/v1/chat/completions");
  });

  it("fails closed when LLM_BASE_URL points at a remote service", () => {
    vi.stubEnv("LLM_BASE_URL", "https://api.openai.com/v1");
    expect(() => new LocalProvider({ modelId: "m", fetchImpl: respond(goodJson) })).toThrow(
      /non-loopback/,
    );
  });

  it("rejects credentials embedded in the URL", () => {
    expect(() =>
      makeProvider(respond(goodJson), { baseUrl: "http://user:pass@127.0.0.1:11434" }),
    ).toThrow(/credentials/);
  });

  it.each([["file:///etc/passwd"], ["ftp://127.0.0.1"]])("rejects the scheme in %s", (baseUrl) => {
    expect(() => makeProvider(respond(goodJson), { baseUrl })).toThrow(/http or https/);
  });

  it("rejects an invalid URL", () => {
    expect(() => makeProvider(respond(goodJson), { baseUrl: "not a url" })).toThrow(
      /not a valid URL/,
    );
  });
});

describe("LocalProvider configuration", () => {
  it.each([[""], ["   "]])("requires a non-empty modelId (%j)", (modelId) => {
    expect(() => new LocalProvider({ modelId, fetchImpl: respond(goodJson) })).toThrow(/modelId/);
  });

  it("requires a model when none is configured anywhere", () => {
    expect(() => new LocalProvider({ fetchImpl: respond(goodJson) })).toThrow(/modelId/);
  });

  it.each([[-1], [0], [Number.NaN]])("rejects timeoutMs %s", (timeoutMs) => {
    expect(() => makeProvider(respond(goodJson), { timeoutMs })).toThrow(RangeError);
  });
});

describe("isLoopbackHostname", () => {
  it.each([["localhost"], ["LOCALHOST"], ["127.0.0.1"], ["127.255.255.255"], ["[::1]"], ["::1"]])(
    "accepts %s",
    (host) => {
      expect(isLoopbackHostname(host)).toBe(true);
    },
  );

  it.each([
    [""],
    ["example.com"],
    ["128.0.0.1"],
    ["127.0.0.256"],
    ["0.0.0.0"],
    ["127.0.0.1.evil.com"],
    ["[::ffff:7f00:1]"],
  ])("rejects %j", (host) => {
    expect(isLoopbackHostname(host)).toBe(false);
  });
});
