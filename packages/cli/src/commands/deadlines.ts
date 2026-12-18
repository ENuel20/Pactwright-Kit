/**
 * `pactwright deadlines`: convert human durations to Stellar ledger deadlines.
 * Issue #263 / ROADMAP K-33.
 *
 * Stellar ledgers close about every 5 seconds. The command converts a verdict window and a
 * settle window relative to the current ledger, and checks the pact deadlines:
 * `verdict_deadline < settle_deadline` and, when given, `settle_deadline - current_ledger <= max`.
 */

/** Approximate seconds per Stellar ledger. */
export const SECONDS_PER_LEDGER = 5;

export interface DeadlinesCommandOptions {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface DeadlinesInput {
  currentLedger: number;
  verdictWindow: string;
  settleWindow: string;
  maxPactLedgers?: number;
}

export interface DeadlinesResult {
  currentLedger: number;
  verdictWindow: string;
  settleWindow: string;
  verdictLedgers: number;
  settleLedgers: number;
  verdictDeadline: number;
  settleDeadline: number;
  maxPactLedgers?: number;
}

const WINDOW_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 60 * 60,
  d: 24 * 60 * 60,
};

export const DEADLINES_USAGE = `usage: pactwright deadlines --current-ledger <n> --verdict-window <duration> --settle-window <duration> [--max-pact-ledgers <n>] [--json]

Converts human durations to Stellar ledger deadline numbers (about ${SECONDS_PER_LEDGER}s per ledger).

Options:
  --current-ledger <n>      Current Stellar ledger number (integer >= 0)
  --verdict-window <dur>    Duration until verdict_deadline, e.g. 5m, 1h, 2d
  --settle-window <dur>     Duration until settle_deadline, must be longer than verdict-window
  --max-pact-ledgers <n>    Optional maximum ledger span for the pact
  --json                    Print a single JSON object to stdout (and { "error": ... } on failure)
  --help, -h                Show this help message

Durations use a positive integer and one suffix: s, m, h or d.`;

/** Parse a positive duration like `5m`, `1h` or `2d` into seconds. */
export function parseWindow(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match) {
    throw new Error(
      `invalid duration ${JSON.stringify(value)}: expected a positive integer with an s, m, h or d suffix (for example 5m)`,
    );
  }
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount)) {
    throw new Error(`duration ${JSON.stringify(value)} is too large`);
  }
  if (amount <= 0) {
    throw new Error(`duration ${JSON.stringify(value)} must be greater than zero`);
  }
  return amount * WINDOW_UNIT_SECONDS[match[2]!]!;
}

/** Convert seconds into a ledger count, rounding up so a deadline is never early. */
export function secondsToLedgers(seconds: number): number {
  return Math.ceil(seconds / SECONDS_PER_LEDGER);
}

