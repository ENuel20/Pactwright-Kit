/**
 * `pactwright doctor` — checks network config, Soroban RPC, verifier health,
 * and optional account USDC trustline readiness in one pass.
 */
import { loadNetworkConfig, NetworkConfigError } from "@pactwright-kit/core";
import { Asset, StrKey } from "@stellar/stellar-base";

/** A diagnostic must not hang on the endpoint it is diagnosing. */
const REQUEST_TIMEOUT_MS = 10_000;

export type DoctorCheckName =
  | "network-config"
  | "soroban-rpc"
  | "verifier-health"
  | "usdc-trustline";

export type DoctorCheckStatus = "pass" | "fail" | "skip";

export type DoctorFailureKind =
  | "config"
  | "http"
  | "dns_or_network"
  | "invalid_response"
  | "missing_trustline"
  | "invalid_input";

export interface DoctorCheckResult {
  name: DoctorCheckName;
  status: DoctorCheckStatus;
  message: string;
  fix?: string;
  failureKind?: DoctorFailureKind;
  httpStatus?: number;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheckResult[];
}

export interface DoctorCommandOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  verifierUrl?: string;
  horizonUrl?: string;
  account?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeNetworkError(err: unknown): string {
  const errObj = err as { code?: unknown; cause?: { code?: unknown; message?: unknown }; message?: unknown } | null;
  const code =
    typeof errObj?.code === "string"
      ? errObj.code
      : typeof errObj?.cause?.code === "string"
        ? errObj.cause.code
        : undefined;
  const message = err instanceof Error ? err.message : String(err);
  return code && !message.includes(code) ? `${code}: ${message}` : message;
}

async function checkSorobanRpc(
  rpcUrl: string | undefined,
  doFetch: typeof fetch,
): Promise<DoctorCheckResult> {
  if (!rpcUrl || !isHttpUrl(rpcUrl)) {
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "config",
      message: "STELLAR_RPC_URL is missing or not a valid http(s) URL",
      fix: "Set STELLAR_RPC_URL to a reachable Soroban RPC endpoint (e.g. https://soroban-testnet.stellar.org).",
    };
  }

  let res: Response;
  try {
    res = await doFetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "dns_or_network",
      message: `DNS/network error reaching Soroban RPC at ${rpcUrl}: ${sanitizeNetworkError(err)}`,
      fix: "Verify DNS resolution, outbound network access, and STELLAR_RPC_URL.",
    };
  }

  if (!res.ok) {
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "http",
      httpStatus: res.status,
      message: `Soroban RPC at ${rpcUrl} returned HTTP ${res.status} ${res.statusText}`.trim(),
      fix: "Check Soroban RPC service health or switch STELLAR_RPC_URL to a healthy RPC endpoint.",
    };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "invalid_response",
      message: `Soroban RPC at ${rpcUrl} returned non-JSON response`,
      fix: "Confirm STELLAR_RPC_URL points to a Soroban JSON-RPC endpoint.",
    };
  }

  const parsed = body as {
    result?: { status?: unknown; latestLedger?: unknown };
    error?: { message?: unknown };
  } | null;

  if (parsed?.error) {
    const rpcMsg = typeof parsed.error.message === "string" ? parsed.error.message : "unknown RPC error";
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "invalid_response",
      message: `Soroban RPC getHealth returned error: ${rpcMsg}`,
      fix: "Ensure the configured RPC endpoint supports Soroban getHealth.",
    };
  }

  const status = parsed?.result?.status;
  if (status !== "healthy") {
    return {
      name: "soroban-rpc",
      status: "fail",
      failureKind: "invalid_response",
      message: `Soroban RPC getHealth status is ${JSON.stringify(status ?? "unknown")} (expected "healthy")`,
      fix: "Wait for the RPC node to sync or point STELLAR_RPC_URL at a healthy Soroban RPC node.",
    };
  }

  const ledgerInfo =
    typeof parsed?.result?.latestLedger === "number"
      ? ` (latestLedger=${parsed.result.latestLedger})`
      : "";
  return {
    name: "soroban-rpc",
    status: "pass",
    message: `Soroban RPC healthy at ${rpcUrl}${ledgerInfo}`,
  };
}

