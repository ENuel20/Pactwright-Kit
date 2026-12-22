/**
 * `pactwright meter-inspect <file>`: verify and summarize a UsageVoucher chain.
 * Reads a JSON array or NDJSON file of signed cumulative vouchers, checks ed25519 signatures
 * against `usageMessage` from `@pactwright-kit/core`, flags non-monotonic entries and cap violations,
 * and computes totals strictly in BigInt stroops via `@pactwright-kit/core/amounts`.
 */
import { readFileSync } from "node:fs";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { fromStroops, toStroops, usageMessage } from "@pactwright-kit/core";

export interface MeterInspectCommandOptions {
  readFileImpl?: (path: string) => string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export type VoucherIssueCode =
  | "malformed_entry"
  | "pact_id_mismatch"
  | "invalid_signature"
  | "non_monotonic"
  | "cap_exceeded";

export interface VoucherIssue {
  index: number;
  code: VoucherIssueCode;
  units?: number;
  detail: string;
}

export interface HighestValidVoucher {
  index: number;
  pactId: string;
  units: number;
  owedStroops: string;
  owedUsdc: string;
}

export interface MeterInspectReport {
  ok: boolean;
  capExceeded: boolean;
  totalEntries: number;
  validCount: number;
  invalidCount: number;
  highestValid: HighestValidVoucher | null;
  totalOwedStroops: string;
  totalOwedUsdc: string;
  capStroops: string;
  capUsdc: string;
  refundDueStroops: string;
  refundDueUsdc: string;
  issues: VoucherIssue[];
}

export const METER_INSPECT_USAGE = `Usage: pactwright meter-inspect <file> --unit-price <usdc> --cap <usdc> --meter-key <key> [--json]

Inspects a JSON array or NDJSON file of cumulative UsageVouchers for signatures, monotonicity, and cap compliance.

Options:
  --unit-price <usdc>    Price per unit in decimal USDC (exact stroops)
  --cap <usdc>           Maximum escrow cap in decimal USDC
  --meter-key <hex | G…> Meter signer ed25519 public key (64-hex or Stellar G… address)
  --json                 Print a single JSON object to stdout
  --help, -h             Show this text

Exit codes: 0 all vouchers valid and within cap, 1 invalid/non-monotonic vouchers or unreadable file, 2 cap exceeded or bad usage.`;

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const HEX_128 = /^[0-9a-fA-F]{128}$/;
const U32_MAX = 4_294_967_295;

interface ParsedArgs {
  filePath: string;
  unitPrice: string;
  cap: string;
  meterKey: string;
  json: boolean;
}

type ParseResult =
  | { ok: true; help: false; value: ParsedArgs }
  | { ok: false; help: true; json: boolean }
  | { ok: false; help: false; json: boolean; reason: string };

function parseMeterKey(key: string): Keypair | null {
  const trimmed = key.trim();
  try {
    if (StrKey.isValidEd25519PublicKey(trimmed)) {
      return Keypair.fromPublicKey(trimmed);
    }
    if (HEX_64.test(trimmed)) {
      return new Keypair({ type: "ed25519", publicKey: Buffer.from(trimmed, "hex") });
    }
    return null;
  } catch {
    return null;
  }
}

function decodeSignature(sig: string): Buffer | null {
  const trimmed = sig.trim();
  if (HEX_128.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    return null;
  }
  const buf = Buffer.from(trimmed, "base64");
  return buf.length === 64 ? buf : null;
}

function parseArgs(args: string[]): ParseResult {
  const json = args.includes("--json");
  const positional: string[] = [];
  let unitPrice: string | undefined;
  let cap: string | undefined;
  let meterKey: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") return { ok: false, help: true, json };
    if (arg === "--json") continue;
    if (arg === "--unit-price" || arg === "--cap" || arg === "--meter-key") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, help: false, json, reason: `${arg} requires a value` };
      }
      if (arg === "--unit-price") unitPrice = value;
      else if (arg === "--cap") cap = value;
      else meterKey = value;
    } else if (arg.startsWith("--")) {
      return { ok: false, help: false, json, reason: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }

  if (positional.length === 0) {
    return { ok: false, help: false, json, reason: "missing required <file> argument" };
  }
  if (positional.length > 1) {
    return { ok: false, help: false, json, reason: `expected one <file> argument, got ${positional.length}` };
  }

  const missing: string[] = [];
  if (!unitPrice) missing.push("--unit-price");
  if (!cap) missing.push("--cap");
  if (!meterKey) missing.push("--meter-key");
  if (missing.length > 0) {
    return { ok: false, help: false, json, reason: `missing required option(s): ${missing.join(", ")}` };
  }

  let unitPriceStroops: bigint;
  try {
    unitPriceStroops = toStroops(unitPrice!);
  } catch {
    return { ok: false, help: false, json, reason: `invalid --unit-price ${JSON.stringify(unitPrice)}` };
  }
  if (unitPriceStroops <= 0n) {
    return { ok: false, help: false, json, reason: "--unit-price must be greater than 0" };
  }

  try {
    toStroops(cap!);
  } catch {
    return { ok: false, help: false, json, reason: `invalid --cap ${JSON.stringify(cap)}` };
  }

  if (!parseMeterKey(meterKey!)) {
    return { ok: false, help: false, json, reason: "invalid --meter-key: expected 64-hex or Stellar G… public key" };
  }

  return {
    ok: true,
    help: false,
    value: {
      filePath: positional[0]!,
      unitPrice: unitPrice!,
      cap: cap!,
      meterKey: meterKey!,
      json,
    },
  };
}

