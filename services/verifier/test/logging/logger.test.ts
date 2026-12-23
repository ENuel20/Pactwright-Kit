import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger, scrub, writeLog } from "../../src/logging/logger.ts";

let lines: string[];

beforeEach(() => {
  lines = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function all(): string {
  return lines.join("");
}

function last(): Record<string, unknown> {
  const raw = lines[lines.length - 1] ?? "";
  expect(raw.endsWith("\n")).toBe(true);
  expect(raw.slice(0, -1)).not.toContain("\n");
  return JSON.parse(raw) as Record<string, unknown>;
}

describe("logger output", () => {
  it("emits one NDJSON line with ts, level, msg, requestId, pactId and extras", () => {
    logger.info("hello", { requestId: "req-1", pactId: "pact-1", extra: 42 });
    expect(lines).toHaveLength(1);
    const out = last();
    expect(out["level"]).toBe("info");
    expect(out["msg"]).toBe("hello");
    expect(out["requestId"]).toBe("req-1");
    expect(out["pactId"]).toBe("pact-1");
    expect(out["extra"]).toBe(42);
    expect(new Date(out["ts"] as string).toISOString()).toBe(out["ts"]);
  });

  it("orders the core fields first", () => {
    logger.info("order", { zzz: 1, requestId: "r", pactId: "p" });
    expect(Object.keys(last()).slice(0, 5)).toEqual(["ts", "level", "msg", "requestId", "pactId"]);
  });

  it("uses null when requestId and pactId are missing", () => {
    logger.warn("no ctx");
    const out = last();
    expect(out["requestId"]).toBeNull();
    expect(out["pactId"]).toBeNull();
  });

  it("keeps requestId and pactId as null when they are explicitly undefined", () => {
    logger.info("undef", { requestId: undefined, pactId: undefined });
    const out = last();
    expect("requestId" in out).toBe(true);
    expect("pactId" in out).toBe(true);
    expect(out["requestId"]).toBeNull();
    expect(out["pactId"]).toBeNull();
  });

  it("supports all four levels", () => {
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");
    const levels = lines.map((line) => (JSON.parse(line) as { level: string }).level);
    expect(levels).toEqual(["debug", "info", "warn", "error"]);
  });

  it("keeps a multi-line message on a single line", () => {
    logger.info("a\nb");
    expect(lines).toHaveLength(1);
    expect(last()["msg"]).toBe("a\nb");
  });

  it("does not let context override ts, level or msg", () => {
    logger.info("real", { ts: "fake", level: "debug", msg: "fake" });
    const out = last();
    expect(out["msg"]).toBe("real");
    expect(out["level"]).toBe("info");
    expect(out["ts"]).not.toBe("fake");
  });
});

describe("secret scrubbing", () => {
  it("scrubs nested headers.authorization", () => {
    logger.info("req", { headers: { authorization: "Bearer abc123", accept: "json" } });
    expect(last()["headers"]).toEqual({ authorization: "[REDACTED]", accept: "json" });
    expect(all()).not.toContain("abc123");
  });

  it("scrubs nested error.config.apiKey", () => {
    logger.error("upstream failed", { error: { config: { apiKey: "sk-live-999", url: "/x" } } });
    expect(last()["error"]).toEqual({ config: { apiKey: "[REDACTED]", url: "/x" } });
    expect(all()).not.toContain("sk-live-999");
  });

  it("scrubs secret and password", () => {
    logger.info("x", { secret: "s3cret-value", password: "hunter2" });
    const out = last();
    expect(out["secret"]).toBe("[REDACTED]");
    expect(out["password"]).toBe("[REDACTED]");
    expect(all()).not.toContain("s3cret-value");
    expect(all()).not.toContain("hunter2");
  });

  it("matches keys case-insensitively and across separators", () => {
    logger.info("x", { Authorization: "a1", SECRET: "s1", Password: "p1", API_KEY: "k1", "api-key": "k2" });
    const out = last();
    for (const key of ["Authorization", "SECRET", "Password", "API_KEY", "api-key"]) {
      expect(out[key]).toBe("[REDACTED]");
    }
    for (const leaked of ['"a1"', '"s1"', '"p1"', '"k1"', '"k2"']) {
      expect(all()).not.toContain(leaked);
    }
  });
  it("redacts the whole value when a sensitive key holds an object", () => {
    logger.info("x", { secret: { inner: "deep-secret" } });
    expect(last()["secret"]).toBe("[REDACTED]");
    expect(all()).not.toContain("deep-secret");
  });

  it("scrubs secrets inside arrays", () => {
    logger.info("x", { items: [{ password: "hunter2" }, { ok: true }] });
    expect(last()["items"]).toEqual([{ password: "[REDACTED]" }, { ok: true }]);
    expect(all()).not.toContain("hunter2");
  });

  it("serializes Error objects with message and stack and scrubs their secrets", () => {
    const err = Object.assign(new Error("boom"), {
      config: { headers: { authorization: "Bearer zzz" }, apiKey: "sk-err-1" },
    });
    logger.error("failed", { error: err });
    const out = last()["error"] as Record<string, unknown>;
    expect(out["name"]).toBe("Error");
    expect(out["message"]).toBe("boom");
    expect(typeof out["stack"]).toBe("string");
    expect(all()).not.toContain("Bearer zzz");
    expect(all()).not.toContain("sk-err-1");
  });

  it("does not mutate the caller's object", () => {
    const ctx = { headers: { authorization: "Bearer keep" } };
    logger.info("x", ctx);
    expect(ctx.headers.authorization).toBe("Bearer keep");
  });
});

describe("fail-closed behaviour", () => {
  it("handles circular objects without throwing", () => {
    const a: Record<string, unknown> = { name: "a", password: "pw-circ" };
    a["self"] = a;
    expect(() => logger.info("circ", { a })).not.toThrow();
    const out = last()["a"] as Record<string, unknown>;
    expect(out["self"]).toBe("[Circular]");
    expect(out["password"]).toBe("[REDACTED]");
    expect(all()).not.toContain("pw-circ");
  });

  it("does not mark repeated non-circular references as circular", () => {
    const shared = { v: 1 };
    logger.info("x", { a: shared, b: shared });
    expect(last()["a"]).toEqual({ v: 1 });
    expect(last()["b"]).toEqual({ v: 1 });
  });

  it("falls back to level error for an invalid level", () => {
    expect(() => writeLog("nope" as never, "bad level", { requestId: "r" })).not.toThrow();
    const out = last();
    expect(out["level"]).toBe("error");
    expect(out["msg"]).toBe("bad level");
    expect(out["requestId"]).toBe("r");
  });

  it("serializes BigInt values instead of throwing", () => {
    expect(() => logger.info("big", { n: 10n, password: 5n })).not.toThrow();
    const out = last();
    expect(out["n"]).toBe("10");
    expect(out["password"]).toBe("[REDACTED]");
  });

  it("survives a throwing getter and still scrubs sibling keys", () => {
    const ctx: Record<string, unknown> = { password: "pw-getter", ok: 1 };
    Object.defineProperty(ctx, "bad", {
      enumerable: true,
      get() {
        throw new Error("nope");
      },
    });
    expect(() => logger.info("getter", ctx)).not.toThrow();
    const out = last();
    expect(out["bad"]).toBe("[Unserializable]");
    expect(out["password"]).toBe("[REDACTED]");
    expect(out["ok"]).toBe(1);
    expect(all()).not.toContain("pw-getter");
  });

  it("survives a Proxy that throws on ownKeys", () => {
    const evil = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    expect(() => logger.info("proxy", { evil })).not.toThrow();
    expect(last()["evil"]).toBe("[Unserializable]");
  });

  it("accepts null, undefined, string and array context", () => {
    expect(() => logger.info("a", null as never)).not.toThrow();
    expect(() => logger.info("b", undefined)).not.toThrow();
    expect(() => logger.info("c", "text" as never)).not.toThrow();
    expect(() => logger.info("d", [{ password: "pw-arr" }] as never)).not.toThrow();
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const out = JSON.parse(line) as Record<string, unknown>;
      expect(out["requestId"]).toBeNull();
      expect(out["pactId"]).toBeNull();
    }
    expect(all()).not.toContain("pw-arr");
  });

  it("coerces a non-string msg without throwing or leaking", () => {
    expect(() => writeLog("info", { password: "pw-msg" } as never)).not.toThrow();
    expect(() => writeLog("info", undefined as never)).not.toThrow();
    expect(() => writeLog("info", Symbol("s") as never)).not.toThrow();
    expect(lines).toHaveLength(3);
    expect(all()).not.toContain("pw-msg");
  });

  it("truncates extremely deep objects without leaking", () => {
    let deep: Record<string, unknown> = { password: "pw-deep" };
    for (let i = 0; i < 100; i++) deep = { child: deep };
    expect(() => logger.info("deep", { deep })).not.toThrow();
    expect(all()).not.toContain("pw-deep");
  });

  it("does not throw when stdout.write throws", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    expect(() => logger.info("x", { requestId: "r" })).not.toThrow();
  });

  it("scrub() never leaks a secret for nested hostile input", () => {
    const hostile = { nested: { apiKey: "key-1", list: [{ secret: "sec-1" }] } };
    const text = JSON.stringify(scrub(hostile));
    expect(text).not.toContain("key-1");
    expect(text).not.toContain("sec-1");
  });
});

describe("sensitive key names", () => {
  it.each(["x-api-key", "VERIFIER_SECRET_KEY", "ANTHROPIC_API_KEY", "accessToken", "token", "webhook_secret", "privateKey", "Set-Cookie"])(
    "redacts %s",
    (key) => {
      expect(scrub({ [key]: "sensitive-value" })).toEqual({ [key]: "[REDACTED]" });
    },
  );

  it.each(["tokenContract", "tokens", "secretary", "pactId", "requestId"])("keeps %s", (key) => {
    expect(scrub({ [key]: "public" })).toEqual({ [key]: "public" });
  });
});
