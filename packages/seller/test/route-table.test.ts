import { describe, it, expect } from "vitest";
import { toStroops } from "@pactwright-kit/core";
import { createRoutePricingTable, RouteTableError, type RoutePricingEntry } from "../src/route-table.ts";

const VALID_REFUND_VAULT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const VALID_PACT_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

describe("createRoutePricingTable (#239)", () => {
  it("validates M0 and M2 routes, converts decimal USDC via core/amounts.ts, and matches requests", () => {
    const table = createRoutePricingTable<{ lang?: string }>([
      {
        pattern: "/v1/translate",
        method: "POST",
        mode: "exact-refund",
        amount: "0.25",
        refundVault: VALID_REFUND_VAULT,
        refundWindowLedgers: 720,
        verify: { minAmount: "0.10" },
        condition: (req) => ({ kind: "document.translation", target: req.lang ?? "es" }),
      },
      {
        pattern: "/v1/reports/:reportId",
        method: "GET",
        mode: "escrow",
        amount: "12.5000001",
        pactContract: VALID_PACT_CONTRACT,
        verify: { minAmount: "12.5000001" },
        deadlines: { verdictLedgers: 120, settleLedgers: 720 },
        silence: "refund",
        meter: { unit: "minute", unitPrice: "0.05" },
        condition: { kind: "json.schema", schema: { type: "object" } },
      },
    ]);

    expect(table.routes).toHaveLength(2);
    expect(table.routes[0]!.amount).toBe("0.25");
    expect(table.routes[0]!.amountStroops).toBe(toStroops("0.25"));
    expect(table.routes[0]!.minAmountStroops).toBe(toStroops("0.1"));
    expect(table.routes[1]!.amountStroops).toBe(125_000_001n);
    expect(table.routes[1]!.meter?.unitPriceStroops).toBe(500_000n);

    const m0Match = table.match("/v1/translate?foo=1", "POST");
    expect(m0Match).not.toBeNull();
    expect(m0Match!.route.mode).toBe("exact-refund");
    expect(m0Match!.route.condition({ lang: "fr" })).toEqual({ kind: "document.translation", target: "fr" });

    const m2Match = table.match("/v1/reports/rep-42", "GET");
    expect(m2Match).not.toBeNull();
    expect(m2Match!.params).toEqual({ reportId: "rep-42" });
    expect(m2Match!.route.toPactRouteOptions().price).toBe("12.5000001");

    // Wrong HTTP method does not match
    expect(table.match("/v1/translate", "GET")).toBeNull();
    expect(table.match("/v1/unknown", "GET")).toBeNull();
  });

  it("allows same path pattern for distinct HTTP methods", () => {
    const table = createRoutePricingTable([
      {
        pattern: "/v1/items/:id",
        method: "GET",
        mode: "exact-refund",
        amount: "0.01",
        refundVault: VALID_REFUND_VAULT,
        condition: { kind: "http.ok" },
      },
      {
        pattern: "/v1/items/:id",
        method: "POST",
        mode: "escrow",
        amount: "1.00",
        pactContract: VALID_PACT_CONTRACT,
        condition: { kind: "http.ok" },
      },
    ]);

    expect(table.match("/v1/items/99", "GET")?.route.mode).toBe("exact-refund");
    expect(table.match("/v1/items/99", "POST")?.route.mode).toBe("escrow");
  });

  it("fails fast if amount <= 0 or decimal precision exceeds 7 digits", () => {
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/zero",
          mode: "exact-refund",
          amount: "0",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(RouteTableError);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/negative",
          mode: "exact-refund",
          amount: "-1.00",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(RouteTableError);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/too-precise",
          mode: "exact-refund",
          amount: "0.00000001",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(RouteTableError);
  });

  it("fails fast if verify.minAmount > amount or verify.minAmount is invalid", () => {
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/min-exceeds",
          mode: "exact-refund",
          amount: "1.00",
          verify: { minAmount: "1.0000001" },
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/cannot exceed amount/);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/min-negative",
          mode: "exact-refund",
          amount: "1.00",
          verify: { minAmount: "-0.01" },
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(RouteTableError);
  });

  it("enforces mode-specific required fields (refundVault for M0, pactContract for M2) and rejects unsupported modes", () => {
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/m0-no-vault",
          mode: "exact-refund",
          amount: "0.50",
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/requires a valid Stellar refundVault/);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/m2-no-contract",
          mode: "escrow",
          amount: "2.00",
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/requires a valid Stellar pactContract/);

    // Rejects M1 ("upto") strictly per ARCHITECTURE_ESSENTIALS
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/m1-forbidden",
          mode: "upto" as unknown as RoutePricingEntry["mode"],
          amount: "1.00",
          pactContract: VALID_PACT_CONTRACT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/invalid mode/);

    // Rejects metering on M0
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/m0-metered",
          mode: "exact-refund",
          amount: "1.00",
          refundVault: VALID_REFUND_VAULT,
          meter: { unit: "minute", unitPrice: "0.1" },
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/metering is only supported in "escrow" mode/);
  });

  it("detects exact duplicate routes and overlapping static vs parameterized routes", () => {
    // Exact duplicate
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/translate",
          method: "POST",
          mode: "exact-refund",
          amount: "0.25",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
        {
          pattern: "/v1/translate",
          method: "POST",
          mode: "exact-refund",
          amount: "0.50",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/duplicate route/);

    // Structurally identical parameter route with different param names
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/users/:id",
          method: "GET",
          mode: "exact-refund",
          amount: "0.25",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
        {
          pattern: "/v1/users/:userId",
          method: "GET",
          mode: "exact-refund",
          amount: "0.50",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/duplicate route/);

    // Overlapping static vs parameterized route
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/users/me",
          method: "GET",
          mode: "exact-refund",
          amount: "0.25",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
        {
          pattern: "/v1/users/:id",
          method: "GET",
          mode: "exact-refund",
          amount: "0.50",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/overlapping route/);

    // Wildcard method "*" overlaps with specific method on conflicting pattern
    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/:resource/info",
          mode: "exact-refund",
          amount: "0.25",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
        {
          pattern: "/v1/users/:action",
          method: "POST",
          mode: "exact-refund",
          amount: "0.50",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/overlapping route/);
  });

  it("fails closed on invalid inputs (empty table, malformed patterns, invalid deadlines, invalid condition)", () => {
    expect(() => createRoutePricingTable([])).toThrow(RouteTableError);
    expect(() => createRoutePricingTable(null as unknown as RoutePricingEntry[])).toThrow(RouteTableError);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "no-leading-slash",
          mode: "exact-refund",
          amount: "1",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/must start with "\/"/);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/:id/:id",
          mode: "exact-refund",
          amount: "1",
          refundVault: VALID_REFUND_VAULT,
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/duplicate parameter/);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/bad-deadlines",
          mode: "escrow",
          amount: "1",
          pactContract: VALID_PACT_CONTRACT,
          deadlines: { verdictLedgers: 120, settleLedgers: 0 },
          condition: { kind: "http.ok" },
        },
      ]),
    ).toThrow(/deadlines must specify positive integer/);

    expect(() =>
      createRoutePricingTable([
        {
          pattern: "/v1/bad-condition",
          mode: "exact-refund",
          amount: "1",
          refundVault: VALID_REFUND_VAULT,
          condition: null as unknown as Record<string, unknown>,
        },
      ]),
    ).toThrow(/condition must be a function or plain object/);
  });
});
