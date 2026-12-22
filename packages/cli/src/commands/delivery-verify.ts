/**
 * `pactwright delivery-verify`: check an `X-Pactwright-Delivery` ed25519 signature against raw file bytes.
 * Computes `deliveryMessage(pactId, sha256(bodyBytes))` from `@pactwright-kit/core`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { deliveryMessage } from "@pactwright-kit/core";

export interface DeliveryVerifyCommandOptions {
  readFileImpl?: (path: string) => Uint8Array;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface DeliveryVerifyResult {
  valid: boolean;
  pactId: string;
  bodySha256: string;
  bytes: number;
  reason?: string;
}

export const DELIVERY_VERIFY_USAGE = `Usage: pactwright delivery-verify --pact-id <hex> --delivery-key <key> --signature <sig> --body <file> [--json]

Checks an X-Pactwright-Delivery ed25519 signature against the exact bytes of a saved response body.

Options:
  --pact-id <64-hex>         Pact identifier (64 lowercase/uppercase hex characters)
  --delivery-key <hex | G…>  Seller's ed25519 delivery public key (64-hex or Stellar G… address)
  --signature <sig | header> Base64/hex ed25519 signature, or full X-Pactwright-Delivery header
  --body <file>              Path to the saved response body (read as raw bytes)
  --json                     Print a single JSON object to stdout
  --help, -h                 Show this text

Exit codes: 0 valid, 1 signature/hash invalid or file unreadable, 2 bad usage.`;

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const HEX_128 = /^[0-9a-fA-F]{128}$/;

interface ParsedArgs {
  pactId: string;
  deliveryKey: string;
  signature: string;
  bodyPath: string;
  json: boolean;
}

type ParseResult =
  | { ok: true; help: false; value: ParsedArgs }
  | { ok: false; help: true; json: boolean }
  | { ok: false; help: false; json: boolean; reason: string };

function parseArgs(args: string[]): ParseResult {
  const json = args.includes("--json");
  let pactId: string | undefined;
  let deliveryKey: string | undefined;
  let signature: string | undefined;
  let bodyPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") return { ok: false, help: true, json };
    if (arg === "--json") continue;
    if (arg === "--pact-id" || arg === "--delivery-key" || arg === "--signature" || arg === "--body") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, help: false, json, reason: `${arg} requires a value` };
      }
      if (arg === "--pact-id") pactId = value;
      else if (arg === "--delivery-key") deliveryKey = value;
      else if (arg === "--signature") signature = value;
      else bodyPath = value;
    } else {
      return { ok: false, help: false, json, reason: `unknown argument ${arg}` };
    }
  }

  const missing: string[] = [];
  if (!pactId) missing.push("--pact-id");
  if (!deliveryKey) missing.push("--delivery-key");
  if (!signature) missing.push("--signature");
  if (!bodyPath) missing.push("--body");
  if (missing.length > 0) {
    return { ok: false, help: false, json, reason: `missing required option(s): ${missing.join(", ")}` };
  }

  if (!HEX_64.test(pactId!)) {
    return { ok: false, help: false, json, reason: `invalid --pact-id: expected 64 hex characters` };
  }

  return {
    ok: true,
    help: false,
    value: {
      pactId: pactId!.toLowerCase(),
      deliveryKey: deliveryKey!.trim(),
      signature: signature!.trim(),
      bodyPath: bodyPath!,
      json,
    },
  };
}

function parseDeliveryKey(key: string): Keypair | null {
  try {
    if (StrKey.isValidEd25519PublicKey(key)) {
      return Keypair.fromPublicKey(key);
    }
    if (HEX_64.test(key)) {
      return new Keypair({ type: "ed25519", publicKey: Buffer.from(key, "hex") });
    }
    return null;
  } catch {
    return null;
  }
}

function parseSignatureInput(input: string): { sigBytes: Buffer; headerSha256?: string } | { error: string } {
  let rawSig = input;
  let headerSha256: string | undefined;

  if (input.includes("sig=") || input.includes("sha256=")) {
    const shaMatch = /sha256=([0-9a-fA-F]{64})/.exec(input);
    const sigMatch = /sig=([A-Za-z0-9+/=]+)/.exec(input);
    if (!sigMatch) {
      return { error: "malformed X-Pactwright-Delivery header: missing sig=<base64>" };
    }
    if (shaMatch) {
      headerSha256 = shaMatch[1]!.toLowerCase();
    }
    rawSig = sigMatch[1]!;
  }

  if (HEX_128.test(rawSig)) {
    return { sigBytes: Buffer.from(rawSig, "hex"), ...(headerSha256 ? { headerSha256 } : {}) };
  }

  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawSig) || rawSig.length % 4 !== 0) {
    return { error: "invalid --signature: expected 64-byte base64 or 128-hex ed25519 signature" };
  }

  const sigBytes = Buffer.from(rawSig, "base64");
  if (sigBytes.length !== 64) {
    return { error: `invalid --signature: expected 64 bytes, got ${sigBytes.length}` };
  }

  return { sigBytes, ...(headerSha256 ? { headerSha256 } : {}) };
}

/** Verify raw response body bytes against a delivery receipt signature. Pure; exported for tests. */
export function verifyDeliveryBytes(input: {
  pactId: string;
  deliveryKey: string;
  signature: string;
  body: Uint8Array;
}): DeliveryVerifyResult {
  const pactId = input.pactId.toLowerCase();
  const bodyBuf = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body);
  const bodySha256 = createHash("sha256").update(bodyBuf).digest("hex");

  if (!HEX_64.test(pactId)) {
    return { valid: false, pactId, bodySha256, bytes: bodyBuf.length, reason: "invalid pactId: expected 64 hex characters" };
  }

  const keypair = parseDeliveryKey(input.deliveryKey.trim());
  if (!keypair) {
    return { valid: false, pactId, bodySha256, bytes: bodyBuf.length, reason: "invalid delivery key: expected 64-hex or Stellar G… public key" };
  }

  const parsedSig = parseSignatureInput(input.signature.trim());
  if ("error" in parsedSig) {
    return { valid: false, pactId, bodySha256, bytes: bodyBuf.length, reason: parsedSig.error };
  }

  if (parsedSig.headerSha256 && parsedSig.headerSha256 !== bodySha256) {
    return {
      valid: false,
      pactId,
      bodySha256,
      bytes: bodyBuf.length,
      reason: `header sha256 ${parsedSig.headerSha256} does not match body sha256 ${bodySha256}`,
    };
  }

  const digest = deliveryMessage(pactId, bodySha256);
  let ok: boolean;
  try {
    ok = keypair.verify(Buffer.from(digest), parsedSig.sigBytes);
  } catch {
    ok = false;
  }

  if (!ok) {
    return {
      valid: false,
      pactId,
      bodySha256,
      bytes: bodyBuf.length,
      reason: "ed25519 delivery signature verification failed",
    };
  }

  return { valid: true, pactId, bodySha256, bytes: bodyBuf.length };
}

