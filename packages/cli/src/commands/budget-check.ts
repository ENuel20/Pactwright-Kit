/**
 * `pactwright budget-check <agent-address>`: show an agent account's XLM and USDC balances
 * (ROADMAP K-35, issue #270).
 *
 * An agent's Stellar USDC balance is its spending ceiling (ARCHITECTURE_ESSENTIALS §9).
 * Balances are formatted only through `@pactwright-kit/core` amounts and the Horizon client
 * is injectable, so tests make no network calls.
 */
import { StrKey } from "@stellar/stellar-sdk";
import { fromStroops, toStroops } from "@pactwright-kit/core";

const DEFAULT_HORIZON_URLS: Record<BudgetNetwork, string> = {
  testnet: "https://horizon-testnet.stellar.org",
  pubnet: "https://horizon.stellar.org",
};

export type BudgetNetwork = "testnet" | "pubnet";

export interface HorizonBalance {
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
}

export interface HorizonAccount {
  balances: HorizonBalance[];
}

export interface BudgetCheckHorizonClient {
  /** Returns the account, or null when the account does not exist on the network. */
  loadAccount(address: string): Promise<HorizonAccount | null>;
}

export interface BudgetCheckOptions {
  /** Injectable Horizon client. Nothing touches the network when supplied. */
  horizon?: BudgetCheckHorizonClient;
  fetchImpl?: typeof fetch;
  horizonUrl?: string;
  env?: NodeJS.ProcessEnv;
  network?: string;
  usdcIssuer?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface BudgetCheckResult {
  address: string;
  funded: boolean;
  xlm: string;
  usdc: string;
  trustline: boolean;
  warning?: string;
}

interface ParsedArgs {
  address: string;
  warnUsdc?: string;
  horizonUrl?: string;
  network: BudgetNetwork;
  json: boolean;
  help: boolean;
}

const USAGE = `usage: pactwright budget-check <agent-address> [options]

Shows an agent account's XLM fee reserve and USDC balance.

Options:
  --warn-usdc <amount>   Warn when the USDC balance is below this amount
  --network <name>       testnet or pubnet (default: STELLAR_NETWORK, then testnet)
  --horizon-url <url>    Horizon URL (default: HORIZON_URL, then the network's Horizon)
  --json                 Print a single JSON object to stdout
  --help, -h             Show this help message`;

function parseArgs(args: string[], env: NodeJS.ProcessEnv, options: BudgetCheckOptions): ParsedArgs | string {
  const positional: string[] = [];
  let warnUsdc: string | undefined;
  let horizonUrl: string | undefined;
  let networkValue = options.network ?? env.STELLAR_NETWORK ?? "testnet";
  let json = false;
  let help = false;
  let afterTerminator = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (afterTerminator) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterTerminator = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--warn-usdc") {
      const value = args[i + 1];
      if (value === undefined) return `${arg} needs a value`;
      warnUsdc = value;
      i++;
    } else if (arg === "--network") {
      const value = args[i + 1];
      if (value === undefined) return `${arg} needs a value`;
      networkValue = value;
      i++;
    } else if (arg === "--horizon-url") {
      const value = args[i + 1];
      if (value === undefined) return `${arg} needs a value`;
      horizonUrl = value;
      i++;
    } else if (arg.startsWith("--")) {
      return `unknown option ${arg}`;
    } else {
      positional.push(arg);
    }
  }

  if (help) return { address: "", network: "testnet", json, help: true };

  if (networkValue !== "testnet" && networkValue !== "pubnet") {
    return `--network must be "testnet" or "pubnet", got ${JSON.stringify(networkValue)}`;
  }
  const network = networkValue;

  if (warnUsdc !== undefined) {
    try {
      toStroops(warnUsdc);
    } catch {
      return `--warn-usdc must be a USDC amount like 5 or 5.00, not ${JSON.stringify(warnUsdc)}`;
    }
  }

  const resolvedHorizonUrl = horizonUrl ?? options.horizonUrl ?? env.HORIZON_URL ?? DEFAULT_HORIZON_URLS[network];
  if (horizonUrl !== undefined || options.horizonUrl !== undefined || env.HORIZON_URL !== undefined) {
    try {
      const parsed = new URL(resolvedHorizonUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return "--horizon-url must be an http(s) URL";
      }
    } catch {
      return `--horizon-url must be an http(s) URL, got ${JSON.stringify(resolvedHorizonUrl)}`;
    }
  }

  if (positional.length > 1) return "expected exactly one agent address";
  const address = positional[0];
  if (address === undefined || address.length === 0) {
    return "an agent address is required";
  }
  if (!StrKey.isValidEd25519PublicKey(address)) {
    return `invalid Stellar address ${JSON.stringify(address)}`;
  }

  return {
    address,
    ...(warnUsdc !== undefined ? { warnUsdc } : {}),
    ...(resolvedHorizonUrl ? { horizonUrl: resolvedHorizonUrl } : {}),
    network,
    json,
    help: false,
  };
}

function isNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { name?: unknown; status?: unknown; response?: { status?: unknown } };
  return record.name === "NotFoundError" || record.status === 404 || record.response?.status === 404;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* "/" */) end -= 1;
  return value.slice(0, end);
}

function defaultHorizonClient(horizonUrl: string, fetchImpl: typeof fetch): BudgetCheckHorizonClient {
  return {
    async loadAccount(address) {
      const url = `${trimTrailingSlashes(horizonUrl)}/accounts/${encodeURIComponent(address)}`;
      const response = await fetchImpl(url, { headers: { accept: "application/json" } });
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`Horizon answered HTTP ${response.status} for ${address}`);
      }
      const data = (await response.json()) as unknown;
      if (data === null || typeof data !== "object" || !Array.isArray((data as { balances?: unknown }).balances)) {
        throw new Error("Horizon account response has no balances array");
      }
      return data as HorizonAccount;
    },
  };
}

function parseBalance(raw: unknown, label: string): bigint {
  if (typeof raw !== "string") {
    throw new Error(`Horizon returned an invalid ${label} balance`);
  }
  try {
    return toStroops(raw);
  } catch {
    throw new Error(`Horizon returned an invalid ${label} balance ${JSON.stringify(raw)}`);
  }
}

/** Builds the balance result from a Horizon account response. Null means the account is unfunded. */
export function summarizeBalances(
  address: string,
  account: HorizonAccount | null,
  usdcIssuer?: string,
): BudgetCheckResult {
  if (account === null) {
    return { address, funded: false, xlm: "0", usdc: "0", trustline: false };
  }
  if (!Array.isArray(account.balances)) {
    throw new Error("Horizon account response has no balances array");
  }
  const native = account.balances.find((balance) => balance.asset_type === "native");
  if (!native) {
    throw new Error("Horizon account response has no native XLM balance");
  }
  const xlmStroops = parseBalance(native.balance, "XLM");
  const usdcEntries = account.balances.filter((balance) => {
    if (balance.asset_type === "native") return false;
    if (balance.asset_code !== "USDC") return false;
    if (usdcIssuer && balance.asset_issuer !== usdcIssuer) return false;
    return true;
  });
  let usdcStroops = 0n;
  for (const entry of usdcEntries) {
    usdcStroops += parseBalance(entry.balance, "USDC");
  }
  return {
    address,
    funded: true,
    xlm: fromStroops(xlmStroops),
    usdc: fromStroops(usdcStroops),
    trustline: usdcEntries.length > 0,
  };
}

export async function budgetCheck(args: string[], options: BudgetCheckOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  const warnLog = options.warn ?? console.warn;
  const env = options.env ?? process.env;

  const parsed = parseArgs(args, env, options);
  if (typeof parsed === "string") {
    errorLog(`${parsed}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    log(USAGE);
    return;
  }

  const client =
    options.horizon ??
    defaultHorizonClient(parsed.horizonUrl ?? DEFAULT_HORIZON_URLS[parsed.network], options.fetchImpl ?? globalThis.fetch);

  let account: HorizonAccount | null;
  try {
    account = await client.loadAccount(parsed.address);
  } catch (err) {
    if (isNotFound(err)) {
      account = null;
    } else {
      errorLog(`Could not read account ${parsed.address}: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
      return;
    }
  }

  let result: BudgetCheckResult;
  try {
    result = summarizeBalances(parsed.address, account, options.usdcIssuer);
  } catch (err) {
    errorLog(`Could not read balances for ${parsed.address}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.warnUsdc !== undefined && toStroops(result.usdc) < toStroops(parsed.warnUsdc)) {
    result.warning = `USDC balance ${result.usdc} is below --warn-usdc ${parsed.warnUsdc}`;
  }

  if (parsed.json) {
    log(JSON.stringify(result));
  } else {
    log(`Account:   ${result.address}`);
    log(`Funded:    ${result.funded ? "yes" : "no"}`);
    log(`XLM:       ${result.xlm}`);
    log(`USDC:      ${result.usdc}`);
    log(`Trustline: ${result.trustline ? "yes" : "no"}`);
  }
  if (result.warning) warnLog(`Warning: ${result.warning}`);
}
