/** CLI wrapper over @pactwright-kit/core canonical hashing helpers. */
import { existsSync, readFileSync } from "node:fs";
import { Address } from "@stellar/stellar-base";
import {
  canonicalize,
  conditionHash,
  deliveryMessage,
  Hex64,
  nonceFromIdempotencyKey,
  pactId,
  StellarAddress,
} from "@pactwright-kit/core";

export interface HashCommandOptions {
  readFileImpl?: (path: string) => string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const U64_MAX = (1n << 64n) - 1n;

const MODES = ["nonce", "pact-id", "condition", "delivery"] as const;

const USAGE = `usage: pactwright hash <nonce|pact-id|condition|delivery> [options] [--json]

Computes canonical Pactwright hashes using @pactwright-kit/core.

Modes:
  nonce <idempotency-key>
      Compute u64 nonce from an idempotency key (also accepts --key <value>)

  pact-id --contract <C...> --buyer <G...> --seller <G...> --nonce <u64> --condition-hash <hex64>
      Compute 32-byte pact_id digest

  condition <json | file>
      Canonicalize (RFC 8785) and hash a JSON condition object (also accepts --file <path>)

  delivery --pact-id <hex64> --body-sha256 <hex64>
      Compute delivery receipt signing digest

Options:
  --json      Print a single JSON object to stdout
  --help, -h  Show this help message`;

function validateStellarAddress(value: string | undefined, field: string): string | null {
  if (!value) return `Missing required field ${field}`;
  const schemaCheck = StellarAddress.safeParse(value);
  if (!schemaCheck.success) {
    return `Invalid ${field} "${value}": expected a valid Stellar G… or C… StrKey address`;
  }
  try {
    new Address(value).toScVal();
  } catch (err) {
    return `Invalid ${field} "${value}": ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

function validateHex64(value: string | undefined, field: string): { value: string } | { error: string } {
  if (!value) return { error: `Missing required field ${field}` };
  const normalized = value.toLowerCase();
  const check = Hex64.safeParse(normalized);
  if (!check.success) {
    return { error: `Invalid ${field} "${value}": expected a 64-character hex digest` };
  }
  return { value: normalized };
}

function parseFlagMap(
  args: string[],
  allowedFlags: Set<string>,
): { flags: Map<string, string>; positional: string[] } | { error: string } {
  const flags = new Map<string, string>();
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      if (!allowedFlags.has(arg)) {
        return { error: `Unknown option: ${arg}` };
      }
      const val = args[++i];
      if (val === undefined) {
        return { error: `Option ${arg} requires a value` };
      }
      flags.set(arg, val);
    } else {
      positional.push(arg);
    }
  }

  return { flags, positional };
}

export async function hash(args: string[], options?: HashCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");

  if (rest.includes("--help") || rest.includes("-h")) {
    log(USAGE);
    return;
  }

  const fail = (msg: string, field?: string): void => {
    if (json) {
      log(JSON.stringify(field ? { error: msg, field } : { error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = 1;
  };

  const mode = rest[0];
  if (!mode) {
    fail(`Missing mode. Expected one of: ${MODES.join(", ")}`);
    return;
  }

  const modeArgs = rest.slice(1);

  if (mode === "nonce") {
    const parsed = parseFlagMap(modeArgs, new Set(["--key"]));
    if ("error" in parsed) {
      fail(parsed.error);
      return;
    }
    const key = parsed.flags.get("--key") ?? parsed.positional[0];
    if (key === undefined) {
      fail("Missing idempotency key for nonce mode (pass <idempotency-key> or --key <value>)", "key");
      return;
    }
    const result = nonceFromIdempotencyKey(key).toString();
    if (json) {
      log(JSON.stringify({ mode: "nonce", idempotencyKey: key, nonce: result }));
    } else {
      log(result);
    }
    return;
  }

  if (mode === "pact-id") {
    const parsed = parseFlagMap(
      modeArgs,
      new Set(["--contract", "--buyer", "--seller", "--nonce", "--condition-hash"]),
    );
    if ("error" in parsed) {
      fail(parsed.error);
      return;
    }
    if (parsed.positional.length > 0) {
      fail(`Unexpected positional argument "${parsed.positional[0]}" for pact-id mode`);
      return;
    }

    const contract = parsed.flags.get("--contract");
    const buyer = parsed.flags.get("--buyer");
    const seller = parsed.flags.get("--seller");
    const nonceRaw = parsed.flags.get("--nonce");
    const condHashRaw = parsed.flags.get("--condition-hash");

    const contractErr = validateStellarAddress(contract, "--contract");
    if (contractErr) {
      fail(contractErr, "contract");
      return;
    }
    const buyerErr = validateStellarAddress(buyer, "--buyer");
    if (buyerErr) {
      fail(buyerErr, "buyer");
      return;
    }
    const sellerErr = validateStellarAddress(seller, "--seller");
    if (sellerErr) {
      fail(sellerErr, "seller");
      return;
    }

    if (!nonceRaw || !/^\d+$/.test(nonceRaw)) {
      fail(`Invalid --nonce "${nonceRaw ?? ""}": expected an unsigned 64-bit integer`, "nonce");
      return;
    }
    const nonceBig = BigInt(nonceRaw);
    if (nonceBig < 0n || nonceBig > U64_MAX) {
      fail(`Invalid --nonce "${nonceRaw}": value exceeds u64 max (${U64_MAX.toString()})`, "nonce");
      return;
    }

    const condCheck = validateHex64(condHashRaw, "--condition-hash");
    if ("error" in condCheck) {
      fail(condCheck.error, "condition-hash");
      return;
    }

    const id = pactId(contract!, buyer!, seller!, nonceBig, condCheck.value);
    if (json) {
      log(
        JSON.stringify({
          mode: "pact-id",
          contract: contract!,
          buyer: buyer!,
          seller: seller!,
          nonce: nonceBig.toString(),
          conditionHash: condCheck.value,
          pactId: id,
        }),
      );
    } else {
      log(id);
    }
    return;
  }

  if (mode === "condition") {
    const parsed = parseFlagMap(modeArgs, new Set(["--file"]));
    if ("error" in parsed) {
      fail(parsed.error);
      return;
    }

    const fileArg = parsed.flags.get("--file");
    const rawInput = fileArg ?? parsed.positional[0];
    if (!rawInput) {
      fail("Missing condition JSON or file path for condition mode", "condition");
      return;
    }

    let jsonText: string;
    const reader = options?.readFileImpl ?? ((p: string) => readFileSync(p, "utf8"));
    if (fileArg || (!rawInput.trim().startsWith("{") && existsSync(rawInput))) {
      try {
        jsonText = reader(rawInput);
      } catch (err) {
        fail(
          `Failed to read condition file "${rawInput}": ${err instanceof Error ? err.message : String(err)}`,
          "condition",
        );
        return;
      }
    } else {
      jsonText = rawInput;
    }

    let obj: unknown;
    try {
      obj = JSON.parse(jsonText);
    } catch (err) {
      fail(
        `Invalid condition JSON: ${err instanceof Error ? err.message : String(err)}`,
        "condition",
      );
      return;
    }

    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      fail("Invalid condition JSON: expected a JSON object", "condition");
      return;
    }

    const record = obj as Record<string, unknown>;
    const canonical = canonicalize(record);
    const digest = conditionHash(record);

    if (json) {
      log(JSON.stringify({ mode: "condition", conditionHash: digest, canonical }));
    } else {
      log(digest);
    }
    return;
  }

  if (mode === "delivery") {
    const parsed = parseFlagMap(modeArgs, new Set(["--pact-id", "--body-sha256"]));
    if ("error" in parsed) {
      fail(parsed.error);
      return;
    }
    if (parsed.positional.length > 0) {
      fail(`Unexpected positional argument "${parsed.positional[0]}" for delivery mode`);
      return;
    }

    const pactCheck = validateHex64(parsed.flags.get("--pact-id"), "--pact-id");
    if ("error" in pactCheck) {
      fail(pactCheck.error, "pact-id");
      return;
    }

    const bodyCheck = validateHex64(parsed.flags.get("--body-sha256"), "--body-sha256");
    if ("error" in bodyCheck) {
      fail(bodyCheck.error, "body-sha256");
      return;
    }

    const digestBytes = deliveryMessage(pactCheck.value, bodyCheck.value);
    const digestHex = Buffer.from(digestBytes).toString("hex");

    if (json) {
      log(
        JSON.stringify({
          mode: "delivery",
          pactId: pactCheck.value,
          bodySha256: bodyCheck.value,
          digest: digestHex,
        }),
      );
    } else {
      log(digestHex);
    }
    return;
  }

  fail(`Unknown hash mode "${mode}". Supported modes: ${MODES.join(", ")}`, "mode");
}
