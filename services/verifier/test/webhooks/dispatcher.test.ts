import { describe, expect, it, vi } from "vitest";
import { signWebhookPayload, validateWebhookUrl, WebhookDispatcher } from "../../src/webhooks/dispatcher.ts";
import { createHmac } from "node:crypto";

const URL_ = "https://seller.example.test/webhook";

describe("webhook dispatcher", () => {
  it("signs the timestamp and body with HMAC-SHA256", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("ok", { status: 200 });
    });
    const d = new WebhookDispatcher({ secret: "s3cret", fetchImpl: fetchImpl as unknown as typeof fetch, now: () => 1_700_000_000_000 });
    const result = await d.dispatch(URL_, { verdict: "ALLOW" });
    expect(result).toEqual({ ok: true, status: 200, attempts: 1 });
    const call = calls[0]!;
    const headers = call.init.headers as Record<string, string>;
    expect(headers["X-Pactwright-Timestamp"]).toBe("1700000000");
    const body = call.init.body as string;
    expect(body).toBe('{"verdict":"ALLOW"}');
    const expected = createHmac("sha256", "s3cret").update(`1700000000.${body}`).digest("hex");
    expect(headers["X-Pactwright-Signature"]).toBe(expected);
    expect(headers["X-Pactwright-Signature"]).toBe(signWebhookPayload("s3cret", "1700000000", body));
  });

  it("retries 5xx and network errors but never 4xx", async () => {
    const responses = [new Response("", { status: 500 }), new Response("", { status: 503 }), new Response("ok", { status: 200 })];
    const f = vi.fn(async () => responses.shift()!);
    const d = new WebhookDispatcher({ secret: "k", fetchImpl: f as unknown as typeof fetch, retryDelayMs: 0 });
    expect(await d.dispatch(URL_, {})).toEqual({ ok: true, status: 200, attempts: 3 });
    const f400 = vi.fn(async () => new Response("", { status: 400 }));
    const d400 = new WebhookDispatcher({ secret: "k", fetchImpl: f400 as unknown as typeof fetch, retryDelayMs: 0 });
    expect(await d400.dispatch(URL_, {})).toMatchObject({ ok: false, status: 400, attempts: 1 });
    expect(f400).toHaveBeenCalledTimes(1);
    const fErr = vi.fn(async () => { throw new Error("network down"); });
    const dErr = new WebhookDispatcher({ secret: "k", fetchImpl: fErr as unknown as typeof fetch, retryDelayMs: 0, maxRetries: 2 });
    expect(await dErr.dispatch(URL_, {})).toMatchObject({ ok: false, attempts: 3, error: "network down" });
    expect(fErr).toHaveBeenCalledTimes(3);
  });

  it("aborts a hanging webhook after timeoutMs", async () => {
    const fetchImpl = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    const d = new WebhookDispatcher({ secret: "k", fetchImpl: fetchImpl as unknown as typeof fetch, timeoutMs: 5, maxRetries: 0 });
    const result = await d.dispatch(URL_, {});
    expect(result).toEqual({ ok: false, status: null, attempts: 1, error: "timeout after 5ms" });
  });

  it("blocks http, private and loopback webhook URLs (SSRF guard)", () => {
    expect(() => validateWebhookUrl("http://seller.example.test/hook", true)).toThrow(/https/);
    for (const bad of ["https://localhost/hook", "https://127.0.0.1/hook", "https://10.0.0.5/hook", "https://192.168.1.5/hook", "https://169.254.169.254/hook", "https://intranet/hook"]) {
      expect(() => validateWebhookUrl(bad, true), bad).toThrow(/private or loopback/);
    }
    expect(validateWebhookUrl(URL_, true).hostname).toBe("seller.example.test");
    const d = new WebhookDispatcher({ secret: "k", allowPrivateUrls: false });
    return expect(d.dispatch("https://localhost/hook", {})).rejects.toThrow(/private or loopback/);
  });
});
