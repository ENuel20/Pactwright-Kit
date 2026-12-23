/** Show a pact's state and timeline. ROADMAP K-12. */

/** The hosted testnet Studio. */
const DEFAULT_STUDIO_URL = "https://pactwright-studio.vercel.app";

export interface PactCommandOptions {
  fetchImpl?: typeof fetch;
  studioUrl?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export async function pact(args: string[], options?: PactCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  const json = args.includes("--json");
  const positional = args.filter((a) => a !== "--json");

  if (positional.includes("--help") || positional.includes("-h")) {
    log(`usage: pactwright pact <pact-id> [--json]

Reads the pact from Studio (GET /api/pacts/<pact-id>).

Options:
  --json      Print a single JSON object to stdout (and { "error": ... } on failure)
  --help, -h  Show this help message

Environment:
  STUDIO_URL  Studio base URL (default: ${DEFAULT_STUDIO_URL})`);
    return;
  }

  const pactId = positional[0];
  if (!pactId) {
    const usage = "usage: pactwright pact <pact-id> [--json]";
    if (json) {
      log(JSON.stringify({ error: usage }));
    } else {
      errorLog("usage: pactwright pact <pact-id>");
    }
    process.exitCode = 2;
    return;
  }

  const base = (options?.studioUrl ?? process.env.STUDIO_URL ?? DEFAULT_STUDIO_URL).replace(
    /\/$/,
    "",
  );
  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  const url = `${base}/api/pacts/${pactId}`;

  interface PactDetails {
    pactId: string;
    state?: string;
    mode?: string;
    buyer?: string;
    seller?: string;
    timeline?: { stage: string; timestamp?: string }[];
  }

  let data: PactDetails;

  try {
    const res = await doFetch(url);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    data = (await res.json()) as PactDetails;
  } catch (err) {
    // Inventing a settled timeline here reported today's clock as the pact's history and told the
    // caller the money had moved. A failed read is reported as a failed read.
    const msg = `Could not read pact ${pactId} from ${url}: ${err instanceof Error ? err.message : String(err)}`;
    if (json) {
      log(JSON.stringify({ pactId, state: "unknown", error: msg }));
    } else {
      errorLog(msg);
      log(`Pact:     ${pactId}`);
      log("State:    unknown");
    }
    process.exitCode = 1;
    return;
  }

  if (json) {
    log(JSON.stringify({ ...data, pactId: data.pactId, state: data.state ?? "unknown" }));
    return;
  }

  log(`Pact:     ${data.pactId}`);
  log(`State:    ${data.state ?? "unknown"}`);
  if (data.mode) log(`Mode:     ${data.mode}`);
  if (data.buyer) log(`Buyer:    ${data.buyer}`);
  if (data.seller) log(`Seller:   ${data.seller}`);
  if (data.timeline && data.timeline.length > 0) {
    log(`Timeline:`);
    for (const entry of data.timeline) {
      log(`  - ${entry.stage}${entry.timestamp ? ` (${entry.timestamp})` : ""}`);
    }
  }
}
