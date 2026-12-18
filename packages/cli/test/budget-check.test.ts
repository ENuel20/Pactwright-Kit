import { afterEach, describe, expect, it, vi } from "vitest";
import { budgetCheck, summarizeBalances, type BudgetCheckHorizonClient } from "../src/commands/budget-check.ts";

const ADDRESS = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const warn: string[] = [];
  return {
    out,
    err,
    warn,
    log: (m: string) => out.push(m),
    error: (m: string) => err.push(m),
    warnLog: (m: string) => warn.push(m),
  };
}

function horizonReturning(account: unknown): BudgetCheckHorizonClient & { loadAccount: ReturnType<typeof vi.fn> } {
  return { loadAccount: vi.fn(async () => account) } as unknown as BudgetCheckHorizonClient & {
    loadAccount: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("pactwright budget-check", () => {
  it("reports a funded account with XLM and USDC, formatted through core/amounts", async () => {
    const t = capture();
    const horizon = horizonReturning({
      balances: [
        { asset_type: "native", balance: "2.5000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "25.0000000" },
      ],
    });

    await budgetCheck([ADDRESS], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });

    expect(t.err).toEqual([]);
    expect(t.warn).toEqual([]);
    expect(t.out).toContain(`Account:   ${ADDRESS}`);
    expect(t.out).toContain("Funded:    yes");
    expect(t.out).toContain("XLM:       2.5");
    expect(t.out).toContain("USDC:      25");
    expect(t.out).toContain("Trustline: yes");
    expect(process.exitCode).toBeUndefined();
  });

  it("reports an account with XLM but no USDC trustline as trustline: false", async () => {
    const t = capture();
    const horizon = horizonReturning({
      balances: [{ asset_type: "native", balance: "3.0000000" }],
    });

    await budgetCheck([ADDRESS, "--json"], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });

    const parsed = JSON.parse(t.out[0]!) as Record<string, unknown>;
    expect(parsed).toEqual({
      address: ADDRESS,
      funded: true,
      xlm: "3",
      usdc: "0",
      trustline: false,
    });
    expect(t.err).toEqual([]);
  });

  it("reports an unfunded account that Horizon reports as missing", async () => {
    const t = capture();
    const horizon: BudgetCheckHorizonClient = {
      loadAccount: vi.fn(async () => {
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
      }),
    };

    await budgetCheck([ADDRESS], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });

    expect(t.err).toEqual([]);
    expect(t.out).toContain("Funded:    no");
    expect(t.out).toContain("XLM:       0");
    expect(t.out).toContain("USDC:      0");
    expect(t.out).toContain("Trustline: no");
    expect(process.exitCode).toBeUndefined();
  });

  it("treats a null account response as unfunded without reading balances", async () => {
    const t = capture();
    const horizon = horizonReturning(null);

    await budgetCheck([ADDRESS, "--json"], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });

    expect(JSON.parse(t.out[0]!)).toEqual({
      address: ADDRESS,
      funded: false,
      xlm: "0",
      usdc: "0",
      trustline: false,
    });
  });

  it("warns when the USDC balance is below --warn-usdc and stays quiet when it is not", async () => {
    const low = capture();
    const lowHorizon = horizonReturning({
      balances: [
        { asset_type: "native", balance: "1.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "2.0000000" },
      ],
    });
    await budgetCheck([ADDRESS, "--warn-usdc", "5.00"], {
      horizon: lowHorizon,
      ...low,
      log: low.log,
      error: low.error,
      warn: low.warnLog,
      env: {},
    });
    expect(low.warn).toEqual(["Warning: USDC balance 2 is below --warn-usdc 5.00"]);
    expect(low.err).toEqual([]);

    const high = capture();
    await budgetCheck([ADDRESS, "--warn-usdc", "2"], {
      horizon: lowHorizon,
      ...high,
      log: high.log,
      error: high.error,
      warn: high.warnLog,
      env: {},
    });
    expect(high.warn).toEqual([]);
  });

  it("prints a JSON object including the warning when --json is set", async () => {
    const t = capture();
    const horizon = horizonReturning({
      balances: [
        { asset_type: "native", balance: "1.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "1.5000000" },
      ],
    });
    await budgetCheck([ADDRESS, "--json", "--warn-usdc", "3"], {
      horizon,
      ...t,
      log: t.log,
      error: t.error,
      warn: t.warnLog,
      env: {},
    });
    const parsed = JSON.parse(t.out[0]!) as { usdc: string; warning?: string };
    expect(parsed.usdc).toBe("1.5");
    expect(parsed.warning).toBe("USDC balance 1.5 is below --warn-usdc 3");
    expect(t.warn).toEqual(["Warning: USDC balance 1.5 is below --warn-usdc 3"]);
  });

  it("uses the injected fetch client when no Horizon client is supplied, with no live network", async () => {
    const t = capture();
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL) => {
      asked.push(String(url));
      return new Response(
        JSON.stringify({
          balances: [
            { asset_type: "native", balance: "4.0000000" },
            { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "7.0000000" },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    await budgetCheck([ADDRESS], { fetchImpl, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });

    expect(asked).toEqual([`https://horizon-testnet.stellar.org/accounts/${ADDRESS}`]);
    expect(t.out).toContain("XLM:       4");
    expect(t.out).toContain("USDC:      7");
    expect(t.err).toEqual([]);
  });

  it("handles HTTP 404 from fetch as unfunded and other HTTP failures as errors", async () => {
    const t = capture();
    const notFound = vi.fn(async () => new Response("missing", { status: 404 })) as unknown as typeof fetch;
    await budgetCheck([ADDRESS], { fetchImpl: notFound, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });
    expect(t.out).toContain("Funded:    no");
    expect(t.err).toEqual([]);

    const failing = capture();
    const outage = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
    await budgetCheck([ADDRESS], { fetchImpl: outage, ...failing, log: failing.log, error: failing.error, warn: failing.warnLog, env: {} });
    expect(failing.err.some((line) => line.includes("HTTP 503"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("fails closed on a transport failure and on malformed Horizon data", async () => {
    const t = capture();
    const horizon: BudgetCheckHorizonClient = {
      loadAccount: vi.fn(async () => {
        throw new Error("connection refused");
      }),
    };
    await budgetCheck([ADDRESS], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });
    expect(t.err.some((line) => line.includes("connection refused"))).toBe(true);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const malformed = capture();
    await budgetCheck([ADDRESS], {
      horizon: horizonReturning({ balances: [{ asset_type: "credit_alphanum4", asset_code: "USDC", balance: "1.0" }] }),
      ...malformed,
      log: malformed.log,
      error: malformed.error,
      warn: malformed.warnLog,
      env: {},
    });
    expect(malformed.err.some((line) => line.includes("no native XLM balance"))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it("fails closed on invalid arguments, addresses and network values", async () => {
    const cases: Array<{ args: string[]; env?: NodeJS.ProcessEnv; message: string }> = [
      { args: [], message: "an agent address is required" },
      { args: [""], message: "an agent address is required" },
      { args: ["not-an-address"], message: "invalid Stellar address" },
      { args: [ADDRESS, "extra"], message: "expected exactly one agent address" },
      { args: [ADDRESS, "--warn-usdc"], message: "--warn-usdc needs a value" },
      { args: [ADDRESS, "--warn-usdc", "lots"], message: "--warn-usdc must be a USDC amount" },
      { args: [ADDRESS, "--warn-usdc", "-1"], message: "--warn-usdc must be a USDC amount" },
      { args: [ADDRESS, "--network", "mainnet"], message: "--network must be" },
      { args: [ADDRESS], env: { STELLAR_NETWORK: "mainnet" }, message: "--network must be" },
      { args: [ADDRESS, "--network"], message: "--network needs a value" },
      { args: [ADDRESS, "--horizon-url", "not a url"], message: "--horizon-url must be an http(s) URL" },
      { args: [ADDRESS, "--horizon-url", "ftp://horizon.test"], message: "--horizon-url must be an http(s) URL" },
      { args: [ADDRESS, "--wat"], message: "unknown option --wat" },
    ];

    for (const testCase of cases) {
      process.exitCode = undefined;
      const t = capture();
      const horizon = horizonReturning({ balances: [] });
      await budgetCheck(testCase.args, {
        horizon,
        ...t,
        log: t.log,
        error: t.error,
        warn: t.warnLog,
        env: testCase.env ?? {},
      });
      expect(t.err.join("\n"), JSON.stringify(testCase.args)).toContain(testCase.message);
      expect(process.exitCode, JSON.stringify(testCase.args)).toBe(2);
      expect(horizon.loadAccount, JSON.stringify(testCase.args)).not.toHaveBeenCalled();
    }
  });

  it("supports the -- terminator and shows help without reading an account", async () => {
    const t = capture();
    const horizon = horizonReturning({ balances: [{ asset_type: "native", balance: "1.0000000" }] });
    await budgetCheck(["--", ADDRESS], { horizon, ...t, log: t.log, error: t.error, warn: t.warnLog, env: {} });
    expect(horizon.loadAccount).toHaveBeenCalledWith(ADDRESS);
    expect(t.out).toContain("Funded:    yes");

    process.exitCode = undefined;
    const help = capture();
    const helpHorizon = horizonReturning(null);
    await budgetCheck(["--help"], { horizon: helpHorizon, ...help, log: help.log, error: help.error, warn: help.warnLog, env: {} });
    expect(help.out.join("\n")).toContain("usage: pactwright budget-check");
    expect(helpHorizon.loadAccount).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
});

describe("summarizeBalances", () => {
  it("filters USDC by issuer when one is supplied and sums matching entries", () => {
    const account = {
      balances: [
        { asset_type: "native", balance: "1.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "1.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "2.5000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: "GOTHER", balance: "99.0000000" },
      ],
    };
    expect(summarizeBalances(ADDRESS, account, USDC_ISSUER)).toEqual({
      address: ADDRESS,
      funded: true,
      xlm: "1",
      usdc: "3.5",
      trustline: true,
    });
  });
});
