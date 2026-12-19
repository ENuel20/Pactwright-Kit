/** Offline certificate schema, leaf hash, and Merkle proof verifier. */
import { readFileSync, statSync } from "node:fs";
import { CertificateSchema, receiptLeaf, toStroops, verifyProof } from "@pactwright-kit/core";

/** Maximum accepted certificate input size (256 KiB). */
export const MAX_CERTIFICATE_BYTES = 256 * 1024;

export interface ReceiptVerifyCommandOptions {
  readFileImpl?: (path: string) => Buffer | string;
  statSizeImpl?: (path: string) => number;
  stdinImpl?: () => Promise<Buffer | string>;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const USAGE = `usage: pactwright receipt-verify <file | -> [--json]

Verifies a Pactwright certificate JSON offline (schema, leaf hash, and Merkle proof).

Arguments:
  <file | ->  Path to a certificate JSON file, or "-" to read from stdin (max 256 KiB)

Options:
  --json      Print a single JSON object to stdout
  --help, -h  Show this help message

Exit codes:
  0  Certificate is valid
  1  Bad input (usage error, unreadable/oversized file, invalid JSON or schema)
  2  Invalid proof (leaf mismatch or Merkle proof verification failed)`;

async function readStdinBounded(maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;

    const onData = (chunk: Buffer | string): void => {
      if (failed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.byteLength;
      if (total > maxBytes) {
        failed = true;
        process.stdin.off("data", onData);
        process.stdin.off("end", onEnd);
        process.stdin.off("error", onError);
        process.stdin.pause();
        reject(new Error(`Certificate input exceeds ${maxBytes} byte (256 KiB) limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (!failed) resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error): void => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    };

    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
  });
}

export async function receiptVerify(
  args: string[],
  options?: ReceiptVerifyCommandOptions,
): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  const json = args.includes("--json");
  const positional: string[] = [];

  for (const arg of args) {
    if (arg === "--json") continue;
    if (arg === "--help" || arg === "-h") {
      log(USAGE);
      return;
    }
    if (arg.startsWith("-") && arg !== "-") {
      const msg = `Unknown option: ${arg}`;
      if (json) log(JSON.stringify({ valid: false, error: msg }));
      else errorLog(msg);
      process.exitCode = 1;
      return;
    }
    positional.push(arg);
  }

  const fail = (msg: string, exitCode: 1 | 2, extra?: Record<string, unknown>): void => {
    if (json) {
      log(JSON.stringify({ valid: false, ...extra, error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  const target = positional[0];
  if (!target || positional.length > 1) {
    fail("usage: pactwright receipt-verify <file | -> [--json]", 1);
    return;
  }

  let rawBuffer: Buffer;
  try {
    if (target === "-") {
      if (options?.stdinImpl) {
        const stdinData = await options.stdinImpl();
        rawBuffer = Buffer.isBuffer(stdinData) ? stdinData : Buffer.from(stdinData, "utf8");
      } else {
        rawBuffer = await readStdinBounded(MAX_CERTIFICATE_BYTES);
      }
      if (rawBuffer.byteLength > MAX_CERTIFICATE_BYTES) {
        fail(`Certificate input exceeds ${MAX_CERTIFICATE_BYTES} byte (256 KiB) limit`, 1);
        return;
      }
    } else {
      if (options?.statSizeImpl) {
        const size = options.statSizeImpl(target);
        if (size > MAX_CERTIFICATE_BYTES) {
          fail(
            `Certificate file "${target}" (${size} bytes) exceeds ${MAX_CERTIFICATE_BYTES} byte (256 KiB) limit`,
            1,
          );
          return;
        }
      } else if (!options?.readFileImpl) {
        const size = statSync(target).size;
        if (size > MAX_CERTIFICATE_BYTES) {
          fail(
            `Certificate file "${target}" (${size} bytes) exceeds ${MAX_CERTIFICATE_BYTES} byte (256 KiB) limit`,
            1,
          );
          return;
        }
      }

      const raw = options?.readFileImpl ? options.readFileImpl(target) : readFileSync(target);
      rawBuffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
      if (rawBuffer.byteLength > MAX_CERTIFICATE_BYTES) {
        fail(
          `Certificate file "${target}" (${rawBuffer.byteLength} bytes) exceeds ${MAX_CERTIFICATE_BYTES} byte (256 KiB) limit`,
          1,
        );
        return;
      }
    }
  } catch (err) {
    fail(
      `Failed to read certificate input: ${err instanceof Error ? err.message : String(err)}`,
      1,
    );
    return;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBuffer.toString("utf8"));
  } catch (err) {
    fail(
      `Invalid certificate JSON: ${err instanceof Error ? err.message : String(err)}`,
      1,
    );
    return;
  }

  const parsed = CertificateSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`)
      .join("; ");
    fail(`Certificate schema validation failed: ${details}`, 1);
    return;
  }

  const cert = parsed.data;

  let toSellerStroops: bigint;
  let toBuyerStroops: bigint;
  try {
    toSellerStroops = toStroops(cert.toSeller);
    toBuyerStroops = toStroops(cert.toBuyer);
  } catch (err) {
    fail(`Invalid certificate amounts: ${err instanceof Error ? err.message : String(err)}`, 1);
    return;
  }

  if (cert.leafInput) {
    if (cert.leafInput.transition !== cert.transition) {
      fail(
        `Leaf input mismatch: transition "${cert.leafInput.transition}" does not match certificate transition "${cert.transition}"`,
        2,
        { pactId: cert.pactId, anchored: cert.status === "anchored", leafValid: false },
      );
      return;
    }
    if (cert.leafInput.toSellerStroops !== toSellerStroops.toString()) {
      fail(
        `Leaf input mismatch: toSeller "${cert.toSeller}" (${toSellerStroops.toString()} stroops) does not match leafInput.toSellerStroops (${cert.leafInput.toSellerStroops})`,
        2,
        { pactId: cert.pactId, anchored: cert.status === "anchored", leafValid: false },
      );
      return;
    }
    if (cert.leafInput.toBuyerStroops !== toBuyerStroops.toString()) {
      fail(
        `Leaf input mismatch: toBuyer "${cert.toBuyer}" (${toBuyerStroops.toString()} stroops) does not match leafInput.toBuyerStroops (${cert.leafInput.toBuyerStroops})`,
        2,
        { pactId: cert.pactId, anchored: cert.status === "anchored", leafValid: false },
      );
      return;
    }
    if (cert.envelopeHash !== undefined && cert.leafInput.envelopeHash !== cert.envelopeHash) {
      fail(
        `Leaf input mismatch: envelopeHash does not match leafInput.envelopeHash`,
        2,
        { pactId: cert.pactId, anchored: cert.status === "anchored", leafValid: false },
      );
      return;
    }
  }

  const envelopeHash = cert.envelopeHash ?? cert.leafInput?.envelopeHash ?? null;
  const ledger = cert.leafInput?.ledger ?? 0;

  const computedLeaf = receiptLeaf({
    pactId: cert.pactId,
    transition: cert.transition,
    toSeller: toSellerStroops,
    toBuyer: toBuyerStroops,
    envelopeHash,
    ledger,
  });

  if (computedLeaf !== cert.leaf) {
    fail(`Leaf hash mismatch: recomputed ${computedLeaf}, certificate claims ${cert.leaf}`, 2, {
      pactId: cert.pactId,
      anchored: cert.status === "anchored",
      leafValid: false,
      expectedLeaf: computedLeaf,
      actualLeaf: cert.leaf,
    });
    return;
  }

  if (cert.status === "pending") {
    if (json) {
      log(
        JSON.stringify({
          valid: true,
          anchored: false,
          status: cert.status,
          pactId: cert.pactId,
          transition: cert.transition,
          toSeller: cert.toSeller,
          toBuyer: cert.toBuyer,
          leaf: computedLeaf,
          leafValid: true,
          proofValid: null,
        }),
      );
      return;
    }

    log(`✓ Certificate schema and leaf verified (pending — not yet anchored)`);
    log(`  Pact:       ${cert.pactId}`);
    log(`  Transition: ${cert.transition}`);
    log(`  To Seller:  ${cert.toSeller}`);
    log(`  To Buyer:   ${cert.toBuyer}`);
    log(`  Leaf:       ${computedLeaf}`);
    log(`  Anchored:   false`);
    return;
  }

  if (!cert.root || !cert.proof) {
    fail("Anchored certificate is missing root or Merkle proof", 2, {
      pactId: cert.pactId,
      anchored: true,
      leafValid: true,
      proofValid: false,
    });
    return;
  }

  const proofOk = verifyProof(computedLeaf, cert.proof, cert.root);
  if (!proofOk) {
    fail(`Merkle proof verification failed for leaf ${computedLeaf} against root ${cert.root}`, 2, {
      pactId: cert.pactId,
      anchored: true,
      leafValid: true,
      proofValid: false,
      leaf: computedLeaf,
      root: cert.root,
    });
    return;
  }

  if (json) {
    log(
      JSON.stringify({
        valid: true,
        anchored: true,
        status: cert.status,
        pactId: cert.pactId,
        transition: cert.transition,
        toSeller: cert.toSeller,
        toBuyer: cert.toBuyer,
        leaf: computedLeaf,
        root: cert.root,
        batchId: cert.batchId ?? null,
        leafValid: true,
        proofValid: true,
      }),
    );
    return;
  }

  log(`✓ Certificate verified offline`);
  log(`  Pact:       ${cert.pactId}`);
  log(`  Transition: ${cert.transition}`);
  log(`  To Seller:  ${cert.toSeller}`);
  log(`  To Buyer:   ${cert.toBuyer}`);
  log(`  Leaf:       ${computedLeaf}`);
  log(`  Root:       ${cert.root}`);
  if (cert.batchId !== undefined) log(`  Batch ID:   ${cert.batchId}`);
  log(`  Anchored:   true`);
}
