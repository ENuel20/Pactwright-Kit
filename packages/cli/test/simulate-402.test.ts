import { describe, expect, it } from "vitest";
import { simulate402 } from "../src/index.ts";

const VALID_EXTRA_M2 = {
  version: 2,
  mode: "escrow",
  condition: { kind: "json.schema", schema: { type: "object" } },
  deliveryKey: "11".repeat(32),
  verifier: "22".repeat(32),
  verifierUrl: "https://verifier.example.com",
  pactContract: "CCLPJIYCLB7N6A3W43I4T4H4G7Q3222222222222222222222222EDXZ",
  silence: "refund",
  deadlines: { verdictLedgers: 120, settleLedgers: 240 },
  refundWindowLedgers: 60,
};

const VALID_EXTRA_M0 = {
  version: 2,
  mode: "exact-refund",
  condition: { kind: "http.ok" },
  deliveryKey: "33".repeat(32),
  verifier: "44".repeat(32),
  verifierUrl: "https://verifier.example.com",
  refundWindowLedgers: 30,
};

function make402Response(accepts: unknown[], useHeader = false): Response {
  const payload = { x402Version: 2, accepts };
  if (useHeader) {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    return new Response("", {
      status: 402,
      headers: { "PAYMENT-REQUIRED": encoded },
    });
  }
  return new Response(JSON.stringify(payload), {
    status: 402,
    headers: { "content-type": "application/json" },
  });
}

