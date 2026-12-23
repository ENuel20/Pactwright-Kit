/**
 * Verifies HMAC-SHA256 signatures and timestamp replay windows on incoming
 * verifier verdict webhooks (ALLOW / DENY notifications for M2 auto-settle or M0 refund).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  NextFunction,
  Request as ExpressRequest,
  RequestHandler,
  Response as ExpressResponse,
} from "express";

export const WEBHOOK_SIGNATURE_HEADER = "x-pactwright-signature";
export const WEBHOOK_TIMESTAMP_HEADER = "x-pactwright-timestamp";
export const DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS = 300;

export type WebhookVerificationFailureCode =
  | "missing_secret"
  | "invalid_config"
  | "missing_signature"
  | "missing_timestamp"
  | "invalid_timestamp"
  | "timestamp_out_of_window"
  | "invalid_signature_format"
  | "signature_mismatch"
  | "missing_raw_body";

export interface VerifyWebhookOptions {
  /** Shared HMAC-SHA256 secret configured between verifier and seller. */
  secret: string;
  /** Maximum allowed clock drift in seconds in either direction. Default: 300. */
  maxDriftSeconds?: number;
  /** Clock provider returning milliseconds since epoch. Default: Date.now. */
  now?: () => number;
  /** Signature header name (case-insensitive). Default: "x-pactwright-signature". */
  signatureHeader?: string;
  /** Timestamp header name (case-insensitive). Default: "x-pactwright-timestamp". */
  timestampHeader?: string;
}

export interface VerifyWebhookInput {
  rawBody: string | Buffer | Uint8Array;
  signature?: string | null;
  timestamp?: string | null;
}

export type VerifyWebhookResult =
  | { valid: true; timestamp: number; driftSeconds: number }
  | { valid: false; code: WebhookVerificationFailureCode; error: string };

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const EPOCH_SECONDS = /^\d+$/;

function assertValidOptions(options: VerifyWebhookOptions): {
  secret: string;
  maxDriftSeconds: number;
  now: () => number;
  signatureHeader: string;
  timestampHeader: string;
} {
  if (!options || typeof options.secret !== "string" || options.secret.length === 0) {
    throw new Error("webhook verification requires a non-empty secret");
  }
  const maxDriftSeconds = options.maxDriftSeconds ?? DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS;
  if (typeof maxDriftSeconds !== "number" || !Number.isFinite(maxDriftSeconds) || maxDriftSeconds < 0) {
    throw new Error("maxDriftSeconds must be a non-negative finite number");
  }
  return {
    secret: options.secret,
    maxDriftSeconds,
    now: options.now ?? Date.now,
    signatureHeader: (options.signatureHeader ?? WEBHOOK_SIGNATURE_HEADER).toLowerCase(),
    timestampHeader: (options.timestampHeader ?? WEBHOOK_TIMESTAMP_HEADER).toLowerCase(),
  };
}

/**
 * Computes the canonical HMAC-SHA256 hex digest over `${timestamp}.${rawBody}`
 * matching the verifier webhook dispatcher format.
 */
export function signVerdictWebhook(
  secret: string,
  timestamp: number | string,
  rawBody: string | Buffer | Uint8Array,
): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("webhook secret must not be empty");
  }
  const ts = String(timestamp);
  const bodyBuf = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
  return createHmac("sha256", secret).update(`${ts}.`, "utf8").update(bodyBuf).digest("hex");
}

/**
 * Verifies an incoming webhook payload's HMAC-SHA256 signature and timestamp drift window
 * using constant-time byte comparison (`crypto.timingSafeEqual`). Fails closed on any invalid input.
 */
