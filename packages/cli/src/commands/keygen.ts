/** Generate Stellar Ed25519 keypairs in StrKey and raw 32-byte hex formats. */
import { writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";

export const MAX_KEYGEN_COUNT = 10;

export type KeygenFormat = "env" | "json";

export interface GeneratedKeypair {
  publicKey: string;
  secretKey: string;
  publicKeyHex: string;
  secretKeyHex: string;
}

export interface KeygenCommandOptions {
  generateKeypair?: () => Keypair;
  writeFileImpl?: (
    path: string,
    data: string,
    options: { encoding: "utf8"; mode: number },
  ) => void;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

function serializeKeypair(kp: Keypair): GeneratedKeypair {
  return {
    publicKey: kp.publicKey(),
    secretKey: kp.secret(),
    publicKeyHex: Buffer.from(kp.rawPublicKey()).toString("hex"),
    secretKeyHex: Buffer.from(kp.rawSecretKey()).toString("hex"),
  };
}

function formatKeypairs(keypairs: GeneratedKeypair[], format: KeygenFormat): string {
  if (format === "json") {
    return keypairs.length === 1
      ? JSON.stringify(keypairs[0])
      : JSON.stringify({ keypairs });
  }
  if (keypairs.length === 1) {
    const kp = keypairs[0]!;
    return [
      `STELLAR_PUBLIC_KEY=${kp.publicKey}`,
      `STELLAR_SECRET_KEY=${kp.secretKey}`,
      `ED25519_PUBLIC_KEY_HEX=${kp.publicKeyHex}`,
      `ED25519_SECRET_KEY_HEX=${kp.secretKeyHex}`,
    ].join("\n");
  }
  return keypairs
    .map((kp, i) => {
      const idx = i + 1;
      return [
        `KEYPAIR_${idx}_PUBLIC_KEY=${kp.publicKey}`,
        `KEYPAIR_${idx}_SECRET_KEY=${kp.secretKey}`,
        `KEYPAIR_${idx}_PUBLIC_KEY_HEX=${kp.publicKeyHex}`,
        `KEYPAIR_${idx}_SECRET_KEY_HEX=${kp.secretKeyHex}`,
      ].join("\n");
    })
    .join("\n");
}

function parseCount(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_KEYGEN_COUNT) return null;
  return n;
}

export async function keygen(args: string[], options?: KeygenCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  if (args.includes("--help") || args.includes("-h")) {
    log(`usage: pactwright keygen [--format env|json] [--count 1..${MAX_KEYGEN_COUNT}] [--out <path>]

Generate Stellar Ed25519 keypairs in StrKey (G.../S...) and 32-byte hex formats.

Options:
  --format <env|json>  Output format (default: env)
  --count <n>          Number of keypairs to generate, 1..${MAX_KEYGEN_COUNT} (default: 1)
  --out <path>         Write keys to a file with mode 0600 instead of stdout
  --help, -h           Show this help message`);
    return;
  }

  let format: KeygenFormat = "env";
  let count = 1;
  let outPath: string | undefined;

  const fail = (msg: string, exitCode: number): void => {
    if (format === "json") {
      log(JSON.stringify({ error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--format") {
      const next = args[++i];
      if (next !== "env" && next !== "json") {
        fail(`invalid --format value "${next ?? ""}": expected "env" or "json"`, 2);
        return;
      }
      format = next;
    } else if (arg.startsWith("--format=")) {
      const val = arg.slice("--format=".length);
      if (val !== "env" && val !== "json") {
        fail(`invalid --format value "${val}": expected "env" or "json"`, 2);
        return;
      }
      format = val;
    } else if (arg === "--json") {
      format = "json";
    } else if (arg === "--count") {
      const next = args[++i];
      const parsed = next !== undefined ? parseCount(next) : null;
      if (parsed === null) {
        fail(`invalid --count value "${next ?? ""}": expected an integer from 1 to ${MAX_KEYGEN_COUNT}`, 2);
        return;
      }
      count = parsed;
    } else if (arg.startsWith("--count=")) {
      const val = arg.slice("--count=".length);
      const parsed = parseCount(val);
      if (parsed === null) {
        fail(`invalid --count value "${val}": expected an integer from 1 to ${MAX_KEYGEN_COUNT}`, 2);
        return;
      }
      count = parsed;
    } else if (arg === "--out") {
      const next = args[++i];
      if (!next || next.startsWith("--")) {
        fail("missing file path for --out", 2);
        return;
      }
      outPath = next;
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) {
        fail("missing file path for --out", 2);
        return;
      }
      outPath = val;
    } else {
      fail(`unknown argument: ${arg}`, 2);
      return;
    }
  }

  const gen = options?.generateKeypair ?? (() => Keypair.random());
  const keypairs: GeneratedKeypair[] = [];
  for (let i = 0; i < count; i++) {
    keypairs.push(serializeKeypair(gen()));
  }

  const rendered = formatKeypairs(keypairs, format);

  if (outPath !== undefined) {
    const writer =
      options?.writeFileImpl ??
      ((p: string, data: string, opts: { encoding: "utf8"; mode: number }) =>
        writeFileSync(p, data, opts));
    try {
      writer(outPath, rendered + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      fail(`Failed to write keypairs to ${outPath}: ${err instanceof Error ? err.message : String(err)}`, 1);
      return;
    }
    if (format === "json") {
      log(JSON.stringify({ written: outPath, count, mode: "0600" }));
    } else {
      log(`Wrote ${count} keypair${count === 1 ? "" : "s"} to ${outPath} (mode 0600)`);
    }
    return;
  }

  log(rendered);
}