function parseLedgerNumber(name: string, raw: string, allowZero: boolean): number {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} is too large: ${JSON.stringify(raw)}`);
  }
  if (!allowZero && parsed === 0) {
    throw new Error(`${name} must be greater than zero`);
  }
  return parsed;
}

/** Pure calculator: validates the inputs and returns absolute ledger deadlines. */
export function computeDeadlines(input: DeadlinesInput): DeadlinesResult {
  const currentLedger = input.currentLedger;
  if (!Number.isSafeInteger(currentLedger) || currentLedger < 0) {
    throw new Error("current-ledger must be a non-negative integer");
  }
  const verdictLedgers = secondsToLedgers(parseWindow(input.verdictWindow));
  const settleLedgers = secondsToLedgers(parseWindow(input.settleWindow));

  const verdictDeadline = currentLedger + verdictLedgers;
  const settleDeadline = currentLedger + settleLedgers;
  if (!Number.isSafeInteger(verdictDeadline) || !Number.isSafeInteger(settleDeadline)) {
    throw new Error("deadline is too large to represent safely");
  }
  if (settleDeadline <= verdictDeadline) {
    throw new Error(
      `settle_deadline (${settleDeadline}) must be greater than verdict_deadline (${verdictDeadline})`,
    );
  }
  const maxPactLedgers = input.maxPactLedgers;
  if (maxPactLedgers !== undefined) {
    if (!Number.isSafeInteger(maxPactLedgers) || maxPactLedgers <= 0) {
      throw new Error("max-pact-ledgers must be a positive integer");
    }
    if (settleLedgers > maxPactLedgers) {
      throw new Error(
        `settle window is ${settleLedgers} ledgers from the current ledger, which exceeds max_pact_ledgers (${maxPactLedgers})`,
      );
    }
  }

  return {
    currentLedger,
    verdictWindow: input.verdictWindow,
    settleWindow: input.settleWindow,
    verdictLedgers,
    settleLedgers,
    verdictDeadline,
    settleDeadline,
    ...(maxPactLedgers !== undefined ? { maxPactLedgers } : {}),
  };
}

interface ParsedArgs {
  help?: boolean;
  json: boolean;
  currentLedger?: string;
  verdictWindow?: string;
  settleWindow?: string;
  maxPactLedgers?: string;
  error?: string;
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = { json: args.includes("--json") };
  if (args.includes("--help") || args.includes("-h")) {
    parsed.help = true;
    return parsed;
  }
  const valueFlags = new Set([
    "--current-ledger",
    "--verdict-window",
    "--settle-window",
    "--max-pact-ledgers",
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      continue;
    }
    let flag = arg;
    let value: string | undefined;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      flag = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    if (!valueFlags.has(flag)) {
      parsed.error = `unknown argument ${JSON.stringify(arg)}`;
      return parsed;
    }
    if (value === undefined) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        parsed.error = `${flag} requires a value`;
        return parsed;
      }
      value = next;
      i++;
    }
    if (value.trim() === "") {
      parsed.error = `${flag} requires a value`;
      return parsed;
    }
    if (flag === "--current-ledger") parsed.currentLedger = value;
    if (flag === "--verdict-window") parsed.verdictWindow = value;
    if (flag === "--settle-window") parsed.settleWindow = value;
    if (flag === "--max-pact-ledgers") parsed.maxPactLedgers = value;
  }
  return parsed;
}

export async function deadlines(args: string[], options?: DeadlinesCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  const parsed = parseArgs(args);
  const json = parsed.json;

  if (parsed.help) {
    log(DEADLINES_USAGE);
    return;
  }

  const fail = (msg: string, exitCode: number): void => {
    if (json) {
      log(JSON.stringify({ error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  if (parsed.error) {
    fail(parsed.error, 2);
    return;
  }
  const missing: string[] = [];
  if (parsed.currentLedger === undefined) missing.push("--current-ledger");
  if (parsed.verdictWindow === undefined) missing.push("--verdict-window");
  if (parsed.settleWindow === undefined) missing.push("--settle-window");
  if (missing.length > 0) {
    fail(`missing required option(s): ${missing.join(", ")}`, 2);
    return;
  }

  let result: DeadlinesResult;
  try {
    const currentLedger = parseLedgerNumber("current-ledger", parsed.currentLedger!, true);
    const maxPactLedgers =
      parsed.maxPactLedgers === undefined
        ? undefined
        : parseLedgerNumber("max-pact-ledgers", parsed.maxPactLedgers, false);
    result = computeDeadlines({
      currentLedger,
      verdictWindow: parsed.verdictWindow!,
      settleWindow: parsed.settleWindow!,
      ...(maxPactLedgers !== undefined ? { maxPactLedgers } : {}),
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), 2);
    return;
  }

  if (json) {
    log(JSON.stringify(result));
    return;
  }

  log(`Current ledger:    ${result.currentLedger}`);
  log(
    `Verdict window:    ${result.verdictWindow} = ${result.verdictLedgers} ledgers -> verdict_deadline ${result.verdictDeadline}`,
  );
  log(
    `Settle window:     ${result.settleWindow} = ${result.settleLedgers} ledgers -> settle_deadline ${result.settleDeadline}`,
  );
  if (result.maxPactLedgers !== undefined) {
    log(
      `Max pact ledgers:  ${result.maxPactLedgers} (settle span ${result.settleLedgers} is within the limit)`,
    );
  }
}
