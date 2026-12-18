/**
 * Startup KMS signer health probe and ed25519 key-format validator.
 * Verifies that a configured KMS signer (Vault Transit, AWS, GCP, HTTP, or local)
 * returns a valid 32-byte ed25519 public key and produces a cryptographically valid
 * signature over a self-test challenge within a bounded timeout.
 */
import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-base";
import type { KmsSigner } from "./kms.ts";

export const DEFAULT_KMS_HEALTH_TIMEOUT_MS = 5_000;
const CHALLENGE_PREFIX = Buffer.from("pactwright-kms-health-v1:", "utf8");
const WRONG_KEY_TYPE_RE =
  /type\s+['"]?(?!ed25519\b)[a-z0-9_-]+|not\s+ed25519|rsa|ecdsa|secp256k1|p-?256|p-?384|p-?521|unsupported\s+key\s+type/i;
const SIG_MISMATCH_RE = /doesn't verify|does not verify|signature mismatch|invalid signature/i;
const SIG_LENGTH_RE = /expected 64 bytes/i;

export type KmsHealthFailureCode =
  | "INVALID_INPUT"
  | "TIMEOUT"
  | "PUBLIC_KEY_FETCH_FAILED"
  | "INVALID_KEY_FORMAT"
  | "WRONG_KEY_TYPE"
  | "SIGN_FAILED"
  | "INVALID_SIGNATURE_LENGTH"
  | "SIGNATURE_MISMATCH";

export type KmsKeyValidationResult =
  | {
      valid: true;
      publicKey: string;
      rawPublicKey: Uint8Array;
      rawPublicKeyHex: string;
    }
  | {
      valid: false;
      code: "WRONG_KEY_TYPE" | "INVALID_KEY_FORMAT";
      error: string;
    };

export interface KmsHealthCheckOptions {
  /** Maximum total duration (ms) for fetching the public key and signing the challenge. Default 5000. */
  timeoutMs?: number;
  /** Optional deterministic challenge bytes; defaults to a fresh 32-byte random challenge. */
  challenge?: Uint8Array;
  /** Optional expected Stellar G... ed25519 public key; probe fails if KMS returns a different key. */
  expectedPublicKey?: string;
}

export type KmsHealthResult =
  | {
      healthy: true;
      publicKey: string;
      rawPublicKeyHex: string;
      isRemote: boolean;
      latencyMs: number;
    }
  | {
      healthy: false;
      code: KmsHealthFailureCode;
      error: string;
      publicKey?: string;
      isRemote?: boolean;
      latencyMs: number;
    };

/**
 * Validates that `publicKey` is a properly encoded 32-byte Stellar ed25519 public key (`G...`).
 * Distinguishes wrong key types (PEM/RSA/ECDSA, Stellar secret `S...`, contract `C...`, etc.)
 * from general formatting corruption.
 */
export function validateKmsPublicKey(publicKey: unknown): KmsKeyValidationResult {
  if (typeof publicKey !== "string" || publicKey.trim().length === 0) {
    return {
      valid: false,
      code: "INVALID_KEY_FORMAT",
      error: "KMS public key must be a non-empty Stellar ed25519 StrKey string",
    };
  }

  const trimmed = publicKey.trim();

  if (
    trimmed.includes("-----BEGIN") ||
    WRONG_KEY_TYPE_RE.test(trimmed) ||
    StrKey.isValidEd25519SecretSeed(trimmed) ||
    /^[CMTX][A-Z2-7]{55}$/.test(trimmed)
  ) {
    return {
      valid: false,
      code: "WRONG_KEY_TYPE",
      error: "KMS returned a non-ed25519 or non-public key type; expected a 32-byte ed25519 Stellar public key (G...)",
    };
  }

  if (!StrKey.isValidEd25519PublicKey(trimmed)) {
    return {
      valid: false,
      code: "INVALID_KEY_FORMAT",
      error: "KMS public key is not a valid Stellar ed25519 public key (G...)",
    };
  }

  let decoded: Buffer;
  try {
    decoded = StrKey.decodeEd25519PublicKey(trimmed);
  } catch (err) {
    return {
      valid: false,
      code: "INVALID_KEY_FORMAT",
      error: `failed to decode ed25519 public key: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (decoded.length !== 32) {
    return {
      valid: false,
      code: "WRONG_KEY_TYPE",
      error: `expected 32-byte ed25519 public key, received ${decoded.length} bytes`,
    };
  }

  const rawPublicKey = new Uint8Array(decoded);
  return {
    valid: true,
    publicKey: trimmed,
    rawPublicKey,
    rawPublicKeyHex: decoded.toString("hex"),
  };
}

class ProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`KMS health probe timed out after ${timeoutMs}ms`);
    this.name = "ProbeTimeoutError";
  }
}

async function runWithTimeout<T>(operation: () => Promise<T>, remainingMs: number, totalTimeoutMs: number): Promise<T> {
  if (remainingMs <= 0) {
    throw new ProbeTimeoutError(totalTimeoutMs);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeoutError(totalTimeoutMs)), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Probes a `KmsSigner` before server startup:
 * 1. Fetches and validates a 32-byte ed25519 public key.
 * 2. Signs a self-test challenge within `timeoutMs`.
 * 3. Verifies the 64-byte signature cryptographically against the returned public key.
 *
 * Always returns a structured result and fails closed on every error or invalid input.
 */
export async function checkKmsSigner(
  signer: KmsSigner,
  options?: KmsHealthCheckOptions,
): Promise<KmsHealthResult> {
  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);

  if (
    !signer ||
    typeof signer !== "object" ||
    typeof signer.getPublicKey !== "function" ||
    typeof signer.sign !== "function"
  ) {
    return {
      healthy: false,
      code: "INVALID_INPUT",
      error: "signer must implement getPublicKey() and sign(data)",
      latencyMs: elapsed(),
    };
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_KMS_HEALTH_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      healthy: false,
      code: "INVALID_INPUT",
      error: `timeoutMs must be a positive finite number (received ${String(timeoutMs)})`,
      latencyMs: elapsed(),
    };
  }

  let challenge: Uint8Array;
  if (options?.challenge !== undefined) {
    if (!(options.challenge instanceof Uint8Array) || options.challenge.length === 0) {
      return {
        healthy: false,
        code: "INVALID_INPUT",
        error: "challenge must be a non-empty Uint8Array",
        latencyMs: elapsed(),
      };
    }
    challenge = options.challenge;
  } else {
    challenge = new Uint8Array(Buffer.concat([CHALLENGE_PREFIX, randomBytes(32)]));
  }

  let expectedKey: string | undefined;
  if (options?.expectedPublicKey !== undefined) {
    const validatedExpected = validateKmsPublicKey(options.expectedPublicKey);
    if (!validatedExpected.valid) {
      return {
        healthy: false,
        code: "INVALID_INPUT",
        error: `invalid expectedPublicKey: ${validatedExpected.error}`,
        latencyMs: elapsed(),
      };
    }
    expectedKey = validatedExpected.publicKey;
  }

  const isRemote = typeof signer.isRemote === "function" ? Boolean(signer.isRemote()) : true;
  const deadline = startedAt + timeoutMs;

  // 1. Fetch public key
  let rawPublicKeyValue: unknown;
  try {
    rawPublicKeyValue = await runWithTimeout(() => signer.getPublicKey(), deadline - Date.now(), timeoutMs);
  } catch (err) {
    if (err instanceof ProbeTimeoutError) {
      return { healthy: false, code: "TIMEOUT", error: err.message, isRemote, latencyMs: elapsed() };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code: KmsHealthFailureCode = WRONG_KEY_TYPE_RE.test(msg)
      ? "WRONG_KEY_TYPE"
      : "PUBLIC_KEY_FETCH_FAILED";
    return { healthy: false, code, error: msg, isRemote, latencyMs: elapsed() };
  }

  // 2. Validate 32-byte ed25519 public key format
  const keyCheck = validateKmsPublicKey(rawPublicKeyValue);
  if (!keyCheck.valid) {
    return {
      healthy: false,
      code: keyCheck.code,
      error: keyCheck.error,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  if (expectedKey && keyCheck.publicKey !== expectedKey) {
    return {
      healthy: false,
      code: "SIGNATURE_MISMATCH",
      error: `KMS returned public key ${keyCheck.publicKey}, expected ${expectedKey}`,
      publicKey: keyCheck.publicKey,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  // 3. Sign self-test challenge
  let signature: unknown;
  try {
    signature = await runWithTimeout(() => signer.sign(challenge), deadline - Date.now(), timeoutMs);
  } catch (err) {
    if (err instanceof ProbeTimeoutError) {
      return {
        healthy: false,
        code: "TIMEOUT",
        error: err.message,
        publicKey: keyCheck.publicKey,
        isRemote,
        latencyMs: elapsed(),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code: KmsHealthFailureCode = SIG_MISMATCH_RE.test(msg)
      ? "SIGNATURE_MISMATCH"
      : SIG_LENGTH_RE.test(msg)
        ? "INVALID_SIGNATURE_LENGTH"
        : WRONG_KEY_TYPE_RE.test(msg)
          ? "WRONG_KEY_TYPE"
          : "SIGN_FAILED";
    return {
      healthy: false,
      code,
      error: msg,
      publicKey: keyCheck.publicKey,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  // 4. Verify 64-byte signature cryptographically against the returned ed25519 public key
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    return {
      healthy: false,
      code: "INVALID_SIGNATURE_LENGTH",
      error: `KMS returned invalid ed25519 signature length: expected 64 bytes, received ${
        signature instanceof Uint8Array ? signature.length : typeof signature
      }`,
      publicKey: keyCheck.publicKey,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  let verified: boolean;
  try {
    const keypair = Keypair.fromPublicKey(keyCheck.publicKey);
    verified = keypair.verify(Buffer.from(challenge), Buffer.from(signature));
  } catch (err) {
    return {
      healthy: false,
      code: "SIGNATURE_MISMATCH",
      error: `signature verification error: ${err instanceof Error ? err.message : String(err)}`,
      publicKey: keyCheck.publicKey,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  if (!verified) {
    return {
      healthy: false,
      code: "SIGNATURE_MISMATCH",
      error: "KMS self-test signature failed cryptographic verification against the returned ed25519 public key",
      publicKey: keyCheck.publicKey,
      isRemote,
      latencyMs: elapsed(),
    };
  }

  return {
    healthy: true,
    publicKey: keyCheck.publicKey,
    rawPublicKeyHex: keyCheck.rawPublicKeyHex,
    isRemote,
    latencyMs: elapsed(),
  };
}

/**
 * Convenience startup guard that throws when `checkKmsSigner()` reports unhealthy.
 */
export async function assertKmsSignerHealthy(
  signer: KmsSigner,
  options?: KmsHealthCheckOptions,
): Promise<Extract<KmsHealthResult, { healthy: true }>> {
  const result = await checkKmsSigner(signer, options);
  if (!result.healthy) {
    throw new Error(`KMS health check failed (${result.code}): ${result.error}`);
  }
  return result;
}
