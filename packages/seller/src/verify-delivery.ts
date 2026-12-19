/**
 * Seller-side self-audit helper to verify outgoing `X-Pactwright-Delivery` headers
 * against a published `deliveryKey` and the raw response bytes (ADR-012).
 */
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-base";
import { Keypair, deliveryMessage } from "@pactwright-kit/core";
import { DELIVERY_HEADER } from "./delivery.ts";

export type DeliveryReceiptFailureReason =
  | "missing_header"
  | "bad_format"
  | "signature_mismatch";

export interface VerifyOutgoingDeliveryReceiptInput {
  /** Raw `X-Pactwright-Delivery` header value. */
  header?: string | null;
  /** Optional `Headers` instance or plain header map searched case-insensitively for `X-Pactwright-Delivery`. */
  headers?: Headers | Record<string, string | string[] | undefined>;
  /** 32-byte hex pact ID. */
  pactId: string;
  /** Exact outgoing response body bytes (or UTF-8 string). */
  body: Uint8Array | string;
  /** Seller's published ed25519 delivery public key (32-byte hex, raw 32-byte Uint8Array, or Stellar G... address). */
  deliveryKey: string | Uint8Array;
}

export type VerifyOutgoingDeliveryReceiptResult =
  | {
      valid: true;
      pactId: string;
      bodySha256: string;
      signature: string;
    }
  | {
      valid: false;
      reason: DeliveryReceiptFailureReason;
      detail: string;
    };

const STRICT_DELIVERY_HEADER_RE = /^sha256=([0-9a-fA-F]{64});\s*sig=([A-Za-z0-9+/]+={0,2})$/;
const HEX64_RE = /^(?:0x)?([0-9a-fA-F]{64})$/;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_PUBLIC_KEY_BYTES = 32;

function extractDeliveryHeader(input: VerifyOutgoingDeliveryReceiptInput): string | null {
  if (typeof input.header === "string") {
    const trimmed = input.header.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!input.headers) return null;

  if (typeof Headers !== "undefined" && input.headers instanceof Headers) {
    const val = input.headers.get(DELIVERY_HEADER);
    const trimmed = val?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }

  const target = DELIVERY_HEADER.toLowerCase();
  for (const [key, value] of Object.entries(input.headers)) {
    if (key.toLowerCase() !== target) continue;
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

function resolveDeliveryKeypair(deliveryKey: string | Uint8Array): Keypair | null {
  try {
    if (deliveryKey instanceof Uint8Array) {
      if (deliveryKey.byteLength !== ED25519_PUBLIC_KEY_BYTES) return null;
      return Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(deliveryKey)));
    }
    const trimmed = deliveryKey.trim();
    if (!trimmed) return null;
    if (StrKey.isValidEd25519PublicKey(trimmed)) {
      return Keypair.fromPublicKey(trimmed);
    }
    const hexMatch = HEX64_RE.exec(trimmed);
    if (hexMatch && hexMatch[1]) {
      return Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(hexMatch[1], "hex")));
    }
    return null;
  } catch {
    return null;
  }
}

function decodeStrictBase64Signature(sigBase64: string): Buffer | null {
  if (sigBase64.length % 4 !== 0) return null;
  const decoded = Buffer.from(sigBase64, "base64");
  if (decoded.byteLength !== ED25519_SIGNATURE_BYTES) return null;
  if (decoded.toString("base64") !== sigBase64) return null;
  return decoded;
}

/**
 * Verifies an outgoing `X-Pactwright-Delivery` header against the seller's published
 * `deliveryKey`, `pactId`, and raw response body bytes. Fails closed with a structured reason.
 */
export function verifyOutgoingDeliveryReceipt(
  input: VerifyOutgoingDeliveryReceiptInput,
): VerifyOutgoingDeliveryReceiptResult {
  const rawHeader = extractDeliveryHeader(input);
  if (!rawHeader) {
    return {
      valid: false,
      reason: "missing_header",
      detail: `${DELIVERY_HEADER} header is missing`,
    };
  }

  const headerMatch = STRICT_DELIVERY_HEADER_RE.exec(rawHeader);
  if (!headerMatch || !headerMatch[1] || !headerMatch[2]) {
    return {
      valid: false,
      reason: "bad_format",
      detail: `${DELIVERY_HEADER} header must match "sha256=<64-hex>; sig=<base64>"`,
    };
  }

  const bodySha256 = headerMatch[1].toLowerCase();
  const signature = headerMatch[2];
  const sigBytes = decodeStrictBase64Signature(signature);
  if (!sigBytes) {
    return {
      valid: false,
      reason: "bad_format",
      detail: `${DELIVERY_HEADER} signature is not a valid 64-byte base64 ed25519 signature`,
    };
  }

  const pactMatch = HEX64_RE.exec(input.pactId.trim());
  if (!pactMatch || !pactMatch[1]) {
    return {
      valid: false,
      reason: "bad_format",
      detail: "pactId must be a 32-byte hex string",
    };
  }
  const normalizedPactId = pactMatch[1].toLowerCase();

  const keypair = resolveDeliveryKeypair(input.deliveryKey);
  if (!keypair) {
    return {
      valid: false,
      reason: "bad_format",
      detail: "deliveryKey must be a 32-byte ed25519 public key (hex, bytes, or Stellar G... address)",
    };
  }

  const bodyBytes =
    typeof input.body === "string" ? Buffer.from(input.body, "utf8") : Buffer.from(input.body);
  const actualBodySha256 = createHash("sha256").update(bodyBytes).digest("hex");
  if (actualBodySha256 !== bodySha256) {
    return {
      valid: false,
      reason: "signature_mismatch",
      detail: `response body sha256 (${actualBodySha256}) does not match header sha256 (${bodySha256})`,
    };
  }

  const digest = deliveryMessage(normalizedPactId, bodySha256);
  let verified: boolean;
  try {
    verified = keypair.verify(Buffer.from(digest), sigBytes);
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      valid: false,
      reason: "signature_mismatch",
      detail: "ed25519 delivery receipt signature does not match deliveryKey and pactId",
    };
  }

  return {
    valid: true,
    pactId: normalizedPactId,
    bodySha256,
    signature,
  };
}

/** Alias for {@link verifyOutgoingDeliveryReceipt}. */
export const verifyDeliveryReceipt = verifyOutgoingDeliveryReceipt;
