/**
 * `pactwright config-check <file> --profile seller|verifier|agent`: validate a `.env` file offline
 * before deploying (kit#261). The file is parsed as text, never executed, and no value is ever
 * printed: problems name the key only, so secrets cannot leak into logs.
 */
import { readFile } from "node:fs/promises";
import { StrKey } from "@stellar/stellar-base";
import { NetworkConfigError, loadNetworkConfig } from "@pactwright-kit/core";

export type ConfigProfile = "seller" | "verifier" | "agent";
const PROFILES: readonly ConfigProfile[] = ["seller", "verifier", "agent"];

export interface ConfigCheckCommandOptions {
  readFileImpl?: (path: string) => Promise<string>;
  log?: (msg: string) => void;
}

const USAGE = "usage: pactwright config-check <file> --profile seller|verifier|agent [--json]";

/** Parses `KEY=VALUE` lines. Supports `export`, quotes and ` # comments`; expands nothing. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith("export") && /^export\s/.test(key)) key = key.slice("export".length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.indexOf(quote, 1) > 0) {
      value = value.slice(1, value.indexOf(quote, 1));
    } else {
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    env[key] = value;
  }
  return env;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/** Returns every problem found; an empty list means the file is valid for the profile. */
export function checkConfig(env: Record<string, string>, profile: ConfigProfile): string[] {
  const problems: string[] = [];
  try {
    loadNetworkConfig(env);
  } catch (err) {
    if (err instanceof NetworkConfigError) problems.push(...err.problems);
    else throw err;
  }

  const network = env.STELLAR_NETWORK?.trim();
  const rpc = env.STELLAR_RPC_URL?.trim().toLowerCase() ?? "";
  if (network === "pubnet" && /testnet|futurenet/.test(rpc)) {
    problems.push("STELLAR_RPC_URL points at testnet but STELLAR_NETWORK=pubnet");
  }
  if (network === "testnet" && /mainnet|pubnet/.test(rpc)) {
    problems.push("STELLAR_RPC_URL points at pubnet but STELLAR_NETWORK=testnet");
  }

  const has = (name: string) => Boolean(env[name]?.trim());
  const required = (name: string) => {
    if (!has(name)) problems.push(`${name} is not set`);
  };
  const secret = (name: string) => {
    if (has(name) && !StrKey.isValidEd25519SecretSeed(env[name]!.trim())) {
      problems.push(`${name} is not a valid Stellar secret key (value: ***)`);
    }
  };
  const url = (name: string) => {
    if (has(name) && !isHttpUrl(env[name]!.trim())) problems.push(`${name} is not an http(s) URL`);
  };

  if (profile === "seller") {
    required("SELLER_DELIVERY_KEY");
    required("SELLER_REFUND_VAULT_ID");
    if (has("SELLER_REFUND_VAULT_ID") && !StrKey.isValidContract(env.SELLER_REFUND_VAULT_ID!.trim())) {
      problems.push("SELLER_REFUND_VAULT_ID is not a contract address");
    }
    if (!has("KMS_KEY_ID") && !has("SELLER_SECRET_KEY")) problems.push("one of KMS_KEY_ID or SELLER_SECRET_KEY must be set");
    secret("SELLER_SECRET_KEY");
    if (network === "pubnet" && has("SELLER_SECRET_KEY")) {
      problems.push("SELLER_SECRET_KEY is development only; use KMS_KEY_ID on pubnet");
    }
    if (env.KMS_KEY_ID?.trim().startsWith("vault:")) {
      required("VAULT_ADDR");
      required("VAULT_TOKEN");
      url("VAULT_ADDR");
    }
  } else if (profile === "verifier") {
    for (const name of ["VERIFIER_SECRET_KEY", "VERIFIER_PROVIDER", "VERIFIER_MODEL", "VERIFIER_LLM_API_KEY", "EVIDENCE_BUCKET_URL"]) {
      required(name);
    }
    secret("VERIFIER_SECRET_KEY");
    for (const name of ["EVIDENCE_BUCKET_URL", "VERIFIER_PUBLIC_URL", "LLM_BASE_URL"]) url(name);
  } else {
    required("AGENT_SECRET_KEY");
    secret("AGENT_SECRET_KEY");
    secret("SPONSOR_SECRET_KEY");
    if (network === "pubnet" && has("AGENT_SECRET_KEY")) {
      problems.push("AGENT_SECRET_KEY is testnet only; use a KMS reference on pubnet");
    }
  }
  return problems;
}

export async function configCheck(args: string[], options?: ConfigCheckCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  if (args.includes("--help") || args.includes("-h")) {
    log(`${USAGE}

Checks required keys, Stellar key formats, URLs and network consistency without printing any value.`);
    return;
  }
  const json = args.includes("--json");
  const p = args.indexOf("--profile");
  const profile = p === -1 ? undefined : args[p + 1];
  const file = args.find((a, i) => !a.startsWith("--") && i !== p + 1);
  if (!file || !profile) throw new Error(USAGE);
  if (!PROFILES.includes(profile as ConfigProfile)) {
    throw new Error(`unknown profile ${JSON.stringify(profile)}: expected ${PROFILES.join(", ")}`);
  }

  const read = options?.readFileImpl ?? ((path: string) => readFile(path, "utf8"));
  const problems = checkConfig(parseEnv(await read(file)), profile as ConfigProfile);

  if (json && problems.length === 0) log(JSON.stringify({ file, profile, ok: true, problems }));
  else if (problems.length === 0) log(`${file}: valid ${profile} configuration`);
  if (problems.length > 0) {
    throw new Error(`${file}: ${problems.length} problem(s) for profile ${profile}:\n- ${problems.join("\n- ")}`);
  }
}
