import { describe, it, expect } from "vitest";
import { StrKey } from "@stellar/stellar-base";
import {
  BazaarPactwrightSchema,
  Keypair,
  PactwrightExtraSchema,
} from "@pactwright-kit/core";
import { buildBazaarListing } from "../src/bazaar-listing.ts";
import { buildPaymentRequired } from "../src/payment-required.ts";
import { resolveSellerConfig, type PactRouteOptions, type SellerConfig } from "../src/pact.ts";

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PACT_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const REFUND_VAULT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";
const SELLER = Keypair.random().publicKey();
const VERIFIER_HEX = Keypair.random().rawPublicKey().toString("hex");
const DELIVERY_SEED = "07".repeat(32);

function makeConfig(overrides: Partial<SellerConfig> = {}) {
  return resolveSellerConfig({
    sellerAddress: SELLER,
    deliverySecret: DELIVERY_SEED,
    verifierPublicKey: VERIFIER_HEX,
    verifierUrl: "https://verifier.example",
    usdcSac: USDC,
    facilitatorUrl: "https://facilitator.example",
    pactContractId: PACT_CONTRACT,
    refundVaultId: REFUND_VAULT,
    ...overrides,
  });
}

describe("buildBazaarListing (#246)", () => {
  it("builds a valid M0 listing matching buildPaymentRequired and omits M2-only pactContract", () => {
    const cfg = makeConfig();
    const route: PactRouteOptions<unknown> = {
      mode: "exact-refund",
      price: "0.25",
      asset: "USDC",
      condition: () => ({ kind: "document.translation", lang: "pt", minPages: 1 }),
      refundWindowLedgers: 120,
      verify: { minAmount: "0.10" },
    };
    const resourceUrl = "https://seller.example/api/translate";

    const listing = buildBazaarListing({
      resourceUrl,
      route,
      config: cfg,
      float: "50.00",
      description: "Portuguese translation",
      mimeType: "application/json",
    });

    // Validates cleanly against both core Zod schemas.
    expect(PactwrightExtraSchema.parse(listing.pactwright)).toEqual(listing.pactwright);
    expect(BazaarPactwrightSchema.parse(listing.bazaar)).toEqual(listing.bazaar);

    // Mode separation: M0 omits M2-only pactContract, keeps refundVault.
    expect(listing.scheme).toBe("exact");
    expect(listing.pactwright.pactContract).toBeUndefined();
    expect("pactContract" in listing.pactwright).toBe(false);
    expect(listing.pactwright.refundVault).toBe(REFUND_VAULT);
    expect(listing.bazaar.silence).toBeUndefined();
    expect(listing.bazaar.float).toBe("50.00");
    expect(listing.bazaar.verifier).toBe(
      StrKey.encodeEd25519PublicKey(Buffer.from(VERIFIER_HEX, "hex")),
    );
    expect(listing.amount).toBe("2500000");

    // Exact parity with 402 payment-required accepts[].extra.pactwright.
    const pr = buildPaymentRequired(route, {}, cfg, resourceUrl);
    expect(listing.pactwright).toEqual(pr.accepts[0]!.extra.pactwright);
    expect(listing.amount).toBe(pr.accepts[0]!.amount);
    expect(listing.scheme).toBe(pr.accepts[0]!.scheme);
  });

  it("builds a valid M2 listing matching buildPaymentRequired and omits refundVault unless dualMode", () => {
    const cfg = makeConfig();
    const route: PactRouteOptions<unknown> = {
      mode: "escrow",
      price: "2.50",
      asset: "USDC",
      condition: () => ({ kind: "document.translation", lang: "es", minPages: 2 }),
      silence: "pay",
      refundWindowLedgers: 0,
      meter: { unit: "minute", unitPrice: "0.25" },
    };
    const resourceUrl = "https://seller.example/api/escrow-translate";

    const listing = buildBazaarListing({
      resourceUrl,
      route,
      config: cfg,
    });

    expect(PactwrightExtraSchema.parse(listing.pactwright)).toEqual(listing.pactwright);
    expect(BazaarPactwrightSchema.parse(listing.bazaar)).toEqual(listing.bazaar);

    // M2 omits refundVault by default.
    expect(listing.scheme).toBe("pact");
    expect(listing.pactwright.pactContract).toBe(PACT_CONTRACT);
    expect(listing.pactwright.refundVault).toBeUndefined();
    expect("refundVault" in listing.pactwright).toBe(false);
    expect(listing.pactwright.silence).toBe("pay");
    expect(listing.pactwright.meter).toEqual({ unit: "minute", unitPrice: "0.25" });
    expect(listing.bazaar.silence).toBe("pay");

    // Parity with buildPaymentRequired.
    const pr = buildPaymentRequired(route, {}, cfg, resourceUrl);
    expect(listing.pactwright).toEqual(pr.accepts[0]!.extra.pactwright);

    // Dual-mode M2 explicitly retains refundVault.
    const dualListing = buildBazaarListing({
      resourceUrl,
      route,
      config: cfg,
      dualMode: true,
      float: "100",
    });
    expect(dualListing.pactwright.pactContract).toBe(PACT_CONTRACT);
    expect(dualListing.pactwright.refundVault).toBe(REFUND_VAULT);
    expect(dualListing.bazaar.float).toBe("100");
    expect(PactwrightExtraSchema.parse(dualListing.pactwright)).toEqual(dualListing.pactwright);
  });

  it("supports M0 without a configured refundVault and M2 with default silence and deadlines", () => {
    const cfgNoVault = makeConfig({ refundVaultId: undefined });
    const m0 = buildBazaarListing({
      resourceUrl: "https://seller.example/m0",
      route: {
        mode: "exact-refund",
        price: "0.05",
        asset: "USDC",
        condition: () => ({ kind: "http.ok" }),
        refundWindowLedgers: 60,
      },
      config: cfgNoVault,
    });
    expect(m0.pactwright.refundVault).toBeUndefined();
    expect(m0.pactwright.pactContract).toBeUndefined();

    const m2 = buildBazaarListing({
      resourceUrl: "https://seller.example/m2",
      route: {
        mode: "escrow",
        price: "1",
        asset: "USDC",
        condition: () => ({ kind: "http.ok" }),
        refundWindowLedgers: 0,
      },
      config: cfgNoVault,
    });
    expect(m2.pactwright.silence).toBe("refund");
    expect(m2.pactwright.deadlines).toEqual({ verdictLedgers: 120, settleLedgers: 720 });
  });

  it("fails closed on invalid inputs (missing pactContract, bad URL, bad price, bad verifier, bad float, bad mode)", () => {
    const cfg = makeConfig();
    const baseRoute: PactRouteOptions<unknown> = {
      mode: "exact-refund",
      price: "0.25",
      asset: "USDC",
      condition: () => ({ kind: "http.ok" }),
      refundWindowLedgers: 100,
    };

    // Escrow without pactContractId.
    const cfgNoPact = makeConfig({ pactContractId: undefined });
    expect(() =>
      buildBazaarListing({
        resourceUrl: "https://seller.example/escrow",
        route: { ...baseRoute, mode: "escrow" },
        config: cfgNoPact,
      }),
    ).toThrow(/pactContractId/);

    // Invalid URLs and non-http(s) protocols.
    expect(() =>
      buildBazaarListing({ resourceUrl: "not-a-url", route: baseRoute, config: cfg }),
    ).toThrow(/invalid resourceUrl/);
    expect(() =>
      buildBazaarListing({ resourceUrl: "ftp://seller.example/a", route: baseRoute, config: cfg }),
    ).toThrow(/http or https/);

    // Negative, zero, or malformed prices.
    for (const badPrice of ["0", "0.0000000", "-1", "1.12345678", "abc"]) {
      expect(() =>
        buildBazaarListing({
          resourceUrl: "https://seller.example/a",
          route: { ...baseRoute, price: badPrice },
          config: cfg,
        }),
      ).toThrow();
    }

    // Invalid float.
    expect(() =>
      buildBazaarListing({
        resourceUrl: "https://seller.example/a",
        route: baseRoute,
        config: cfg,
        float: "-5.00",
      }),
    ).toThrow();

    // Invalid verifier hex key.
    expect(() =>
      buildBazaarListing({
        resourceUrl: "https://seller.example/a",
        route: baseRoute,
        config: { ...cfg, verifierPublicKey: "not-hex" },
      }),
    ).toThrow();

    // Negative refundWindowLedgers.
    expect(() =>
      buildBazaarListing({
        resourceUrl: "https://seller.example/a",
        route: { ...baseRoute, refundWindowLedgers: -1 },
        config: cfg,
      }),
    ).toThrow();

    // Invalid mode (e.g., M1 "upto" is forbidden).
    expect(() =>
      buildBazaarListing({
        resourceUrl: "https://seller.example/a",
        route: { ...baseRoute, mode: "upto" as unknown as "escrow" },
        config: cfg,
      }),
    ).toThrow();
  });
});
