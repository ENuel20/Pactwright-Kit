/**
 * `pactwright envelope <reference | url | file>`: load a verdict envelope and check it offline. kit#158.
 *
 * `pactwright verify` answers one line, valid or not. This prints who signed, what was decided and the
 * result of every check on its own line, because "invalid" does not tell a buyer whether the file is
 * damaged, forged, or simply about a different purchase.
 *
 * The reference hash is checked against both things it has meant: Witness's proof hash (what the verifier
 * writes today) and the hash of the canonical signed envelope (ADR-018, proposed). Either match passes, and
 * the output says which one matched.
 */
import { existsSync, readFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-base";
import {
  VerificationEnvelopeSchema,
  computeProofHash,
  envelopeBytes,
  parseAnchorReference,
  sha256Hex,
  signingPayload,
  type VerificationEnvelope,
} from "@pactwright-kit/witness-core";

export interface EnvelopeCommandOptions {
  fetchImpl?: typeof fetch;
  readFileImpl?: (path: string) => string;
  existsImpl?: (path: string) => boolean;
  verifierUrl?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  /** How long a fetch may take before the command gives up. */
  timeoutMs?: number;
}

export interface EnvelopeCheckLine {
  name: string;
  ok: boolean;
  detail: string;
}

export const ENVELOPE_USAGE = `Usage: pactwright envelope <reference | sha256 | https-url | file> [options]

Loads a verdict envelope and checks it without trusting the verifier's server.

  <sha256>      64-hex envelope hash fetched from <VERIFIER_URL>/v1/envelopes/<sha256>
  <reference>   verdict-v1 sha256=<hex> uri=<https-url>   (quote it: it contains spaces)
  <https-url>   where the envelope is served
  <file>        a saved envelope, as JSON

Options:
  --verifier-url <url>           verifier base URL for <sha256> lookups (default VERIFIER_URL)
  --expect-verifier <G… | hex>   fail unless this key signed the envelope
  --expect-pact <pact id>        fail unless the envelope is about this pact
  --json                         print a single JSON object to stdout
  --help, -h                     show this text

Exit code: 0 when every check passes, 1 when a check fails or the envelope can't be loaded, 2 for bad usage or hash mismatch on <sha256>.`;

const MAX_BYTES = 1024 * 1024;
const SHA256_HEX = /^[0-9a-fA-F]{64}$/;
const DEFAULT_VERIFIER_URL = "https://verifier.pactwright.dev";

export async function envelope(args: string[], options: EnvelopeCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const fail = options.error ?? console.error;

  const parsed = parseArgs(args);
  if (parsed.help) {
    log(ENVELOPE_USAGE);
    return;
  }
  if (!parsed.ok) {
    if (parsed.json) {
      log(JSON.stringify({ ok: false, error: parsed.reason }));
    } else {
      fail(parsed.reason);
      fail(ENVELOPE_USAGE);
    }
    process.exitCode = 2;
    return;
  }

  const effectiveOptions: EnvelopeCommandOptions = parsed.verifierUrl
    ? { ...options, verifierUrl: parsed.verifierUrl }
    : options;

  const loaded = await load(parsed.target, effectiveOptions, Boolean(parsed.verifierUrl));
  if (!loaded.ok) {
    if (parsed.json) {
      log(JSON.stringify({ ok: false, error: loaded.reason }));
    } else {
      fail(loaded.reason);
    }
    process.exitCode = loaded.exitCode ?? 1;
    return;
  }

  const expectedHash = loaded.referenceSha256 ?? loaded.hashTarget;
  const lines = checkEnvelope(loaded.value, {
    referenceSha256: expectedHash,
    expectVerifier: parsed.expectVerifier,
    expectPact: parsed.expectPact,
  });

  const env = VerificationEnvelopeSchema.safeParse(loaded.value);
  const refLine = lines.find((l) => l.name === "reference");
  const hashMismatch = Boolean(loaded.hashTarget && (!env.success || (refLine !== undefined && !refLine.ok)));
  const failed = lines.filter((l) => !l.ok).length;

  if (parsed.json) {
    const payload = env.success
      ? {
          ok: failed === 0 && !hashMismatch,
          source: loaded.source,
          verifier: env.data.verifier,
          agreementId: env.data.agreementId,
          milestoneId: env.data.milestoneId,
          decision: env.data.verdict.decision,
          reasons: env.data.verdict.reasons,
          policyVersion: env.data.verdict.policyVersion,
          timestamp: env.data.timestamp,
          proofHash: env.data.proofHash,
          envelopeHash: sha256Hex(envelopeBytes(env.data)),
          checks: lines,
          ...(hashMismatch ? { error: refLine?.detail ?? "envelope hash mismatch" } : {}),
        }
      : {
          ok: false,
          source: loaded.source,
          error: lines[0]?.detail ?? "invalid envelope",
          checks: lines,
        };
    log(JSON.stringify(payload));
    if (hashMismatch) process.exitCode = 2;
    else if (failed > 0) process.exitCode = 1;
    return;
  }

  if (env.success) {
    log(`Verifier:  ${env.data.verifier}`);
    log(`Pact:      ${env.data.agreementId} (${env.data.milestoneId})`);
    log(`Decision:  ${env.data.verdict.decision} (${env.data.verdict.reasons.join(", ") || "no reason codes"})`);
    log(`Policy:    ${env.data.verdict.policyVersion}`);
    log(`Signed at: ${env.data.timestamp}`);
    log("");
  }
  for (const line of lines) log(`${line.ok ? "PASS" : "FAIL"}  ${line.name}: ${line.detail}`);

  log("");
  if (failed === 0) {
    log(`All ${lines.length} checks passed. Source: ${loaded.source}`);
  } else {
    fail(`${failed} of ${lines.length} checks failed. Do not rely on this envelope. Source: ${loaded.source}`);
    process.exitCode = hashMismatch ? 2 : 1;
  }
}

/** Every check, each run on its own so one failure does not hide the others. Pure; exported for tests. */
export function checkEnvelope(
  candidate: unknown,
  expect: { referenceSha256?: string; expectVerifier?: string; expectPact?: string } = {},
): EnvelopeCheckLine[] {
  const lines: EnvelopeCheckLine[] = [];
  const parsed = VerificationEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    lines.push({ name: "schema", ok: false, detail: `not a verdict-v1 envelope: ${issue?.message ?? "invalid"}${where}` });
    // Nothing else can be checked on something that is not an envelope.
    return lines;
  }
  const env: VerificationEnvelope = parsed.data;
  lines.push({ name: "schema", ok: true, detail: "a verdict-v1 envelope" });

  const proof = computeProofHash(env.conditionHash, env.evidence);
  lines.push(
    proof === env.proofHash
      ? { name: "proof hash", ok: true, detail: "matches the condition and the evidence listed" }
      : { name: "proof hash", ok: false, detail: `envelope says ${env.proofHash}, the condition and evidence hash to ${proof}` },
  );

  const { signature, ...body } = env;
  let signed: boolean;
  try {
    signed = Keypair.fromPublicKey(env.verifier).verify(signingPayload(body), Buffer.from(signature, "base64"));
  } catch {
    signed = false;
  }
  lines.push(
    signed
      ? { name: "signature", ok: true, detail: `signed by ${env.verifier}` }
      : { name: "signature", ok: false, detail: `does not verify against ${env.verifier}; the envelope was changed or not signed by that key` },
  );

  if (expect.referenceSha256) {
    const want = expect.referenceSha256.toLowerCase();
    const canonical = sha256Hex(envelopeBytes(env));
    if (want === canonical) lines.push({ name: "reference", ok: true, detail: "the reference names this exact signed envelope" });
    else if (want === env.proofHash)
      lines.push({
        name: "reference",
        ok: true,
        detail: "the reference names this envelope's proof hash (condition and evidence only; another pact judged on the same files shares it)",
      });
    else lines.push({ name: "reference", ok: false, detail: `the reference names ${want}, which is neither this envelope's hash nor its proof hash` });
  }

  if (expect.expectVerifier) {
    const wanted = verifierAddress(expect.expectVerifier);
    if (!wanted) lines.push({ name: "expected verifier", ok: false, detail: `${expect.expectVerifier} is not a G address or a 64-character hex key` });
    else if (wanted === env.verifier) lines.push({ name: "expected verifier", ok: true, detail: "the envelope names the verifier you expected" });
    else lines.push({ name: "expected verifier", ok: false, detail: `you expected ${wanted}, the envelope names ${env.verifier}` });
  }

  if (expect.expectPact) {
    const wanted = expect.expectPact.toLowerCase();
    lines.push(
      wanted === env.agreementId.toLowerCase()
        ? { name: "expected pact", ok: true, detail: "the envelope is about the pact you expected" }
        : { name: "expected pact", ok: false, detail: `you expected ${wanted}, the envelope is about ${env.agreementId}` },
    );
  }

  return lines;
}