export function verifyWebhookSignature(
  input: VerifyWebhookInput,
  options: VerifyWebhookOptions,
): VerifyWebhookResult {
  if (!options || typeof options.secret !== "string" || options.secret.length === 0) {
    return { valid: false, code: "missing_secret", error: "webhook secret is not configured" };
  }

  const maxDriftSeconds = options.maxDriftSeconds ?? DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS;
  if (typeof maxDriftSeconds !== "number" || !Number.isFinite(maxDriftSeconds) || maxDriftSeconds < 0) {
    return { valid: false, code: "invalid_config", error: "maxDriftSeconds must be a non-negative finite number" };
  }

  const rawTimestamp = typeof input.timestamp === "string" ? input.timestamp.trim() : "";
  if (!rawTimestamp) {
    return { valid: false, code: "missing_timestamp", error: "missing webhook timestamp header" };
  }
  if (!EPOCH_SECONDS.test(rawTimestamp)) {
    return { valid: false, code: "invalid_timestamp", error: "webhook timestamp must be a unix epoch integer in seconds" };
  }
  const timestamp = Number(rawTimestamp);
  if (!Number.isSafeInteger(timestamp)) {
    return { valid: false, code: "invalid_timestamp", error: "webhook timestamp is out of safe integer range" };
  }

  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1000);
  const driftSeconds = nowSeconds - timestamp;
  if (Math.abs(driftSeconds) > maxDriftSeconds) {
    return {
      valid: false,
      code: "timestamp_out_of_window",
      error: `webhook timestamp drift (${Math.abs(driftSeconds)}s) exceeds allowed window (${maxDriftSeconds}s)`,
    };
  }

  const rawSignature = typeof input.signature === "string" ? input.signature.trim() : "";
  if (!rawSignature) {
    return { valid: false, code: "missing_signature", error: "missing webhook signature header" };
  }

  const stripped = rawSignature.startsWith("sha256=") ? rawSignature.slice("sha256=".length) : rawSignature;
  if (!HEX_64.test(stripped)) {
    return { valid: false, code: "invalid_signature_format", error: "webhook signature must be a 64-character hex HMAC-SHA256 digest" };
  }

  const providedDigest = Buffer.from(stripped, "hex");
  const bodyBuf =
    typeof input.rawBody === "string" ? Buffer.from(input.rawBody, "utf8") : Buffer.from(input.rawBody);
  const expectedDigest = createHmac("sha256", options.secret)
    .update(`${rawTimestamp}.`, "utf8")
    .update(bodyBuf)
    .digest();

  if (providedDigest.length !== expectedDigest.length || !timingSafeEqual(providedDigest, expectedDigest)) {
    return { valid: false, code: "signature_mismatch", error: "webhook signature verification failed" };
  }

  return { valid: true, timestamp, driftSeconds };
}

/**
 * Verifies a Web Fetch `Request` carrying a verifier verdict webhook notification.
 */
export async function verifyWebhookRequest(
  request: Request,
  options: VerifyWebhookOptions,
): Promise<
  | { valid: true; rawBody: string; timestamp: number; driftSeconds: number }
  | { valid: false; code: WebhookVerificationFailureCode; error: string }
> {
  const cfg = assertValidOptions(options);
  const rawBody = await request.text();
  const result = verifyWebhookSignature(
    {
      rawBody,
      signature: request.headers.get(cfg.signatureHeader),
      timestamp: request.headers.get(cfg.timestampHeader),
    },
    cfg,
  );
  if (!result.valid) return result;
  return { ...result, rawBody };
}

export interface ExpressWebhookRequest extends ExpressRequest {
  rawBody?: string | Buffer | Uint8Array;
  webhookVerified?: { timestamp: number; driftSeconds: number };
}

function extractRawBody(req: ExpressWebhookRequest): Buffer | string | null {
  if (typeof req.rawBody === "string" || Buffer.isBuffer(req.rawBody)) {
    return req.rawBody;
  }
  if (req.rawBody instanceof Uint8Array) {
    return Buffer.from(req.rawBody);
  }
  if (typeof req.body === "string" || Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (req.body instanceof Uint8Array) {
    return Buffer.from(req.body);
  }
  return null;
}

/**
 * Express middleware that authenticates incoming verifier verdict webhook notifications.
 *
 * Requires raw request bytes via `express.raw({ type: "application/json" })` or an
 * `express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } })` hook.
 * Rejects unauthenticated, tampered, or replayed webhooks with HTTP 401.
 */
export function verifyWebhookMiddleware(options: VerifyWebhookOptions): RequestHandler {
  const cfg = assertValidOptions(options);

  return (req: ExpressRequest, res: ExpressResponse, next: NextFunction): void => {
    const webhookReq = req as ExpressWebhookRequest;
    const rawBody = extractRawBody(webhookReq);
    if (rawBody === null) {
      res.status(401).json({
        error: "raw request body is required for webhook signature verification",
        code: "missing_raw_body",
      });
      return;
    }

    const result = verifyWebhookSignature(
      {
        rawBody,
        signature: req.get(cfg.signatureHeader) ?? null,
        timestamp: req.get(cfg.timestampHeader) ?? null,
      },
      cfg,
    );

    if (!result.valid) {
      res.status(401).json({ error: result.error, code: result.code });
      return;
    }

    webhookReq.webhookVerified = {
      timestamp: result.timestamp,
      driftSeconds: result.driftSeconds,
    };
    next();
  };
}
