import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { verifierHealth, type VerifierHealthReport } from "../src/index.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("pactwright verifier-health command (#271)", () => {
  beforeEach(() => {
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  it("displays uptime, verdict counters, and error rate and exits 0 when healthy", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const requested: string[] = [];

    await verifierHealth(["https://verifier.example/"], {
      fetchImpl: async (url) => {
        requested.push(String(url));
        return jsonResponse({
          ok: true,
          uptimeSeconds: 3600,
          verdictRequests: 100,
          verdictFailures: 2,
          verifier: "GVERIFIER",
          provider: "anthropic",
          model: "claude",
        });
      },
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(requested).toEqual(["https://verifier.example/health"]);
    expect(errors).toHaveLength(0);
    expect(process.exitCode).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("Status:     healthy");
    expect(out).toContain("Uptime:     3600s");
    expect(out).toContain("100 total, 2 failed");
    expect(out).toContain("2.00%");
  });

  it("passes when error rate is strictly equal to --max-error-rate and exits 2 when above", async () => {
    // 5 / 100 === 0.05 (default threshold) -> PASSES (exit 0)
    const equalLogs: string[] = [];
    await verifierHealth(["https://verifier.example", "--json"], {
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          verdictRequests: 100,
          verdictFailures: 5,
        }),
      log: (msg) => equalLogs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    const equalReport = JSON.parse(equalLogs[0]!) as VerifierHealthReport;
    expect(equalReport.healthy).toBe(true);
    expect(equalReport.errorRate).toBe(0.05);
    expect(equalReport.maxErrorRate).toBe(0.05);

    // 6 / 100 === 0.06 > 0.05 -> FAILS with exit 2
    process.exitCode = 0;
    const aboveLogs: string[] = [];
    const aboveErrors: string[] = [];
    await verifierHealth(["https://verifier.example", "--max-error-rate", "0.05"], {
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          verdictRequests: 100,
          verdictFailures: 6,
        }),
      log: (msg) => aboveLogs.push(msg),
      error: (msg) => aboveErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(aboveLogs.join("\n")).toContain("degraded");
    expect(aboveErrors[0]).toContain("exceeds max allowed");
  });

  it("handles zero verdictRequests cleanly with 0% error rate", async () => {
    const logs: string[] = [];
    await verifierHealth(["https://verifier.example/health", "--max-error-rate=0", "--json"], {
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          verdictRequests: 0,
          verdictFailures: 0,
        }),
      log: (msg) => logs.push(msg),
      error: () => {},
    });

    expect(process.exitCode).toBe(0);
    const report = JSON.parse(logs[0]!) as VerifierHealthReport;
    expect(report.url).toBe("https://verifier.example/health");
    expect(report.errorRate).toBe(0);
    expect(report.healthy).toBe(true);
    expect(report.uptimeSeconds).toBeNull();
  });

  it("fails closed on HTTP 503, non-JSON body, ok=false, transport error, and malformed counters", async () => {
    // 503 Service Unavailable
    const err503: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
      log: () => {},
      error: (msg) => err503.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(err503[0]).toContain("HTTP 503");

    // Non-JSON body
    process.exitCode = 0;
    const errNonJson: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }),
      log: () => {},
      error: (msg) => errNonJson.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(errNonJson[0]).toContain("non-JSON");

    // ok: false
    process.exitCode = 0;
    const errUnhealthy: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: async () =>
        jsonResponse({ ok: false, verdictRequests: 10, verdictFailures: 0 }),
      log: () => {},
      error: (msg) => errUnhealthy.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(errUnhealthy[0]).toContain("unhealthy");

    // Missing counters
    process.exitCode = 0;
    const errMissing: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: async () => jsonResponse({ ok: true }),
      log: () => {},
      error: (msg) => errMissing.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(errMissing[0]).toContain("verdictRequests");

    // verdictFailures > verdictRequests
    process.exitCode = 0;
    const errImpossible: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: async () =>
        jsonResponse({ ok: true, verdictRequests: 2, verdictFailures: 5 }),
      log: () => {},
      error: (msg) => errImpossible.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(errImpossible[0]).toContain("verdictFailures (5) > verdictRequests (2)");

    // Transport failure
    process.exitCode = 0;
    const errNet: string[] = [];
    await verifierHealth(["https://verifier.example"], {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      log: () => {},
      error: (msg) => errNet.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(errNet[0]).toContain("ECONNREFUSED");
  });

  it("rejects invalid --max-error-rate, invalid URL, missing URL, and unknown flags", async () => {
    for (const badRate of ["-0.1", "1.5", "NaN", "abc", ""]) {
      const errors: string[] = [];
      process.exitCode = 0;
      await verifierHealth(["https://verifier.example", "--max-error-rate", badRate], {
        log: () => {},
        error: (msg) => errors.push(msg),
      });
      expect(process.exitCode, `expected exit 2 for rate "${badRate}"`).toBe(2);
      expect(errors[0]).toContain("invalid --max-error-rate");
    }

    process.exitCode = 0;
    const badUrlErrors: string[] = [];
    await verifierHealth(["ftp://verifier.example"], {
      log: () => {},
      error: (msg) => badUrlErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(badUrlErrors[0]).toContain("invalid verifier URL");

    process.exitCode = 0;
    const saved = process.env.VERIFIER_URL;
    delete process.env.VERIFIER_URL;
    const missingUrlErrors: string[] = [];
    try {
      await verifierHealth([], {
        log: () => {},
        error: (msg) => missingUrlErrors.push(msg),
      });
    } finally {
      if (saved !== undefined) process.env.VERIFIER_URL = saved;
    }
    expect(process.exitCode).toBe(2);
    expect(missingUrlErrors[0]).toContain("verifier URL is required");

    process.exitCode = 0;
    const unknownFlagErrors: string[] = [];
    await verifierHealth(["--bogus", "https://verifier.example"], {
      log: () => {},
      error: (msg) => unknownFlagErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(unknownFlagErrors[0]).toContain("unknown option");
  });

  it("prints help with --help without fetching", async () => {
    const logs: string[] = [];
    await verifierHealth(["--help"], {
      fetchImpl: async () => {
        throw new Error("--help must not fetch");
      },
      log: (msg) => logs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("usage: pactwright verifier-health");
  });
});
