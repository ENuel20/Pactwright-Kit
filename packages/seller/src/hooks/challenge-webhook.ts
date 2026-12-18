/** Non-delivery challenge webhook handler with bearer or HMAC shared-secret auth. */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { DeliveryReceiptStore } from "../receipt-store.ts";

export interface ChallengeWebhookOptions {
  store: DeliveryReceiptStore;
  /** Shared secret. When set, requests must authenticate with bearer or HMAC. */
  secret?: string;
  /** Which auth schemes are accepted. Default "both". */
  auth?: "bearer" | "hmac" | "both";
}

const PACT_ID = /^[0-9a-f]{64}$/i;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function authorized(request: Request, rawBody: string, options: ChallengeWebhookOptions): boolean {
  if (!options.secret) return true;
  const mode = options.auth ?? "both";
  const bearer = request.headers.get("authorization") ?? "";
  if ((mode === "bearer" || mode === "both") && bearer.startsWith("Bearer ") && safeEqual(bearer.slice(7), options.secret)) return true;
  if (mode === "hmac" || mode === "both") {
    const provided = request.headers.get("x-pactwright-signature") ?? "";
    const expected = createHmac("sha256", options.secret).update(rawBody).digest("hex");
    if (provided.length > 0 && safeEqual(provided.replace(/^sha256=/, ""), expected)) return true;
  }
  return false;
}

export function createChallengeWebhookHandler(options: ChallengeWebhookOptions): (request: Request) => Promise<Response> {
  if (!options || !options.store) throw new Error("challenge webhook needs a receipt store");
  if (options.secret !== undefined && options.secret.length === 0) throw new Error("challenge webhook secret must not be empty");

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });
    const rawBody = await request.text();
    if (!authorized(request, rawBody, options)) return Response.json({ error: "unauthorized" }, { status: 401 });
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }
    const payload = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const pactId = typeof payload.pactId === "string" ? payload.pactId : "";
    if (!PACT_ID.test(pactId)) return Response.json({ error: "pactId must be 64 hexadecimal characters" }, { status: 400 });

    let record;
    try {
      record = await options.store.get(pactId);
    } catch {
      return Response.json({ error: "receipt store could not be read" }, { status: 503 });
    }
    if (!record) return Response.json({ error: "no stored delivery receipt for that pact" }, { status: 404 });
    return Response.json({ pactId: pactId.toLowerCase(), delivered: true, receipt: record.receipt }, { status: 200 });
  };
}
