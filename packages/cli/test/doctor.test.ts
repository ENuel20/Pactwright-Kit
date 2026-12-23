import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { PASSPHRASES } from "@pactwright-kit/core";
import { doctor, runDoctor, type DoctorReport } from "../src/commands/doctor.ts";

const VALID_CONTRACT_1 = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const VALID_ACCOUNT = Keypair.random().publicKey();
const SECRET_VALUE = Keypair.random().secret();

function validEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    STELLAR_NETWORK: "testnet",
    STELLAR_NETWORK_PASSPHRASE: PASSPHRASES.testnet,
    STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
    USDC_SAC_ID: VALID_CONTRACT_1,
    RECEIPT_ANCHOR_ID: VALID_CONTRACT_1,
    FACILITATOR_URL: "https://facilitator.example",
    VERIFIER_URL: "https://verifier.example",
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "content-type": "application/json" },
  });
}

describe("pactwright doctor (#253)", () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("passes all checks including USDC trustline when healthy", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy", latestLedger: 12345 } });
      }
      if (url === "https://verifier.example/health") {
        return jsonResponse({ ok: true, verdictRequests: 10, verdictFailures: 0 });
      }
      if (url === `https://horizon-testnet.stellar.org/accounts/${VALID_ACCOUNT}`) {
        return jsonResponse({
          balances: [
            { asset_type: "native", balance: "100.0" },
            { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: TESTNET_USDC_ISSUER, balance: "50.0000000" },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const lines: string[] = [];
    await doctor(["--account", VALID_ACCOUNT, "--json"], {
      env: validEnv(),
      fetchImpl,
      log: (m) => lines.push(m),
      error: (m) => lines.push(m),
    });

    expect(process.exitCode).toBeUndefined();
    const report = JSON.parse(lines.join("\n")) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => [c.name, c.status])).toEqual([
      ["network-config", "pass"],
      ["soroban-rpc", "pass"],
      ["verifier-health", "pass"],
      ["usdc-trustline", "pass"],
    ]);
  });

  it("fails when the account trusts a USDC from another issuer", async () => {
    const signals: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      signals.push(init?.signal);
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") return jsonResponse({ result: { status: "healthy" } });
      if (url.endsWith("/health")) return jsonResponse({ ok: true });
      return jsonResponse({
        balances: [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: VALID_ACCOUNT, balance: "9.0" }],
      });
    };
    const report = await runDoctor({ env: validEnv(), fetchImpl, account: VALID_ACCOUNT });
    const check = report.checks.find((c) => c.name === "usdc-trustline")!;
    expect(check).toMatchObject({ status: "fail", failureKind: "missing_trustline" });
    expect(check.message).toContain("not the one behind USDC_SAC_ID");
    expect(signals).toHaveLength(3);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("skips optional trustline check when no account is configured and still passes", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
      }
      if (url === "https://verifier.example/health") {
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const report = await runDoctor({ env: validEnv(), fetchImpl });
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "usdc-trustline")?.status).toBe("skip");
  });

  it("reports Verifier HTTP 503 vs DNS failure distinctly and exits non-zero", async () => {
    const fetch503: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
      }
      if (url === "https://verifier.example/health") {
        return new Response("service unavailable", { status: 503, statusText: "Service Unavailable" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const out503: string[] = [];
    await doctor(["--json"], { env: validEnv(), fetchImpl: fetch503, log: (m) => out503.push(m) });
    expect(process.exitCode).toBe(1);
    const report503 = JSON.parse(out503[0]!) as DoctorReport;
    const v503 = report503.checks.find((c) => c.name === "verifier-health")!;
    expect(report503.ok).toBe(false);
    expect(v503.status).toBe("fail");
    expect(v503.failureKind).toBe("http");
    expect(v503.httpStatus).toBe(503);
    expect(v503.message).toContain("503");

    process.exitCode = undefined;

    const fetchDns: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
      }
      const err = new Error("getaddrinfo ENOTFOUND verifier.example") as Error & { code: string };
      err.code = "ENOTFOUND";
      throw err;
    };

    const outDns: string[] = [];
    await doctor(["--json"], { env: validEnv(), fetchImpl: fetchDns, log: (m) => outDns.push(m) });
    expect(process.exitCode).toBe(1);
    const reportDns = JSON.parse(outDns[0]!) as DoctorReport;
    const vDns = reportDns.checks.find((c) => c.name === "verifier-health")!;
    expect(reportDns.ok).toBe(false);
    expect(vDns.status).toBe("fail");
    expect(vDns.failureKind).toBe("dns_or_network");
    expect(vDns.httpStatus).toBeUndefined();
    expect(vDns.message).toContain("ENOTFOUND");
    expect(vDns.failureKind).not.toBe(v503.failureKind);
  });

  it("fails closed on missing network config, missing trustline, and unhealthy RPC", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "unhealthy" } });
      }
      if (url === "https://verifier.example/health") {
        return jsonResponse({ ok: false });
      }
      if (url === `https://horizon-testnet.stellar.org/accounts/${VALID_ACCOUNT}`) {
        return jsonResponse({ balances: [{ asset_type: "native", balance: "10.0" }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const lines: string[] = [];
    await doctor(["--account", VALID_ACCOUNT], {
      env: {
        STELLAR_NETWORK: "testnet",
        STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
        VERIFIER_URL: "https://verifier.example",
      },
      fetchImpl,
      log: (m) => lines.push(m),
    });

    expect(process.exitCode).toBe(1);
    const output = lines.join("\n");
    expect(output).toContain("[FAIL] network-config:");
    expect(output).toContain("[FAIL] soroban-rpc:");
    expect(output).toContain("[FAIL] verifier-health:");
    expect(output).toContain("[FAIL] usdc-trustline:");
    expect(output).toContain("Doctor check failed.");
  });

  it("never prints secret keys in human or JSON output and rejects invalid inputs fail-closed", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
      }
      if (url === "https://verifier.example/health") {
        return jsonResponse({ ok: true });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const envWithSecrets = validEnv({
      SELLER_DELIVERY_KEY: "aa".repeat(32),
      VERIFIER_SECRET_KEY: "bb".repeat(32),
      AGENT_SECRET: SECRET_VALUE,
      FACILITATOR_API_KEY: "super-secret-api-token",
    });

    const textOut: string[] = [];
    await doctor(["--account", SECRET_VALUE], {
      env: envWithSecrets,
      fetchImpl,
      log: (m) => textOut.push(m),
    });
    expect(process.exitCode).toBe(1);
    const joinedText = textOut.join("\n");
    expect(joinedText).not.toContain(SECRET_VALUE);
    expect(joinedText).not.toContain("aa".repeat(32));
    expect(joinedText).not.toContain("bb".repeat(32));
    expect(joinedText).not.toContain("super-secret-api-token");

    process.exitCode = undefined;
    const jsonOut: string[] = [];
    await doctor(["--account", SECRET_VALUE, "--json"], {
      env: envWithSecrets,
      fetchImpl,
      log: (m) => jsonOut.push(m),
    });
    expect(process.exitCode).toBe(1);
    expect(jsonOut[0]).not.toContain(SECRET_VALUE);
    expect(jsonOut[0]).not.toContain("super-secret-api-token");
    const parsed = JSON.parse(jsonOut[0]!) as DoctorReport;
    expect(parsed.checks.find((c) => c.name === "usdc-trustline")?.failureKind).toBe("invalid_input");
  });

  it("handles unknown flags and missing flag values with exit code 2, and prints help with exit 0", async () => {
    const out: string[] = [];
    const err: string[] = [];
    await doctor(["--unknown-flag"], { log: (m) => out.push(m), error: (m) => err.push(m) });
    expect(process.exitCode).toBe(2);
    expect(err.join("\n")).toContain("unknown argument");

    process.exitCode = undefined;
    const missingValOut: string[] = [];
    await doctor(["--account", "--json"], { log: (m) => missingValOut.push(m) });
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    const helpOut: string[] = [];
    await doctor(["--help"], { log: (m) => helpOut.push(m) });
    expect(process.exitCode).toBeUndefined();
    expect(helpOut.join("\n")).toContain("usage: pactwright doctor");
  });

  it("reports Horizon 404 for unfunded account and rejects invalid verifier/horizon URLs", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://soroban-testnet.stellar.org") {
        return jsonResponse({ jsonrpc: "2.0", id: 1, result: { status: "healthy" } });
      }
      if (url.includes("/accounts/")) {
        return new Response("not found", { status: 404, statusText: "Not Found" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const report = await runDoctor({
      env: validEnv({ VERIFIER_URL: "ftp://bad-verifier" }),
      account: VALID_ACCOUNT,
      fetchImpl,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === "verifier-health")?.failureKind).toBe("config");
    const trustline = report.checks.find((c) => c.name === "usdc-trustline")!;
    expect(trustline.status).toBe("fail");
    expect(trustline.httpStatus).toBe(404);
  });
});
