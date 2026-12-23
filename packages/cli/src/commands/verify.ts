/** Verify an envelope ref or certificate offline (FR-V9). ROADMAP K-12. */
import { readFileSync, existsSync } from "node:fs";
import { verifyEnvelope } from "@pactwright-kit/witness-core";

export interface VerifyCommandOptions {
  fetchImpl?: typeof fetch;
  readFileImpl?: (path: string) => string;
  verifierUrl?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export async function verify(args: string[], options?: VerifyCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  const json = args.includes("--json");
  const positional = args.filter((a) => a !== "--json");

  if (positional.includes("--help") || positional.includes("-h")) {
    log(`usage: pactwright verify <envelope-ref | path-to-envelope.json> [--json]

Verifies a signed verdict envelope offline.

Options:
  --json      Print a single JSON object to stdout (and { "error": ... } on failure)
  --help, -h  Show this help message`);
    return;
  }

  const fail = (msg: string, exitCode = 1): void => {
    if (json) {
      log(JSON.stringify({ error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  const target = positional[0];
  if (!target) {
    fail(
      json
        ? "usage: pactwright verify <envelope-ref | path-to-envelope.json> [--json]"
        : "usage: pactwright verify <envelope-ref | path-to-envelope.json>",
      2,
    );
    return;
  }

  let envelopeData: unknown;

  // 1. Try reading as local file
  const reader = options?.readFileImpl ?? ((p: string) => readFileSync(p, "utf8"));
  if (existsSync(target)) {
    try {
      envelopeData = JSON.parse(reader(target));
    } catch (err) {
      fail(`Failed to parse file as JSON: ${String(err)}`);
      return;
    }
  } else if (target.trim().startsWith("{")) {
    try {
      envelopeData = JSON.parse(target);
    } catch (err) {
      fail(`Failed to parse target JSON string: ${String(err)}`);
      return;
    }
  } else {
    // 2. Fetch envelope from verifier service
    const verifierBase = (
      options?.verifierUrl ??
      process.env.VERIFIER_URL ??
      "https://verifier.pactwright.dev"
    ).replace(/\/$/, "");
    const doFetch = options?.fetchImpl ?? globalThis.fetch;
    const url = `${verifierBase}/v1/envelopes/${target}`;

    try {
      const res = await doFetch(url);
      if (!res.ok) {
        fail(`Failed to fetch envelope from verifier at ${url}: HTTP ${res.status}`);
        return;
      }
      envelopeData = await res.json();
    } catch (err) {
      fail(`Failed to connect to verifier: ${String(err)}`);
      return;
    }
  }

  // 3. Offline verification (signature, proofHash, and schema)
  const result = verifyEnvelope(envelopeData);
  if (!result.ok) {
    fail(`✗ Verification failed: ${result.reason}`);
    return;
  }

  const env = envelopeData as {
    verifier: string;
    proofHash: string;
    verdict?: { decision?: string; reasons?: string[] };
  };

  if (json) {
    log(
      JSON.stringify({
        verified: true,
        verifier: env.verifier,
        decision: env.verdict?.decision ?? "UNKNOWN",
        reasons: env.verdict?.reasons ?? [],
        proofHash: env.proofHash,
      }),
    );
    return;
  }

  log(`✓ Envelope verified offline`);
  log(`  Verifier:   ${env.verifier}`);
  log(
    `  Verdict:    ${env.verdict?.decision ?? "UNKNOWN"} (${env.verdict?.reasons?.join(", ") ?? "none"})`,
  );
  log(`  Proof Hash: ${env.proofHash}`);
}