async function checkVerifierHealth(
  verifierUrl: string | undefined,
  doFetch: typeof fetch,
): Promise<DoctorCheckResult> {
  if (!verifierUrl) {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "config",
      message: "VERIFIER_URL is not set",
      fix: "Set VERIFIER_URL (or pass --verifier-url <url>) to your Pactwright verifier base URL.",
    };
  }
  if (!isHttpUrl(verifierUrl)) {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "config",
      message: `VERIFIER_URL is not a valid http(s) URL: ${verifierUrl}`,
      fix: "Provide a valid http:// or https:// URL for VERIFIER_URL.",
    };
  }

  const healthUrl = `${verifierUrl.replace(/\/$/, "")}/health`;
  let res: Response;
  try {
    res = await doFetch(healthUrl, { method: "GET", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "dns_or_network",
      message: `DNS/network failure reaching Verifier at ${healthUrl}: ${sanitizeNetworkError(err)}`,
      fix: "Check DNS, firewall rules, and that VERIFIER_URL points to a reachable verifier host.",
    };
  }

  if (!res.ok) {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "http",
      httpStatus: res.status,
      message: `Verifier at ${healthUrl} returned HTTP ${res.status} ${res.statusText}`.trim(),
      fix:
        res.status === 503
          ? "Verifier returned HTTP 503 Service Unavailable; check verifier readiness, database connectivity, and logs."
          : "Verify the verifier service is running and healthy at /health.",
    };
  }

  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "invalid_response",
      message: `Verifier at ${healthUrl} returned non-JSON health response`,
      fix: "Confirm VERIFIER_URL points to a Pactwright verifier service.",
    };
  }

  const payload = data as { ok?: unknown; status?: unknown } | null;
  if (payload && payload.ok === false) {
    return {
      name: "verifier-health",
      status: "fail",
      failureKind: "invalid_response",
      message: `Verifier at ${healthUrl} reported ok=false`,
      fix: "Inspect verifier health response and service logs.",
    };
  }

  return {
    name: "verifier-health",
    status: "pass",
    message: `Verifier healthy at ${healthUrl}`,
  };
}

