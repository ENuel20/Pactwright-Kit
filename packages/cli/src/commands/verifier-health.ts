/** Probe a verifier's GET /health endpoint, report verdict counters and error rate. */

export const DEFAULT_MAX_ERROR_RATE = 0.05;

export interface VerifierHealthCommandOptions {
  fetchImpl?: typeof fetch;
  verifierUrl?: string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface VerifierHealthReport {
  url: string;
  ok: true;
  uptimeSeconds: number | null;
  verdictRequests: number;
  verdictFailures: number;
  errorRate: number;
  maxErrorRate: number;
  healthy: boolean;
  verifier: string | null;
  provider: string | null;
  model: string | null;
  store: string | null;
  commit: string | null;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

function buildHealthUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const trimmed = trimTrailingSlashes(parsed.href);
  return trimmed.endsWith("/health") ? trimmed : `${trimmed}/health`;
}

function parseMaxErrorRate(raw: string): number | null {
  if (!/^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return n;
}

function extractUptimeSeconds(body: Record<string, unknown>): number | null {
  for (const key of ["uptimeSeconds", "uptimeSec", "uptime"]) {
    const val = body[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  }
  return null;
}

function isNonNegInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 0;
}

export async function verifierHealth(
  args: string[],
  options?: VerifierHealthCommandOptions,
): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  if (args.includes("--help") || args.includes("-h")) {
    log(`usage: pactwright verifier-health [url] [--max-error-rate <0..1>] [--json]

Probe a verifier deployment's GET /health endpoint and verify its verdict error rate.

Options:
  --max-error-rate <n>  Maximum allowed failure rate between 0 and 1 (default: ${DEFAULT_MAX_ERROR_RATE})
  --json                Print a single JSON object to stdout
  --help, -h            Show this help message

Exit codes:
  0  Verifier is healthy and error rate <= --max-error-rate
  1  Verifier is unreachable, returned non-2xx, or returned an invalid payload
  2  Usage error or error rate strictly exceeds --max-error-rate`);
    return;
  }

  let json = false;
  let maxErrorRate = DEFAULT_MAX_ERROR_RATE;
  const positional: string[] = [];

  const fail = (msg: string, exitCode: number, extra?: Record<string, unknown>): void => {
    if (json) {
      log(JSON.stringify({ ok: false, error: msg, ...extra }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--max-error-rate") {
      const next = args[++i];
      const parsed = next !== undefined ? parseMaxErrorRate(next) : null;
      if (parsed === null) {
        fail(`invalid --max-error-rate value "${next ?? ""}": expected a number between 0 and 1`, 2);
        return;
      }
      maxErrorRate = parsed;
    } else if (arg.startsWith("--max-error-rate=")) {
      const val = arg.slice("--max-error-rate=".length);
      const parsed = parseMaxErrorRate(val);
      if (parsed === null) {
        fail(`invalid --max-error-rate value "${val}": expected a number between 0 and 1`, 2);
        return;
      }
      maxErrorRate = parsed;
    } else if (arg.startsWith("-")) {
      fail(`unknown option: ${arg}`, 2);
      return;
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 1) {
    fail("usage: pactwright verifier-health [url] [--max-error-rate <0..1>] [--json]", 2);
    return;
  }

  const rawUrl = positional[0] ?? options?.verifierUrl ?? process.env.VERIFIER_URL;
  if (!rawUrl) {
    fail("verifier URL is required (pass <url> or set VERIFIER_URL)", 2);
    return;
  }

  const healthUrl = buildHealthUrl(rawUrl);
  if (!healthUrl) {
    fail(`invalid verifier URL "${rawUrl}": expected an http:// or https:// URL`, 2);
    return;
  }

  const doFetch = options?.fetchImpl ?? globalThis.fetch;

  let res: Response;
  try {
    res = await doFetch(healthUrl, { method: "GET" });
  } catch (err) {
    fail(
      `Failed to reach verifier at ${healthUrl}: ${err instanceof Error ? err.message : String(err)}`,
      1,
      { url: healthUrl },
    );
    return;
  }

  if (!res.ok) {
    fail(`Verifier health check failed at ${healthUrl}: HTTP ${res.status}`, 1, {
      url: healthUrl,
      status: res.status,
    });
    return;
  }

  let parsedBody: unknown;
  try {
    parsedBody = await res.json();
  } catch (err) {
    fail(
      `Verifier at ${healthUrl} returned non-JSON body: ${err instanceof Error ? err.message : String(err)}`,
      1,
      { url: healthUrl },
    );
    return;
  }

  if (typeof parsedBody !== "object" || parsedBody === null || Array.isArray(parsedBody)) {
    fail(`Verifier at ${healthUrl} returned invalid health payload: expected a JSON object`, 1, {
      url: healthUrl,
    });
    return;
  }

  const body = parsedBody as Record<string, unknown>;
  if (body.ok !== true) {
    fail(`Verifier at ${healthUrl} reported unhealthy status (ok=${String(body.ok)})`, 1, {
      url: healthUrl,
    });
    return;
  }

  if (!isNonNegInt(body.verdictRequests) || !isNonNegInt(body.verdictFailures)) {
    fail(
      `Verifier at ${healthUrl} omitted valid integer verdictRequests/verdictFailures counters`,
      1,
      { url: healthUrl },
    );
    return;
  }

  const verdictRequests = body.verdictRequests;
  const verdictFailures = body.verdictFailures;
  if (verdictFailures > verdictRequests) {
    fail(
      `Verifier at ${healthUrl} reported verdictFailures (${verdictFailures}) > verdictRequests (${verdictRequests})`,
      1,
      { url: healthUrl },
    );
    return;
  }

  const errorRate = verdictRequests === 0 ? 0 : verdictFailures / verdictRequests;
  const healthy = errorRate <= maxErrorRate;
  const uptimeSeconds = extractUptimeSeconds(body);

  const report: VerifierHealthReport = {
    url: healthUrl,
    ok: true,
    uptimeSeconds,
    verdictRequests,
    verdictFailures,
    errorRate,
    maxErrorRate,
    healthy,
    verifier: typeof body.verifier === "string" ? body.verifier : null,
    provider: typeof body.provider === "string" ? body.provider : null,
    model: typeof body.model === "string" ? body.model : null,
    store: typeof body.store === "string" ? body.store : null,
    commit: typeof body.commit === "string" ? body.commit : null,
  };

  if (json) {
    log(JSON.stringify(report));
  } else {
    log(`Verifier:   ${healthUrl}`);
    log(`Status:     ${healthy ? "healthy" : "degraded"}`);
    log(`Uptime:     ${uptimeSeconds === null ? "n/a" : `${uptimeSeconds}s`}`);
    log(`Verdicts:   ${verdictRequests} total, ${verdictFailures} failed`);
    log(`Error rate: ${(errorRate * 100).toFixed(2)}% (threshold <= ${(maxErrorRate * 100).toFixed(2)}%)`);
  }

  if (!healthy) {
    if (!json) {
      errorLog(
        `Error rate ${(errorRate * 100).toFixed(2)}% exceeds max allowed ${(maxErrorRate * 100).toFixed(2)}%`,
      );
    }
    process.exitCode = 2;
  }
}