export async function deliveryVerify(args: string[], options: DeliveryVerifyCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;

  const parsed = parseArgs(args);
  if (parsed.help) {
    log(DELIVERY_VERIFY_USAGE);
    return;
  }

  const wantsJson = args.includes("--json");
  const fail = (msg: string, exitCode: number): void => {
    if (wantsJson) {
      log(JSON.stringify({ valid: false, error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  if (!parsed.ok) {
    if (wantsJson) {
      log(JSON.stringify({ valid: false, error: parsed.reason }));
    } else {
      errorLog(parsed.reason);
      errorLog(DELIVERY_VERIFY_USAGE);
    }
    process.exitCode = 2;
    return;
  }

  const { pactId, deliveryKey, signature, bodyPath, json } = parsed.value;

  const keypair = parseDeliveryKey(deliveryKey);
  if (!keypair) {
    fail("invalid --delivery-key: expected 64-hex or Stellar G… ed25519 public key", 2);
    return;
  }

  const parsedSig = parseSignatureInput(signature);
  if ("error" in parsedSig) {
    fail(parsedSig.error, 2);
    return;
  }

  const readBytes = options.readFileImpl ?? ((p: string) => readFileSync(p));
  let bodyBytes: Uint8Array;
  try {
    bodyBytes = readBytes(bodyPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    fail(`Could not read body file ${bodyPath}: ${msg}`, 1);
    return;
  }

  const result = verifyDeliveryBytes({
    pactId,
    deliveryKey,
    signature,
    body: bodyBytes,
  });

  if (json) {
    log(JSON.stringify(result));
    if (!result.valid) process.exitCode = 1;
    return;
  }

  if (result.valid) {
    log("✓ Delivery signature verified");
    log(`  Pact ID:     ${result.pactId}`);
    log(`  Body SHA256: ${result.bodySha256}`);
    log(`  Bytes:       ${result.bytes}`);
  } else {
    errorLog(`✗ Delivery verification failed: ${result.reason}`);
    errorLog(`  Pact ID:     ${result.pactId}`);
    errorLog(`  Body SHA256: ${result.bodySha256}`);
    errorLog(`  Bytes:       ${result.bytes}`);
    process.exitCode = 1;
  }
}
