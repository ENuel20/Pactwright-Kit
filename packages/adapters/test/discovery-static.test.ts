import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PactwrightSchemaError, type PactwrightExtra } from "@pactwright-kit/core";
import { DiscoveryStatic, type StaticSellerEntry } from "../src/index.ts";

const SELLER_A = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO";
const SELLER_B = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const SELLER_C = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";

function makeExtra(overrides?: Partial<PactwrightExtra>): PactwrightExtra {
  return {
    version: 2,
    mode: "exact-refund",
    condition: { kind: "document.translation", targetLang: "es" },
    deliveryKey: "11".repeat(32),
    verifier: "22".repeat(32),
    verifierUrl: "https://verifier.pactwright.test",
    refundWindowLedgers: 17280,
    ...overrides,
  };
}

const sampleEntries: StaticSellerEntry[] = [
  {
    resourceUrl: "https://internal-a.corp/api/translate",
    seller: SELLER_A,
    price: "0.25",
    refundFloat: "50.00",
    description: "Spanish document translation",
    extra: makeExtra({
      mode: "exact-refund",
      condition: { kind: "document.translation", targetLang: "es" },
    }),
  },
  {
    resourceUrl: "https://internal-b.corp/api/ocr",
    seller: SELLER_B,
    price: "1.00",
    description: "Structured JSON invoice extraction",
    extra: makeExtra({
      mode: "escrow",
      silence: "refund",
      condition: { kind: "json.schema", schema: { type: "object" } },
      verifier: "33".repeat(32),
    }),
  },
  {
    resourceUrl: "https://internal-c.corp/api/translate-pro",
    seller: SELLER_C,
    price: "5.00",
    extra: makeExtra({
      mode: "escrow",
      silence: "pay",
      refundWindowLedgers: 8640,
      condition: { kind: "document.translation", targetLang: "de" },
      verifier: "44".repeat(32),
    }),
  },
];

const tempDirs: string[] = [];

function writeTempCatalog(payload: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "pw-static-catalog-"));
  tempDirs.push(dir);
  const filePath = join(dir, "catalog.json");
  writeFileSync(
    filePath,
    typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
    "utf8",
  );
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("DiscoveryStatic", () => {
  it("searches an in-memory catalog by text, mode, conditionKind, and maxPrice/maxCap", async () => {
    const discovery = new DiscoveryStatic({ listings: sampleEntries });

    const byQuery = await discovery.search({ query: "translate" });
    expect(byQuery).toHaveLength(2);
    expect(byQuery.map((l) => l.seller)).toEqual([SELLER_A, SELLER_C]);

    const byDesc = await discovery.search({ query: "invoice" });
    expect(byDesc).toHaveLength(1);
    expect(byDesc[0]?.seller).toBe(SELLER_B);

    const byModeAndCap = await discovery.search({
      query: "",
      modes: ["escrow"],
      maxCap: "1.50",
    });
    expect(byModeAndCap).toHaveLength(1);
    expect(byModeAndCap[0]?.resourceUrl).toBe("https://internal-b.corp/api/ocr");
    expect(byModeAndCap[0]?.silence).toBe("refund");

    const byKindAndMaxPrice = await discovery.search({
      query: "",
      conditionKind: "document.translation",
      maxPrice: "1.00",
    });
    expect(byKindAndMaxPrice).toHaveLength(1);
    expect(byKindAndMaxPrice[0]?.seller).toBe(SELLER_A);
    expect(byKindAndMaxPrice[0]?.refundFloat).toBe("50.00");

    const noKindMatch = await discovery.search({
      query: "",
      conditionKind: "code.review",
    });
    expect(noKindMatch).toHaveLength(0);
  });

  it("loads both array and { listings } JSON files via filePath and fromFile()", async () => {
    const arrayFile = writeTempCatalog(sampleEntries);
    const fromArray = DiscoveryStatic.fromFile(arrayFile);
    expect(await fromArray.search({ query: "" })).toHaveLength(3);

    const objFile = writeTempCatalog({ listings: [sampleEntries[0]] });
    const fromObj = new DiscoveryStatic({ filePath: objFile });
    const results = await fromObj.search({ query: "" });
    expect(results).toHaveLength(1);
    expect(results[0]?.resourceUrl).toBe("https://internal-a.corp/api/translate");
  });

  it("returns fresh copies so callers cannot mutate catalog state", async () => {
    const discovery = new DiscoveryStatic({ listings: [sampleEntries[0]] });
    const first = await discovery.search({ query: "" });
    first[0]!.price = "999.00";
    const second = await discovery.search({ query: "" });
    expect(second[0]?.price).toBe("0.25");
  });

  it("rejects invalid seller entry in static JSON at load time with clear field path", () => {
    const badExtraFile = writeTempCatalog({
      listings: [
        sampleEntries[0],
        {
          ...sampleEntries[1],
          extra: {
            ...sampleEntries[1]!.extra,
            version: 1, // invalid: must be literal 2
          },
        },
      ],
    });

    expect(() => DiscoveryStatic.fromFile(badExtraFile)).toThrow(PactwrightSchemaError);
    expect(() => DiscoveryStatic.fromFile(badExtraFile)).toThrow(/listings\[1\]\.extra\.version/);

    const badSellerFile = writeTempCatalog([
      {
        ...sampleEntries[0],
        seller: "NOT_A_STELLAR_ADDRESS",
      },
    ]);
    expect(() => DiscoveryStatic.fromFile(badSellerFile)).toThrow(/\[0\]\.seller/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], price: "-5.00" }],
        }),
    ).toThrow(/\[0\]\.price/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], refundFloat: "abc" }],
        }),
    ).toThrow(/\[0\]\.refundFloat/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], description: 123 }],
        }),
    ).toThrow(/\[0\]\.description/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], resourceUrl: "ftp://internal.corp/file" }],
        }),
    ).toThrow(/\[0\]\.resourceUrl/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], resourceUrl: "not a url" }],
        }),
    ).toThrow(/\[0\]\.resourceUrl/);

    expect(
      () =>
        new DiscoveryStatic({
          listings: [{ ...sampleEntries[0], resourceUrl: 42 }],
        }),
    ).toThrow(/\[0\]\.resourceUrl/);

    expect(() => new DiscoveryStatic({ listings: ["not-an-object"] })).toThrow(/\[0\]/);
  });

  it("fails closed on invalid constructor options, missing file, malformed JSON, or invalid root shape", () => {
    expect(() => new DiscoveryStatic(null as never)).toThrow(PactwrightSchemaError);
    expect(() => new DiscoveryStatic({})).toThrow(PactwrightSchemaError);
    expect(() => new DiscoveryStatic({ filePath: "/tmp/a.json", listings: [] })).toThrow(
      PactwrightSchemaError,
    );
    expect(() => new DiscoveryStatic({ filePath: "   " })).toThrow(PactwrightSchemaError);
    expect(() => DiscoveryStatic.fromFile("/nonexistent/path/catalog.json")).toThrow(
      PactwrightSchemaError,
    );

    const malformedFile = writeTempCatalog("{ not valid json");
    expect(() => DiscoveryStatic.fromFile(malformedFile)).toThrow(PactwrightSchemaError);

    const wrongRootFile = writeTempCatalog({ wrongKey: [] });
    expect(() => DiscoveryStatic.fromFile(wrongRootFile)).toThrow(PactwrightSchemaError);
  });
});
