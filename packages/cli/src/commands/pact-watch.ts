/**
 * `pactwright pact-watch <id>`: poll a pact's state from Studio and log each transition until it is
 * `Settled` or `Released`, or the timeout passes (kit#265). A failed read is never turned into a state:
 * after `--max-errors` consecutive failures the watch fails.
 */

const DEFAULT_STUDIO_URL = "https://pactwright-studio.vercel.app";
const TERMINAL = new Set(["settled", "released"]);
const USAGE =
  "usage: pactwright pact-watch <pact-id> [--interval-ms 2000] [--timeout-ms 60000] [--max-errors 3] [--json]";

export interface PactWatchCommandOptions {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  studioUrl?: string;
  log?: (msg: string) => void;
}

function positiveInt(args: string[], name: string, fallback: number): number {
  const i = args.indexOf(name);
  if (i === -1) return fallback;
  const raw = args[i + 1];
  if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(`${name} must be a positive integer\n${USAGE}`);
  }
  return Number(raw);
}

export async function pactWatch(args: string[], options?: PactWatchCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  if (args.includes("--help") || args.includes("-h")) {
    log(`${USAGE}

Polls Studio (GET /api/pacts/<pact-id>) and prints each state change. Exits 0 on Settled or
Released, 1 on timeout or after --max-errors consecutive failed reads.

Environment:
  STUDIO_URL  Studio base URL (default: ${DEFAULT_STUDIO_URL})`);
    return;
  }

  const json = args.includes("--json");
  const intervalMs = positiveInt(args, "--interval-ms", 2000);
  const timeoutMs = positiveInt(args, "--timeout-ms", 60000);
  const maxErrors = positiveInt(args, "--max-errors", 3);
  const valued = new Set(["--interval-ms", "--timeout-ms", "--max-errors"]);
  const positional = args.filter((a, i) => a !== "--json" && !valued.has(a) && !valued.has(args[i - 1] ?? ""));
  const pactId = positional[0];
  if (!pactId || positional.length > 1) throw new Error(USAGE);

  const base = (options?.studioUrl ?? process.env.STUDIO_URL ?? DEFAULT_STUDIO_URL).replace(/\/$/, "");
  const url = `${base}/api/pacts/${encodeURIComponent(pactId)}`;
  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  const sleep = options?.sleepImpl ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let last: string | undefined;
  let errors = 0;
  let elapsed = 0;

  for (;;) {
    let state: string | undefined;
    try {
      const res = await doFetch(url);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const data = (await res.json()) as { state?: unknown };
      if (typeof data.state !== "string" || !data.state) throw new Error("response has no state");
      state = data.state;
      errors = 0;
    } catch (err) {
      errors += 1;
      if (errors >= maxErrors) {
        throw new Error(
          `could not read pact ${pactId} from ${url} (${errors} consecutive failures): ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }

    if (state !== undefined && state !== last) {
      last = state;
      log(json ? JSON.stringify({ pactId, state, elapsedMs: elapsed }) : `${pactId}: ${state} (+${elapsed}ms)`);
      if (TERMINAL.has(state.toLowerCase())) return;
    }

    if (elapsed + intervalMs > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms watching pact ${pactId} (last state: ${last ?? "unknown"})`);
    }
    await sleep(intervalMs);
    elapsed += intervalMs;
  }
}