/** Parse a JSON array or NDJSON text into raw voucher entries. */
export function parseVoucherStream(raw: string): { ok: true; entries: unknown[] } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, reason: "voucher file is empty" };
  }

  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, reason: `invalid JSON array: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!Array.isArray(parsed)) {
      return { ok: false, reason: "expected a JSON array of vouchers" };
    }
    if (parsed.length === 0) {
      return { ok: false, reason: "voucher array is empty" };
    }
    return { ok: true, entries: parsed };
  }

  const lines = trimmed.split(/\r?\n/);
  const entries: unknown[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      return {
        ok: false,
        reason: `invalid NDJSON at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  if (entries.length === 0) {
    return { ok: false, reason: "no vouchers found in file" };
  }
  return { ok: true, entries };
}

interface NormalizedVoucher {
  pactId: string;
  units: number;
  signature: string;
}

function extractVoucher(entry: unknown): NormalizedVoucher | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  const inner =
    typeof rec.voucher === "object" && rec.voucher !== null && !Array.isArray(rec.voucher)
      ? (rec.voucher as Record<string, unknown>)
      : rec;

  const pactId = inner.pactId;
  const units = inner.units;
  const signature = rec.signature;

  if (typeof pactId !== "string" || !HEX_64.test(pactId)) return null;
  if (typeof units !== "number" || !Number.isInteger(units) || units < 0 || units > U32_MAX) return null;
  if (typeof signature !== "string" || signature.trim() === "") return null;

  return {
    pactId: pactId.toLowerCase(),
    units,
    signature,
  };
}