/** A verifier key as a G address, from a G address or 32 bytes of hex; null for anything else. */
export function verifierAddress(input: string): string | null {
  const value = input.trim();
  if (StrKey.isValidEd25519PublicKey(value)) return value;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return StrKey.encodeEd25519PublicKey(Buffer.from(value, "hex"));
  return null;
}

type Args =
  | { ok: true; help: false; target: string; expectVerifier?: string; expectPact?: string; verifierUrl?: string; json: boolean }
  | { ok: false; help: false; reason: string; json: boolean }
  | { ok: false; help: true; json: boolean };

function parseArgs(args: string[]): Args {
  const json = args.includes("--json");
  const positional: string[] = [];
  let expectVerifier: string | undefined;
  let expectPact: string | undefined;
  let verifierUrl: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") return { ok: false, help: true, json };
    if (arg === "--json") continue;
    if (arg === "--expect-verifier" || arg === "--expect-pact" || arg === "--verifier-url") {
      const value = args[++i];
      if (!value || value.startsWith("--")) return { ok: false, help: false, reason: `${arg} needs a value`, json };
      if (arg === "--expect-verifier") expectVerifier = value;
      else if (arg === "--expect-pact") expectPact = value;
      else verifierUrl = value;
    } else if (arg.startsWith("--")) return { ok: false, help: false, reason: `unknown option ${arg}`, json };
    else positional.push(arg);
  }
  if (positional.length === 0) return { ok: false, help: false, reason: "nothing to check: give a reference, sha256, URL or file", json };
  // An unquoted reference arrives as three arguments; put it back together.
  const target = positional.join(" ");
  if (positional.length > 1 && !parseAnchorReference(target)) {
    return { ok: false, help: false, reason: `expected one reference, sha256, URL or file, got ${positional.length} arguments`, json };
  }
  return { ok: true, help: false, target, expectVerifier, expectPact, verifierUrl, json };
}