describe("pactwright simulate-402", () => {
  it("inspects a valid M2 escrow 402 offer and reports mode, cap, deadlines, silence, verifierUrl", async () => {
    const seen: {
      url?: string;
      method?: string;
      headers?: NonNullable<Parameters<typeof fetch>[1]>["headers"];
    } = {};
    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await simulate402(
      ["https://seller.test/api/translate", "--method", "POST", "--header", "X-Trace: abc123"],
      {
        fetchImpl: async (url, init) => {
          seen.url = String(url);
          seen.method = init?.method;
          seen.headers = init?.headers;
          return make402Response([
            {
              scheme: "pact",
              network: "stellar:testnet",
              amount: "5000000",
              extra: { pactwright: VALID_EXTRA_M2 },
            },
          ]);
        },
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
      },
    );

    expect(process.exitCode).toBe(0);
    expect(errors).toHaveLength(0);
    expect(seen.url).toBe("https://seller.test/api/translate");
    expect(seen.method).toBe("POST");
    expect(seen.headers).toEqual({ "X-Trace": "abc123" });

    const out = logs.join("\n");
    expect(out).toContain("M2 (escrow)");
    expect(out).toContain("0.5 USDC");
    expect(out).toContain("verdict=120");
    expect(out).toContain("settle=240");
    expect(out).toContain("refundWindow=60");
    expect(out).toContain("Silence:       refund");
    expect(out).toContain("https://verifier.example.com");
    expect(out).toContain("Schema Errors: none");
  });

  it("reports Metered and M0 offers cleanly in --json mode and supports PAYMENT-REQUIRED header", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await simulate402(["https://seller.test/metered", "--json"], {
      fetchImpl: async () =>
        make402Response(
          [
            {
              scheme: "pact",
              network: "stellar:testnet",
              amount: "10000000",
              extra: {
                pactwright: {
                  ...VALID_EXTRA_M2,
                  meter: { unit: "minute", unitPrice: "0.05" },
                },
              },
            },
            {
              scheme: "exact",
              network: "stellar:testnet",
              amount: "100000",
              extra: { pactwright: VALID_EXTRA_M0 },
            },
          ],
          true,
        ),
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(0);
    expect(errors).toHaveLength(0);
    expect(logs).toHaveLength(1);
    const parsed = JSON.parse(logs[0]!);
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe(402);
    expect(parsed.offers).toHaveLength(2);
    expect(parsed.offers[0].mode).toBe("M2-Metered");
    expect(parsed.offers[0].metered).toBe(true);
    expect(parsed.offers[0].cap).toBe("1 USDC");
    expect(parsed.offers[1].mode).toBe("M0");
    expect(parsed.offers[1].cap).toBe("0.01 USDC");
    expect(parsed.schemaErrors).toEqual([]);
  });

  it("warns that endpoint is not paywalled and exits non-zero when endpoint returns 200 OK", async () => {
    const errors: string[] = [];
    process.exitCode = 0;

    await simulate402(["https://seller.test/free"], {
      fetchImpl: async () => new Response("ok", { status: 200 }),
      log: () => {},
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("200");
    expect(errors.join("\n")).toContain("not paywalled");
    process.exitCode = 0;
  });

  it("reports Zod schema errors and exits non-zero on invalid extra.pactwright", async () => {
    const logs: string[] = [];
    process.exitCode = 0;

    await simulate402(["https://seller.test/bad-offer", "--json"], {
      fetchImpl: async () =>
        make402Response([
          {
            scheme: "pact",
            amount: "100000",
            extra: {
              pactwright: {
                version: 1,
                mode: "upto",
                condition: {},
                deliveryKey: "not-hex",
                verifier: "22".repeat(32),
                verifierUrl: "not-a-url",
                refundWindowLedgers: -5,
              },
            },
          },
        ]),
      log: (m) => logs.push(m),
      error: () => {},
    });

    expect(process.exitCode).toBe(1);
    const out = JSON.parse(logs[0]!);
    expect(out.ok).toBe(false);
    expect(Array.isArray(out.schemaErrors)).toBe(true);
    expect(out.schemaErrors.length).toBeGreaterThanOrEqual(4);
    expect(out.error).toContain("version");
    expect(out.error).toContain("mode");
    process.exitCode = 0;
  });

  it("fails closed when 402 has no accepts[] or no extra.pactwright or invalid JSON", async () => {
    const responses = [
      new Response("not-json", { status: 402 }),
      new Response(JSON.stringify({ x402Version: 2, accepts: [] }), { status: 402 }),
      make402Response([{ scheme: "exact", amount: "100" }]),
      new Response("server error", { status: 500 }),
    ];

    for (const resp of responses) {
      const errors: string[] = [];
      process.exitCode = 0;
      await simulate402(["https://seller.test/broken"], {
        fetchImpl: async () => resp,
        log: () => {},
        error: (m) => errors.push(m),
      });
      expect(process.exitCode).toBe(1);
      expect(errors.length).toBeGreaterThan(0);
    }
    process.exitCode = 0;
  });

  it("fails closed on network error, invalid URL, malformed header, payment header, or missing URL", async () => {
    // Network error
    let errors: string[] = [];
    process.exitCode = 0;
    await simulate402(["https://seller.test/down"], {
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      log: () => {},
      error: (m) => errors.push(m),
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("ECONNREFUSED");

    // Refuses payment header (strictly read-only)
    errors = [];
    process.exitCode = 0;
    let fetched = false;
    await simulate402(["https://seller.test/pay", "--header", "X-Payment: signed"], {
      fetchImpl: async () => {
        fetched = true;
        return new Response("", { status: 200 });
      },
      log: () => {},
      error: (m) => errors.push(m),
    });
    expect(fetched).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("read-only");

    // Invalid URL
    errors = [];
    process.exitCode = 0;
    await simulate402(["ftp://seller.test/file"], {
      log: () => {},
      error: (m) => errors.push(m),
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Unsupported URL protocol");

    // Malformed header
    errors = [];
    process.exitCode = 0;
    await simulate402(["https://seller.test/pay", "--header", "NoColonHere"], {
      log: () => {},
      error: (m) => errors.push(m),
    });
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Invalid header");

    // Missing URL
    errors = [];
    process.exitCode = 0;
    await simulate402([], {
      log: () => {},
      error: (m) => errors.push(m),
    });
    expect(process.exitCode).toBe(2);
    expect(errors.join("\n")).toContain("usage: pactwright simulate-402");
    process.exitCode = 0;
  });

  it("prints help with --help without fetching", async () => {
    const logs: string[] = [];
    process.exitCode = 0;
    await simulate402(["--help"], {
      fetchImpl: async () => {
        throw new Error("--help must not fetch");
      },
      log: (m) => logs.push(m),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("pactwright simulate-402");
  });
});
