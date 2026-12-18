/** HMAC-signed outgoing seller webhook dispatcher with bounded retries and an SSRF guard. */
import { createHmac } from "node:crypto";

export interface WebhookDispatcherOptions {
  secret: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  allowPrivateUrls?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  status: number | null;
  attempts: number;
  error?: string;
}

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0$|\[?::1\]?$|172\.(1[6-9]|2\d|3[01])\.)/i;

/** Validates a webhook URL: https only, and private/loopback hosts are refused in production. */
export function validateWebhookUrl(raw: string, production = process.env.NODE_ENV === "production"): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("webhook URL is invalid");
  }
  if (url.protocol !== "https:") throw new Error("webhook URL must use https");
  const host = url.hostname;
  if (production && (PRIVATE_HOST.test(host) || !host.includes("."))) throw new Error("webhook URL points to a private or loopback host");
  return url;
}

/** Signature is HMAC-SHA256(secret, `${timestamp}.${body}`) as lowercase hex. */
export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export class WebhookDispatcher {
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly allowPrivateUrls: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: WebhookDispatcherOptions) {
    if (!options.secret) throw new Error("webhook secret is required");
    this.secret = options.secret;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 100;
    this.allowPrivateUrls = options.allowPrivateUrls ?? false;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async dispatch(url: string, payload: unknown): Promise<WebhookDeliveryResult> {
    validateWebhookUrl(url, !this.allowPrivateUrls);
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const signature = signWebhookPayload(this.secret, timestamp, body);
    let attempts = 0;
    let lastError: string | undefined;
    let lastStatus: number | null = null;
    for (let retry = 0; retry <= this.maxRetries; retry++) {
      attempts++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json", "X-Pactwright-Timestamp": timestamp, "X-Pactwright-Signature": signature },
          body,
          signal: controller.signal,
        });
        lastStatus = res.status;
        if (res.ok) return { ok: true, status: res.status, attempts };
        if (res.status >= 400 && res.status < 500) return { ok: false, status: res.status, attempts, error: `HTTP ${res.status}` };
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? (err.name === "AbortError" ? `timeout after ${this.timeoutMs}ms` : err.message) : String(err);
      } finally {
        clearTimeout(timer);
      }
      if (retry < this.maxRetries) await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
    }
    return { ok: false, status: lastStatus, attempts, ...(lastError ? { error: lastError } : {}) };
  }
}
