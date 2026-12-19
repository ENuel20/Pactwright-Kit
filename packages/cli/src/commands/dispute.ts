/**
 * `pactwright dispute`: submit a post-delivery `dispute-<n>` milestone to the verifier (kit#266).
 * Sends `POST /v1/verdicts`; any non-2xx answer is a failure, never "submitted".
 */
import { readFile } from "node:fs/promises";

export interface DisputeCommandOptions {
  fetchImpl?: typeof fetch;
  readFileImpl?: (path: string) => Promise<string>;
  log?: (msg: string) => void;
}

const USAGE =
  "usage: pactwright dispute --pact-id <id> --milestone dispute-<n> --evidence-file <file> [--delivery-receipt <receipt>] [--verifier-url <url>] [--json]";
const DISPUTE_MILESTONE = /^dispute-([1-9]\d*)$/;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value\n${USAGE}`);
  return value;
}

/** True for `dispute-<n>` with `n >= 1`. */
export function isDisputeMilestone(milestone: string): boolean {
  return DISPUTE_MILESTONE.test(milestone);
}

export async function dispute(args: string[], options?: DisputeCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  if (args.includes("--help") || args.includes("-h")) {
    log(`${USAGE}

The evidence file is JSON: { "terms": <PactTerms>, "evidence": [<EvidenceItem>, ...] }.

Environment:
  VERIFIER_URL  verifier base URL when --verifier-url is not given`);
    return;
  }

  const json = args.includes("--json");
  const pactId = flag(args, "--pact-id");
  const milestone = flag(args, "--milestone");
  const evidenceFile = flag(args, "--evidence-file");
  const deliveryReceipt = flag(args, "--delivery-receipt");
  const verifierUrl = flag(args, "--verifier-url") ?? process.env.VERIFIER_URL;

  if (!pactId || !milestone || !evidenceFile) throw new Error(USAGE);
  if (!isDisputeMilestone(milestone)) {
    throw new Error(`invalid milestone ${JSON.stringify(milestone)}: expected dispute-<n> with n >= 1`);
  }
  if (!verifierUrl) throw new Error("no verifier URL: pass --verifier-url or set VERIFIER_URL");

  const read = options?.readFileImpl ?? ((path: string) => readFile(path, "utf8"));
  let body: { terms?: { pactId?: unknown }; evidence?: unknown };
  try {
    body = JSON.parse(await read(evidenceFile)) as typeof body;
  } catch (err) {
    throw new Error(`could not read evidence file ${evidenceFile}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!body || typeof body !== "object" || !body.terms || typeof body.terms !== "object") {
    throw new Error(`evidence file ${evidenceFile} has no "terms" object`);
  }
  if (!Array.isArray(body.evidence) || body.evidence.length === 0) {
    throw new Error(`evidence file ${evidenceFile} has no "evidence" items`);
  }
  if (body.terms.pactId !== pactId) {
    throw new Error(`evidence file terms are for pact ${JSON.stringify(body.terms.pactId)}, not ${pactId}`);
  }

  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  const url = `${verifierUrl.replace(/\/$/, "")}/v1/verdicts`;
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      terms: body.terms,
      evidence: body.evidence,
      milestone,
      ...(deliveryReceipt ? { deliveryReceipt } : {}),
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`verifier refused dispute ${milestone} for ${pactId}: ${res.status} ${res.statusText} ${text}`.trim());
  }

  if (json) {
    let result: unknown = text;
    try {
      result = JSON.parse(text);
    } catch {
      // keep the raw body
    }
    log(JSON.stringify({ pactId, milestone, status: res.status, result }));
    return;
  }
  log(`Dispute ${milestone} for ${pactId} submitted (HTTP ${res.status})`);
}