/** Verify and summarize a list of raw voucher objects. Pure; exported for tests. */
export function inspectVouchers(
  entries: unknown[],
  params: { unitPrice: string; cap: string; meterKey: string },
): MeterInspectReport {
  const unitPriceStroops = toStroops(params.unitPrice);
  const capStroops = toStroops(params.cap);
  const keypair = parseMeterKey(params.meterKey);
  if (!keypair) {
    throw new Error("invalid meterKey");
  }

  const issues: VoucherIssue[] = [];
  let validCount = 0;
  let capExceeded = false;
  let expectedPactId: string | null = null;
  let highestUnits = -1;
  let highestValid: HighestValidVoucher | null = null;

  for (let i = 0; i < entries.length; i++) {
    const normalized = extractVoucher(entries[i]);
    if (!normalized) {
      issues.push({
        index: i,
        code: "malformed_entry",
        detail: "entry is missing valid pactId (64-hex), uint32 units, or signature",
      });
      continue;
    }

    const { pactId, units, signature } = normalized;

    const sigBytes = decodeSignature(signature);
    let sigValid = false;
    if (sigBytes) {
      try {
        const digest = usageMessage({ pactId, units });
        sigValid = keypair.verify(Buffer.from(digest), sigBytes);
      } catch {
        sigValid = false;
      }
    }

    if (!sigValid) {
      issues.push({
        index: i,
        code: "invalid_signature",
        units,
        detail: `signature does not verify against meter key for units=${units}`,
      });
      continue;
    }

    if (expectedPactId === null) {
      expectedPactId = pactId;
    } else if (pactId !== expectedPactId) {
      issues.push({
        index: i,
        code: "pact_id_mismatch",
        units,
        detail: `pactId ${pactId} does not match chain pactId ${expectedPactId}`,
      });
      continue;
    }

    const owedStroops = BigInt(units) * unitPriceStroops;
    let entryHasIssue = false;

    if (highestUnits >= 0 && units <= highestUnits) {
      issues.push({
        index: i,
        code: "non_monotonic",
        units,
        detail: `units=${units} is not strictly greater than previous highest units=${highestUnits}`,
      });
      entryHasIssue = true;
    }

    if (owedStroops > capStroops) {
      capExceeded = true;
      issues.push({
        index: i,
        code: "cap_exceeded",
        units,
        detail: `units=${units} owes ${fromStroops(owedStroops)} USDC (${owedStroops} stroops), exceeding cap ${fromStroops(capStroops)} USDC (${capStroops} stroops)`,
      });
      entryHasIssue = true;
    }

    if (!entryHasIssue) {
      validCount++;
      highestUnits = units;
      highestValid = {
        index: i,
        pactId,
        units,
        owedStroops: owedStroops.toString(),
        owedUsdc: fromStroops(owedStroops),
      };
    }
  }

  const totalOwedStroops = highestValid ? BigInt(highestValid.owedStroops) : 0n;
  const refundDueStroops = capStroops - totalOwedStroops;

  return {
    ok: issues.length === 0 && !capExceeded,
    capExceeded,
    totalEntries: entries.length,
    validCount,
    invalidCount: entries.length - validCount,
    highestValid,
    totalOwedStroops: totalOwedStroops.toString(),
    totalOwedUsdc: fromStroops(totalOwedStroops),
    capStroops: capStroops.toString(),
    capUsdc: fromStroops(capStroops),
    refundDueStroops: refundDueStroops.toString(),
    refundDueUsdc: fromStroops(refundDueStroops),
    issues,
  };
}

export async function meterInspect(args: string[], options: MeterInspectCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;

  const parsed = parseArgs(args);
  if (parsed.help) {
    log(METER_INSPECT_USAGE);
    return;
  }

  if (!parsed.ok) {
    if (parsed.json) {
      log(JSON.stringify({ ok: false, error: parsed.reason }));
    } else {
      errorLog(parsed.reason);
      errorLog(METER_INSPECT_USAGE);
    }
    process.exitCode = 2;
    return;
  }

  const { filePath, unitPrice, cap, meterKey, json } = parsed.value;
  const reader = options.readFileImpl ?? ((p: string) => readFileSync(p, "utf8"));

  let rawText: string;
  try {
    rawText = reader(filePath);
  } catch (err) {
    const msg = `Could not read voucher file ${filePath}: ${err instanceof Error ? err.message : String(err)}`;
    if (json) log(JSON.stringify({ ok: false, error: msg }));
    else errorLog(msg);
    process.exitCode = 1;
    return;
  }

  const stream = parseVoucherStream(rawText);
  if (!stream.ok) {
    if (json) log(JSON.stringify({ ok: false, error: stream.reason }));
    else errorLog(`Failed to parse vouchers: ${stream.reason}`);
    process.exitCode = 1;
    return;
  }

  const report = inspectVouchers(stream.entries, { unitPrice, cap, meterKey });

  if (json) {
    log(JSON.stringify(report));
  } else {
    log(`Vouchers:    ${report.validCount} valid / ${report.totalEntries} total (${report.invalidCount} invalid)`);
    if (report.highestValid) {
      log(`Highest:     #${report.highestValid.index} — ${report.highestValid.units} units (pact ${report.highestValid.pactId})`);
    } else {
      log("Highest:     none");
    }
    log(`Total owed:  ${report.totalOwedUsdc} USDC (${report.totalOwedStroops} stroops)`);
    log(`Cap:         ${report.capUsdc} USDC (${report.capStroops} stroops)`);
    log(`Refund due:  ${report.refundDueUsdc} USDC (${report.refundDueStroops} stroops)`);

    if (report.issues.length > 0) {
      errorLog("");
      errorLog("Issues:");
      for (const issue of report.issues) {
        errorLog(`  [${issue.index}] ${issue.code}: ${issue.detail}`);
      }
    }
  }

  if (report.capExceeded) {
    process.exitCode = 2;
  } else if (!report.ok) {
    process.exitCode = 1;
  }
}
