/** Read-only 402 paywall inspector validating accepts[].extra.pactwright v2 schema. */
import { fromStroops, PactwrightExtraSchema, type PactwrightExtra } from "@pactwright-kit/core";

export interface Simulate402CommandOptions {
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface Simulate402OfferReport {
  index: number;
  scheme: string | null;
  network: string | null;
  mode: "M0" | "M2" | "M2-Metered" | "M0-Metered";
  rawMode: PactwrightExtra["mode"];
  metered: boolean;
  meter?: { unit: string; unitPrice: string };
  cap: string | null;
  capStroops: string | null;
  deadlines: {
    verdictLedgers: number | null;
    settleLedgers: number | null;
    refundWindowLedgers: number;
  };
  silence: string | null;
  verifierUrl: string;
  verifier: string;
  valid: true;
  schemaErrors: [];
}

const USAGE = `usage: pactwright simulate-402 <url> [--method <METHOD>] [--header <Name: Value>]... [--json]

Sends a read-only unpaid request to <url> and validates its HTTP 402 Pactwright offer.
Never signs or sends payments.

Options:
  --method, -X <METHOD>        HTTP method to send (default: GET)
  --header, -H <Name: Value>   Additional request header (repeatable)
  --json                       Print a single JSON object to stdout
  --help, -h                   Show this help message`;

const FORBIDDEN_PAYMENT_HEADERS = new Set([
  "x-payment",
  "payment-signature",
  "x-payment-signature",
]);

function formatCap(raw: unknown): { cap: string | null; capStroops: string | null } {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { cap: null, capStroops: null };
  }
  const str = String(raw).trim();
  if (/^\d+$/.test(str)) {
    try {
      return { cap: `${fromStroops(BigInt(str))} USDC`, capStroops: str };
    } catch {
      return { cap: str, capStroops: str };
    }
  }
  return { cap: str || null, capStroops: null };
}