async function checkUsdcTrustline(
  account: string | undefined,
  network: "testnet" | "pubnet" | undefined,
  horizonUrlOverride: string | undefined,
  doFetch: typeof fetch,
  configured?: { usdcSacId: string; networkPassphrase: string },
): Promise<DoctorCheckResult> {
  if (!account) {
    return {
      name: "usdc-trustline",
      status: "skip",
      message: "Skipped (no account provided; pass --account <G...> or set SELLER_ADDRESS / AGENT_ADDRESS)",
    };
  }

  if (!StrKey.isValidEd25519PublicKey(account)) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "invalid_input",
      message: "Account is not a valid Stellar G... public key",
      fix: "Provide a valid Stellar public key starting with 'G' (never pass a secret key starting with 'S').",
    };
  }

  if (horizonUrlOverride && !isHttpUrl(horizonUrlOverride)) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "config",
      message: `STELLAR_HORIZON_URL is not a valid http(s) URL: ${horizonUrlOverride}`,
      fix: "Provide a valid http:// or https:// Horizon URL.",
    };
  }

  const horizonBase = (
    horizonUrlOverride ||
    (network === "pubnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org")
  ).replace(/\/$/, "");
  const accountUrl = `${horizonBase}/accounts/${account}`;

  let res: Response;
  try {
    res = await doFetch(accountUrl, { method: "GET", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "dns_or_network",
      message: `DNS/network error reaching Horizon at ${accountUrl}: ${sanitizeNetworkError(err)}`,
      fix: "Check DNS, network connectivity, and STELLAR_HORIZON_URL.",
    };
  }

  if (res.status === 404) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "http",
      httpStatus: 404,
      message: `Account ${account} was not found on Horizon (HTTP 404)`,
      fix: "Fund the account on Stellar and add a USDC trustline.",
    };
  }

  if (!res.ok) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "http",
      httpStatus: res.status,
      message: `Horizon returned HTTP ${res.status} ${res.statusText} checking ${account}`.trim(),
      fix: "Retry once Horizon is healthy or configure STELLAR_HORIZON_URL.",
    };
  }

  let data: { balances?: Array<{ asset_type?: string; asset_code?: string; asset_issuer?: string; balance?: string }> };
  try {
    data = (await res.json()) as { balances?: Array<{ asset_type?: string; asset_code?: string; asset_issuer?: string; balance?: string }> };
  } catch {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "invalid_response",
      message: `Horizon returned non-JSON account payload for ${account}`,
      fix: "Confirm STELLAR_HORIZON_URL points to a Stellar Horizon API.",
    };
  }

  if (!Array.isArray(data?.balances)) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "invalid_response",
      message: `Horizon account payload for ${account} is missing balances`,
      fix: "Confirm STELLAR_HORIZON_URL points to a valid Horizon endpoint.",
    };
  }

  // Anyone can issue an asset called USDC, so match the issuer through the configured token contract.
  const named = data.balances.filter((b) => b.asset_code === "USDC");
  const usdc = configured ? named.find((b) => isConfiguredUsdc(b.asset_issuer, configured)) : named[0];
  if (!usdc && named.length > 0) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "missing_trustline",
      message: `Account ${account} trusts an asset named USDC, but not the one behind USDC_SAC_ID`,
      fix: "Add a trustline to the USDC issuer that matches USDC_SAC_ID.",
    };
  }
  if (!usdc) {
    return {
      name: "usdc-trustline",
      status: "fail",
      failureKind: "missing_trustline",
      message: `Account ${account} does not have a USDC trustline`,
      fix: "Submit a Stellar ChangeTrust operation for USDC (or run `pactwright agent-create` on testnet).",
    };
  }

  const balanceNote = typeof usdc.balance === "string" ? ` (balance=${usdc.balance})` : "";
  return {
    name: "usdc-trustline",
    status: "pass",
    message: `Account ${account} has a USDC trustline${balanceNote}${configured ? "" : " (issuer not checked: network config is incomplete)"}`,
  };
}

function isConfiguredUsdc(issuer: string | undefined, configured: { usdcSacId: string; networkPassphrase: string }): boolean {
  if (!issuer || !StrKey.isValidEd25519PublicKey(issuer)) return false;
  return new Asset("USDC", issuer).contractId(configured.networkPassphrase) === configured.usdcSacId;
}

