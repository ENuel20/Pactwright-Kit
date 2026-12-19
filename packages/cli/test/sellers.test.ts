/**
 * Issue #260: `pactwright sellers`.
 * Queries Bazaar discovery and filters by mode, max amount, and verifier.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { DiscoveryBazaar, type Discovery, type SellerListing } from "@pactwright-kit/adapters";
import { sellers } from "../src/index.ts";

const VERIFIER_A = Keypair.random();
const VERIFIER_A_HEX = VERIFIER_A.rawPublicKey().toString("hex");
const VERIFIER_B = Keypair.random();
const VERIFIER_B_HEX = VERIFIER_B.rawPublicKey().toString("hex");

type MeteredListing = SellerListing & { metered?: boolean };

const SAMPLE_LISTINGS: MeteredListing[] = [
  {
    resourceUrl: "https://translate.example/v1/doc",
    seller: Keypair.random().publicKey(),
    mode: "exact-refund",
    price: "0.25",
    verifier: VERIFIER_A_HEX,
    refundWindowLedgers: 100,
    refundFloat: "50.00",
  },
  {
    resourceUrl: "https://audit.example/v1/review",
    seller: Keypair.random().publicKey(),
    mode: "escrow",
    price: "2.50",
    verifier: VERIFIER_B_HEX,
    silence: "refund",
    refundWindowLedgers: 200,
  },
  {
    resourceUrl: "https://gpu.example/v1/minutes",
    seller: Keypair.random().publicKey(),
    mode: "escrow",
    price: "0.10",
    verifier: VERIFIER_A_HEX,
    silence: "pay",
    refundWindowLedgers: 50,
    metered: true,
  },
];

async function run(args: string[], over: Parameters<typeof sellers>[1] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = undefined;
  await sellers(args, { log: (m) => out.push(m), error: (m) => err.push(m), ...over });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return { out: out.join("\n"), err: err.join("\n"), code };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("pactwright sellers (#260)", () => {
  it("lists sellers from a mocked Discovery adapter", async () => {
    const discovery: Discovery = {
      search: vi.fn(async () => SAMPLE_LISTINGS),
    };

    const res = await run([], { discovery });
    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("https://translate.example/v1/doc");
    expect(res.out).toContain("M0 (exact-refund)");
    expect(res.out).toContain("https://audit.example/v1/review");
    expect(res.out).toContain("M2 (escrow)");
    expect(res.out).toContain("0.25 USDC");
  });

  it("filters by --mode (M0, M2, metered), --max-amount, and --verifier using DiscoveryBazaar", async () => {
    const discovery = new DiscoveryBazaar({ listings: SAMPLE_LISTINGS });

    const m0 = await run(["--mode", "M0", "--json"], { discovery });
    expect(m0.code).toBe(0);
    expect(JSON.parse(m0.out).sellers.map((s: SellerListing) => s.resourceUrl)).toEqual([
      "https://translate.example/v1/doc",
    ]);

    const m2 = await run(["--mode", "M2", "--json"], { discovery });
    expect(m2.code).toBe(0);
    expect(JSON.parse(m2.out).count).toBe(2);

    const metered = await run(["--mode", "metered", "--json"], { discovery });
    expect(metered.code).toBe(0);
    expect(JSON.parse(metered.out).sellers.map((s: SellerListing) => s.resourceUrl)).toEqual([
      "https://gpu.example/v1/minutes",
    ]);

    const cheap = await run(["--max-amount", "0.50", "--json"], { discovery });
    expect(cheap.code).toBe(0);
    expect(JSON.parse(cheap.out).count).toBe(2);

    // Filter by verifier using G... StrKey matching hex stored in listing
    const byVerifier = await run(["--verifier", VERIFIER_B.publicKey(), "--json"], { discovery });
    expect(byVerifier.code).toBe(0);
    expect(JSON.parse(byVerifier.out).sellers.map((s: SellerListing) => s.resourceUrl)).toEqual([
      "https://audit.example/v1/review",
    ]);

    // Filter by text query
    const byQuery = await run(["translate", "--json"], { discovery });
    expect(byQuery.code).toBe(0);
    expect(JSON.parse(byQuery.out).count).toBe(1);
  });

  it("queries HTTP Bazaar endpoint through fetchImpl and prints 'No matching sellers' on empty results", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ listings: [] }), { status: 200 }),
    ) as unknown as typeof fetch;

    const empty = await run(["--bazaar-url", "https://bazaar.test"], { fetchImpl });
    expect(empty.code).toBe(0);
    expect(empty.err).toBe("");
    expect(empty.out).toContain("No matching sellers");
    expect(vi.mocked(fetchImpl).mock.calls[0]![0]).toBe("https://bazaar.test/api/catalog");

    const emptyJson = await run(["--bazaar-url", "https://bazaar.test", "--json"], { fetchImpl });
    expect(emptyJson.code).toBe(0);
    expect(JSON.parse(emptyJson.out)).toEqual({ sellers: [], count: 0 });
  });

  it("fails closed with exit 1 on discovery endpoint errors and never returns placeholder sellers", async () => {
    const failingDiscovery: Discovery = {
      search: vi.fn(async () => {
        throw new Error("Bazaar catalog returned HTTP 503");
      }),
    };

    const res = await run([], { discovery: failingDiscovery });
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("HTTP 503");

    const resJson = await run(["--json"], { discovery: failingDiscovery });
    expect(resJson.code).toBe(1);
    expect(resJson.err).toBe("");
    const parsed = JSON.parse(resJson.out);
    expect(parsed.error).toContain("HTTP 503");
    expect(parsed.sellers).toBeUndefined();
  });

  it("rejects invalid flags and inputs with exit 2 before calling discovery", async () => {
    const discovery: Discovery = {
      search: vi.fn(async () => SAMPLE_LISTINGS),
    };

    expect((await run(["--mode", "M1"], { discovery })).code).toBe(2);
    expect((await run(["--max-amount", "-1.00"], { discovery })).code).toBe(2);
    expect((await run(["--max-amount", "not-a-number"], { discovery })).code).toBe(2);
    expect((await run(["--verifier", "not-a-key"], { discovery })).code).toBe(2);
    expect((await run(["--mode"], { discovery })).code).toBe(2);
    expect((await run(["--unknown", "--json"], { discovery })).code).toBe(2);
    expect(discovery.search).not.toHaveBeenCalled();

    const help = await run(["--help"], { discovery });
    expect(help.code).toBe(0);
    expect(help.out).toContain("pactwright sellers");
    expect(discovery.search).not.toHaveBeenCalled();
  });
});