function parsePaymentPayload(
  bodyText: string,
  headerValue: string | null,
): { payload: unknown; source: "body" | "header" } | { error: string } {
  if (bodyText.trim().length > 0) {
    try {
      const parsed = JSON.parse(bodyText) as unknown;
      if (parsed && typeof parsed === "object" && "accepts" in parsed) {
        return { payload: parsed, source: "body" };
      }
      if (!headerValue) {
        return { payload: parsed, source: "body" };
      }
    } catch (err) {
      if (!headerValue) {
        return {
          error: `402 response body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  if (headerValue) {
    try {
      const decoded = Buffer.from(headerValue.trim(), "base64").toString("utf8");
      const parsed = JSON.parse(decoded) as unknown;
      return { payload: parsed, source: "header" };
    } catch (err) {
      return {
        error: `PAYMENT-REQUIRED header is not valid base64 JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { error: "402 response had an empty body and no PAYMENT-REQUIRED header" };
}

export async function simulate402(
  args: string[],
  options?: Simulate402CommandOptions,
): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  const json = args.includes("--json");

  const fail = (msg: string, exitCode = 1, extra?: Record<string, unknown>): void => {
    if (json) {
      log(JSON.stringify({ ok: false, ...extra, error: msg }));
    } else {
      errorLog(msg);
    }
    process.exitCode = exitCode;
  };

  let method = "GET";
  const headers: Record<string, string> = {};
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") continue;
    if (arg === "--help" || arg === "-h") {
      log(USAGE);
      return;
    }
    if (arg === "--method" || arg === "-X") {
      const val = args[++i];
      if (!val) {
        fail(`${arg} requires an HTTP method`, 1);
        return;
      }
      if (!/^[A-Za-z]+$/.test(val)) {
        fail(`Invalid HTTP method "${val}"`, 1);
        return;
      }
      method = val.toUpperCase();
      continue;
    }
    if (arg === "--header" || arg === "-H") {
      const val = args[++i];
      if (!val) {
        fail(`${arg} requires a "Name: Value" header`, 1);
        return;
      }
      const colonIdx = val.indexOf(":");
      if (colonIdx <= 0) {
        fail(`Invalid header "${val}": expected "Name: Value"`, 1);
        return;
      }
      const name = val.slice(0, colonIdx).trim();
      const headerVal = val.slice(colonIdx + 1).trim();
      if (!name) {
        fail(`Invalid header "${val}": header name is empty`, 1);
        return;
      }
      if (FORBIDDEN_PAYMENT_HEADERS.has(name.toLowerCase())) {
        fail(`Refusing payment header "${name}": simulate-402 is strictly read-only`, 1);
        return;
      }
      headers[name] = headerVal;
      continue;
    }
    if (arg.startsWith("-")) {
      fail(`Unknown option: ${arg}`, 1);
      return;
    }
    positional.push(arg);
  }

  const targetUrl = positional[0];
  if (!targetUrl || positional.length > 1) {
    fail("usage: pactwright simulate-402 <url> [--method <METHOD>] [--header <Name: Value>]... [--json]", 2);
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    fail(`Invalid URL "${targetUrl}"`, 1);
    return;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    fail(`Unsupported URL protocol "${parsedUrl.protocol}": expected http: or https:`, 1);
    return;
  }

  const doFetch = options?.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(parsedUrl.toString(), {
      method,
      headers,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    fail(
      `Request to ${parsedUrl.toString()} failed: ${err instanceof Error ? err.message : String(err)}`,
      1,
    );
    return;
  }

  if (res.status !== 402) {
    const notPaywalled = res.status >= 200 && res.status < 300;
    const msg = notPaywalled
      ? `Warning: ${parsedUrl.toString()} returned HTTP ${res.status} instead of 402 Payment Required — endpoint is not paywalled`
      : `Expected HTTP 402 Payment Required from ${parsedUrl.toString()}, received HTTP ${res.status}`;
    fail(msg, 1, { status: res.status, paywalled: false });
    return;
  }

  const bodyText = await res.text();
  const parsedRes = parsePaymentPayload(bodyText, res.headers.get("payment-required"));
  if ("error" in parsedRes) {
    fail(parsedRes.error, 1, { status: 402 });
    return;
  }

  const payload = parsedRes.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("accepts" in payload) ||
    !Array.isArray((payload as { accepts: unknown }).accepts) ||
    (payload as { accepts: unknown[] }).accepts.length === 0
  ) {
    fail("HTTP 402 payload is missing a non-empty accepts[] array", 1, { status: 402 });
    return;
  }

  const accepts = (payload as { accepts: unknown[] }).accepts;
  const offers: Simulate402OfferReport[] = [];
  const allSchemaErrors: Array<{ index: number; path: string; message: string }> = [];
  let foundPactwrightExtra = false;

  for (let i = 0; i < accepts.length; i++) {
    const entry = accepts[i];
    if (!entry || typeof entry !== "object") {
      allSchemaErrors.push({ index: i, path: `accepts[${i}]`, message: "expected an object" });
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const extra = rec.extra as Record<string, unknown> | undefined;
    if (!extra || typeof extra !== "object" || !("pactwright" in extra)) {
      continue;
    }

    foundPactwrightExtra = true;
    const result = PactwrightExtraSchema.safeParse(extra.pactwright);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const subPath = issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
        allSchemaErrors.push({
          index: i,
          path: `accepts[${i}].extra.pactwright${subPath}`,
          message: issue.message,
        });
      }
      continue;
    }

    const pw = result.data;
    const baseMode = pw.mode === "exact-refund" ? "M0" : "M2";
    const metered = pw.meter !== undefined;
    const modeLabel = metered
      ? (`${baseMode}-Metered` as "M0-Metered" | "M2-Metered")
      : baseMode;
    const { cap, capStroops } = formatCap(rec.amount ?? rec.maxAmountRequired);

    offers.push({
      index: i,
      scheme: typeof rec.scheme === "string" ? rec.scheme : null,
      network: typeof rec.network === "string" ? rec.network : null,
      mode: modeLabel,
      rawMode: pw.mode,
      metered,
      ...(pw.meter ? { meter: pw.meter } : {}),
      cap,
      capStroops,
      deadlines: {
        verdictLedgers: pw.deadlines?.verdictLedgers ?? null,
        settleLedgers: pw.deadlines?.settleLedgers ?? null,
        refundWindowLedgers: pw.refundWindowLedgers,
      },
      silence: pw.silence ?? null,
      verifierUrl: pw.verifierUrl,
      verifier: pw.verifier,
      valid: true,
      schemaErrors: [],
    });
  }

  if (!foundPactwrightExtra) {
    fail("HTTP 402 accepts[] contains no entry with extra.pactwright", 1, {
      status: 402,
      schemaErrors: [{ path: "accepts[].extra.pactwright", message: "missing Pactwright extension" }],
    });
    return;
  }

  if (allSchemaErrors.length > 0) {
    const summary = allSchemaErrors.map((e) => `${e.path}: ${e.message}`).join("; ");
    fail(`Invalid Pactwright 402 offer schema: ${summary}`, 1, {
      status: 402,
      schemaErrors: allSchemaErrors,
    });
    return;
  }

  if (json) {
    log(
      JSON.stringify({
        ok: true,
        url: parsedUrl.toString(),
        method,
        status: 402,
        offers,
        schemaErrors: [],
      }),
    );
    return;
  }

  log(`✓ Valid Pactwright 402 offer (${offers.length} accepted scheme${offers.length === 1 ? "" : "s"})`);
  for (const offer of offers) {
    const modeText = offer.metered
      ? `${offer.mode} (${offer.rawMode}, Metered: ${offer.meter!.unitPrice}/${offer.meter!.unit})`
      : `${offer.mode} (${offer.rawMode})`;
    log(`  Offer #${offer.index}${offer.scheme ? ` [${offer.scheme}]` : ""}:`);
    log(`    Mode:          ${modeText}`);
    log(`    Cap:           ${offer.cap ?? "unspecified"}`);
    if (offer.deadlines.verdictLedgers !== null || offer.deadlines.settleLedgers !== null) {
      log(
        `    Deadlines:     verdict=${offer.deadlines.verdictLedgers ?? "n/a"} ledgers, settle=${offer.deadlines.settleLedgers ?? "n/a"} ledgers, refundWindow=${offer.deadlines.refundWindowLedgers} ledgers`,
      );
    } else {
      log(`    Deadlines:     refundWindow=${offer.deadlines.refundWindowLedgers} ledgers`);
    }
    log(`    Silence:       ${offer.silence ?? "none"}`);
    log(`    Verifier URL:  ${offer.verifierUrl}`);
    log(`    Verifier Key:  ${offer.verifier}`);
    log(`    Schema Errors: none`);
  }
}