/** Runs all doctor checks without side effects and returns a structured report. */
export async function runDoctor(options?: DoctorCommandOptions): Promise<DoctorReport> {
  const env = options?.env ?? process.env;
  const doFetch = options?.fetchImpl ?? globalThis.fetch;

  const checks: DoctorCheckResult[] = [];
  let resolvedNetwork: "testnet" | "pubnet" | undefined;
  let configured: { usdcSacId: string; networkPassphrase: string } | undefined;
  let resolvedRpcUrl = env.STELLAR_RPC_URL?.trim() || undefined;

  // 1. Network config completeness
  try {
    const net = loadNetworkConfig(env);
    resolvedNetwork = net.network;
    resolvedRpcUrl = net.rpcUrl;
    configured = { usdcSacId: net.usdcSacId, networkPassphrase: net.networkPassphrase };
    checks.push({
      name: "network-config",
      status: "pass",
      message: `Network config valid (${net.network}, rpc=${net.rpcUrl}, facilitator=${net.facilitatorUrl})`,
    });
  } catch (err) {
    const problems =
      err instanceof NetworkConfigError
        ? err.problems
        : [err instanceof Error ? err.message : String(err)];
    if (env.STELLAR_NETWORK === "testnet" || env.STELLAR_NETWORK === "pubnet") {
      resolvedNetwork = env.STELLAR_NETWORK;
    }
    checks.push({
      name: "network-config",
      status: "fail",
      failureKind: "config",
      message: `Incomplete or invalid network config: ${problems.join("; ")}`,
      fix: "Set STELLAR_NETWORK, STELLAR_NETWORK_PASSPHRASE, STELLAR_RPC_URL, USDC_SAC_ID, RECEIPT_ANCHOR_ID, and FACILITATOR_URL (see .env.example).",
    });
  }

  // 2. Soroban RPC getHealth
  checks.push(await checkSorobanRpc(resolvedRpcUrl, doFetch));

  // 3. Verifier GET /health
  const verifierUrl = options?.verifierUrl?.trim() || env.VERIFIER_URL?.trim() || undefined;
  checks.push(await checkVerifierHealth(verifierUrl, doFetch));

  // 4. Optional account USDC trustline check
  const account =
    options?.account?.trim() ||
    env.SELLER_ADDRESS?.trim() ||
    env.AGENT_ADDRESS?.trim() ||
    undefined;
  const horizonUrl = options?.horizonUrl?.trim() || env.STELLAR_HORIZON_URL?.trim() || undefined;
  checks.push(await checkUsdcTrustline(account, resolvedNetwork, horizonUrl, doFetch, configured));

  const ok = checks.every((c) => c.status !== "fail");
  return { ok, checks };
}

interface ParsedDoctorArgs {
  help: boolean;
  json: boolean;
  account?: string;
  verifierUrl?: string;
  horizonUrl?: string;
  error?: string;
}

function parseDoctorArgs(args: string[]): ParsedDoctorArgs {
  const parsed: ParsedDoctorArgs = { help: false, json: false };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--account" || arg === "--verifier-url" || arg === "--horizon-url") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        return { ...parsed, error: `missing value for ${arg}` };
      }
      i++;
      if (arg === "--account") parsed.account = value;
      if (arg === "--verifier-url") parsed.verifierUrl = value;
      if (arg === "--horizon-url") parsed.horizonUrl = value;
    } else {
      return { ...parsed, error: `unknown argument: ${arg}` };
    }
  }

  return parsed;
}

export async function doctor(args: string[], options?: DoctorCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  const parsed = parseDoctorArgs(args);

  if (parsed.help) {
    log(`usage: pactwright doctor [--account <G...>] [--verifier-url <url>] [--horizon-url <url>] [--json]

Checks network config completeness, Soroban RPC getHealth, Verifier GET /health,
and optional account USDC trustline readiness in one pass.

Options:
  --account <G...>      Optional Stellar public key to check for a USDC trustline
  --verifier-url <url>  Override VERIFIER_URL
  --horizon-url <url>   Override STELLAR_HORIZON_URL
  --json                Print a single JSON report to stdout
  --help, -h            Show this help message`);
    return;
  }

  if (parsed.error) {
    if (parsed.json) {
      log(JSON.stringify({ ok: false, error: parsed.error }));
    } else {
      errorLog(`usage error: ${parsed.error}`);
    }
    process.exitCode = 2;
    return;
  }

  const report = await runDoctor({
    ...options,
    ...(parsed.account ? { account: parsed.account } : {}),
    ...(parsed.verifierUrl ? { verifierUrl: parsed.verifierUrl } : {}),
    ...(parsed.horizonUrl ? { horizonUrl: parsed.horizonUrl } : {}),
  });

  if (parsed.json) {
    log(JSON.stringify(report));
  } else {
    for (const check of report.checks) {
      const tag = check.status === "pass" ? "PASS" : check.status === "skip" ? "SKIP" : "FAIL";
      log(`[${tag}] ${check.name}: ${check.message}`);
      if (check.fix) {
        log(`       fix: ${check.fix}`);
      }
    }
    log(report.ok ? "Doctor check passed." : "Doctor check failed.");
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}