type Loaded =
  | { ok: true; value: unknown; source: string; referenceSha256?: string; hashTarget?: string }
  | { ok: false; reason: string; exitCode?: number };

function trimTrailingSlashes(url: string): string {
  let out = url;
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

async function load(target: string, options: EnvelopeCommandOptions, explicitVerifierUrl: boolean): Promise<Loaded> {
  const reference = parseAnchorReference(target);
  if (reference) {
    if (reference.uri.startsWith("urn:")) {
      return { ok: false, reason: `This reference has no address to fetch from (${reference.uri}): the verifier that signed it did not serve envelopes. Ask whoever gave it to you for the envelope file.` };
    }
    const fetched = await fetchJson(reference.uri, options);
    return fetched.ok ? { ...fetched, referenceSha256: reference.sha256 } : fetched;
  }
  if (/^https?:\/\//i.test(target)) return fetchJson(target, options);

  if (SHA256_HEX.test(target)) {
    const sha = target.toLowerCase();
    const base = trimTrailingSlashes(options.verifierUrl ?? process.env.VERIFIER_URL ?? DEFAULT_VERIFIER_URL);
    const url = `${base}/v1/envelopes/${sha}`;
    const fetched = await fetchJson(url, options);
    return fetched.ok ? { ...fetched, hashTarget: sha } : fetched;
  }

  if (explicitVerifierUrl) {
    return {
      ok: false,
      exitCode: 2,
      reason: `Invalid sha256 ${JSON.stringify(target)}: expected 64 hex characters when fetching from a verifier.`,
    };
  }

  const exists = options.existsImpl ?? existsSync;
  if (!exists(target)) {
    const looksLikeFilePath = /[./\\]/.test(target);
    if (!looksLikeFilePath) {
      return {
        ok: false,
        exitCode: 2,
        reason: `Invalid sha256 ${JSON.stringify(target)}: expected a 64-character hex digest, a reference (verdict-v1 sha256=… uri=…), an https URL, or an existing file.`,
      };
    }
    return { ok: false, reason: `No file at ${target}, and it is not a 64-hex sha256, a reference (verdict-v1 sha256=… uri=…) or an https URL.` };
  }
  let text: string;
  try {
    text = (options.readFileImpl ?? ((p: string) => readFileSync(p, "utf8")))(target);
  } catch (err) {
    return { ok: false, reason: `Could not read ${target}: ${message(err)}` };
  }
  return parseJson(text, target);
}

async function fetchJson(url: string, options: EnvelopeCommandOptions): Promise<Loaded> {
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/i.test(url)) {
    return { ok: false, reason: `Refusing to fetch ${url}: only https addresses (or localhost) are fetched.` };
  }
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let res: Response;
  try {
    res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      reason: timedOut ? `${url} did not answer within ${Math.round(timeoutMs / 1000)} s.` : `Could not reach ${url}: ${message(err)}`,
    };
  }
  if (res.status === 404) return { ok: false, reason: `${url} has no envelope (HTTP 404). The verifier may not have stored it, or the hash is wrong.` };
  if (!res.ok) return { ok: false, reason: `${url} answered HTTP ${res.status}.` };
  const text = await res.text();
  return parseJson(text, url);
}

function parseJson(text: string, source: string): Loaded {
  if (text.length > MAX_BYTES) return { ok: false, reason: `${source} is larger than 1 MB, which no envelope is.` };
  if (text.trim() === "") return { ok: false, reason: `${source} is empty.` };
  try {
    return { ok: true, value: JSON.parse(text), source };
  } catch {
    return { ok: false, reason: `${source} is not JSON, so it is not an envelope.` };
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
