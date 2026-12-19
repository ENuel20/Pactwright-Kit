import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import {
  ReputationBookerBob,
  computeWeightedReputation,
  type PactHistoryRecord,
  type SellerListing,
} from "../src/index.ts";

describe("Reputation weighting anti-self-dealing & edge cases (P9-01, P9-03, #289)", () => {
  const seller = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
  const otherSeller = "GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVTOO";
  const FIXED_CURRENT_LEDGER = 100_000;

  function makeBuyer(index: number): string {
    return `G${String(index).padStart(55, "A")}`;
  }

  function makePactId(seed: string): string {
    return seed.padEnd(64, "0").slice(0, 64);
  }

  it("returns defined neutral baseline for seller with 0 pacts (no NaN division-by-zero)", () => {
    const res = computeWeightedReputation(seller, [], FIXED_CURRENT_LEDGER);

    expect(res).toEqual({
      seller,
      score: 0,
      uniqueBuyers: 0,
      totalVolume: 0,
      ageLedgers: 0,
      selfDealingExcluded: 0,
      washTradingPenalty: 0,
    });
    expect(Number.isNaN(res.score)).toBe(false);
  });

  it("returns neutral baseline when history contains only other sellers' pacts", () => {
    const history: PactHistoryRecord[] = [
      {
        pactId: makePactId("other1"),
        seller: otherSeller,
        buyer: makeBuyer(1),
        amount: "50.00",
        ledgerSeq: 50_000,
        verdict: "allow",
      },
    ];

    const res = computeWeightedReputation(seller, history, FIXED_CURRENT_LEDGER);
    expect(res).toEqual({
      seller,
      score: 0,
      uniqueBuyers: 0,
      totalVolume: 0,
      ageLedgers: 0,
      selfDealingExcluded: 0,
      washTradingPenalty: 0,
    });
  });

  it("strictly excludes buyer == seller self-dealing (including case-insensitive matches)", () => {
    const selfOnlyHistory: PactHistoryRecord[] = [
      {
        pactId: makePactId("self1"),
        seller,
        buyer: seller,
        amount: "500.00",
        ledgerSeq: 10_000,
        verdict: "allow",
      },
      {
        pactId: makePactId("self2"),
        seller: seller.toLowerCase(),
        buyer: seller.toUpperCase(),
        amount: "500.00",
        ledgerSeq: 20_000,
        verdict: "allow",
      },
    ];

    const res = computeWeightedReputation(seller, selfOnlyHistory, FIXED_CURRENT_LEDGER);
    expect(res).toEqual({
      seller,
      score: 0,
      uniqueBuyers: 0,
      totalVolume: 0,
      ageLedgers: 0,
      selfDealingExcluded: 2,
      washTradingPenalty: 50,
    });
  });

  it("ranks 10 unique buyers dramatically higher than 1 buyer repeating 100 micro-pacts", () => {
    const repeatBuyer = makeBuyer(1);
    const microPacts: PactHistoryRecord[] = Array.from({ length: 100 }, (_, i) => ({
      pactId: makePactId(`micro_${i}`),
      seller,
      buyer: repeatBuyer,
      amount: "0.01",
      ledgerSeq: 90_000 + i,
      verdict: "allow",
    }));

    const tenUniqueBuyers: PactHistoryRecord[] = Array.from({ length: 10 }, (_, i) => ({
      pactId: makePactId(`uniq_${i}`),
      seller,
      buyer: makeBuyer(i + 1),
      amount: "10.00",
      ledgerSeq: 50_000 + i * 100,
      verdict: "allow",
    }));

    const washRes = computeWeightedReputation(seller, microPacts, FIXED_CURRENT_LEDGER);
    const organicRes = computeWeightedReputation(seller, tenUniqueBuyers, FIXED_CURRENT_LEDGER);

    // Wash-trader deterministic expectations:
    // uniqueScore=3.5, successScore=35, ageLedgers=10_000 -> ageScore=3, volume=1 -> volumeScore=0.15
    // washPenalty = round((1.0 - 0.4) * 60) = 36 => raw = 5.65 => score = 6
    expect(washRes).toEqual({
      seller,
      score: 6,
      uniqueBuyers: 1,
      totalVolume: 1,
      ageLedgers: 10_000,
      selfDealingExcluded: 0,
      washTradingPenalty: 36,
    });

    // Organic deterministic expectations:
    // uniqueScore=35, successScore=35, ageLedgers=50_000 -> ageScore=15, volume=100 -> volumeScore=15
    // washPenalty = 0 => score = 100
    expect(organicRes).toEqual({
      seller,
      score: 100,
      uniqueBuyers: 10,
      totalVolume: 100,
      ageLedgers: 50_000,
      selfDealingExcluded: 0,
      washTradingPenalty: 0,
    });

    expect(organicRes.score).toBeGreaterThan(washRes.score);
  });

  it("computes deterministic age weighting across stale, established, recent, and future ledger references", () => {
    const establishedHistory: PactHistoryRecord[] = [
      {
        pactId: makePactId("est_1"),
        seller,
        buyer: makeBuyer(1),
        amount: "20.00",
        ledgerSeq: 50_000,
        verdict: "allow",
      },
      {
        pactId: makePactId("est_2"),
        seller,
        buyer: makeBuyer(2),
        amount: "20.00",
        ledgerSeq: 80_000,
        verdict: "allow",
      },
    ];

    const recentHistory: PactHistoryRecord[] = [
      {
        pactId: makePactId("rec_1"),
        seller,
        buyer: makeBuyer(1),
        amount: "20.00",
        ledgerSeq: 99_500,
        verdict: "allow",
      },
      {
        pactId: makePactId("rec_2"),
        seller,
        buyer: makeBuyer(2),
        amount: "20.00",
        ledgerSeq: 99_900,
        verdict: "allow",
      },
    ];

    const futureLedgerHistory: PactHistoryRecord[] = [
      {
        pactId: makePactId("fut_1"),
        seller,
        buyer: makeBuyer(1),
        amount: "20.00",
        ledgerSeq: 120_000,
        verdict: "allow",
      },
    ];

    const established = computeWeightedReputation(seller, establishedHistory, FIXED_CURRENT_LEDGER);
    const recent = computeWeightedReputation(seller, recentHistory, FIXED_CURRENT_LEDGER);
    const future = computeWeightedReputation(seller, futureLedgerHistory, FIXED_CURRENT_LEDGER);

    // Same buyers, volume, verdict; established seller gets full 15 age points vs ~0.15 for recent
    expect(established.ageLedgers).toBe(50_000);
    expect(established.score).toBe(63); // 7 + 35 + 15 + 6 = 63
    expect(recent.ageLedgers).toBe(500);
    expect(recent.score).toBe(48); // 7 + 35 + 0.15 + 6 = 48.15 -> 48
    expect(established.score).toBeGreaterThan(recent.score);

    // Future ledgerSeq is clamped to ageLedgers = 0
    expect(future.ageLedgers).toBe(0);
    expect(future.score).toBe(42); // 3.5 + 35 + 0 + 3 = 41.5 -> 42
  });

  it("handles invalid inputs fail-closed without NaN, negative volume, or inflated age", () => {
    const emptySeller = computeWeightedReputation("", [
      {
        pactId: makePactId("bad_seller"),
        seller: "",
        buyer: makeBuyer(1),
        amount: "10.00",
        ledgerSeq: 50_000,
        verdict: "allow",
      },
    ]);
    expect(emptySeller.score).toBe(0);

    const malformedHistory: PactHistoryRecord[] = [
      {
        pactId: makePactId("bad_amt_1"),
        seller,
        buyer: makeBuyer(1),
        amount: "-9999.00",
        ledgerSeq: -500,
        verdict: "deny",
      },
      {
        pactId: makePactId("bad_amt_2"),
        seller,
        buyer: makeBuyer(2),
        amount: "not-a-number",
        ledgerSeq: Number.NaN,
        verdict: "deny",
      },
      {
        pactId: makePactId("bad_amt_3"),
        seller,
        buyer: makeBuyer(3),
        amount: "Infinity",
        ledgerSeq: Number.POSITIVE_INFINITY,
        verdict: "deny",
      },
    ];

    const res = computeWeightedReputation(seller, malformedHistory, FIXED_CURRENT_LEDGER);
    expect(res.totalVolume).toBe(0);
    expect(res.ageLedgers).toBe(0);
    expect(Number.isFinite(res.score)).toBe(true);
    expect(res.score).toBe(11); // uniqueScore = 3 * 3.5 = 10.5 -> 11; 0 success, 0 age, 0 volume

    const negativeCurrentLedger = computeWeightedReputation(seller, malformedHistory, -100);
    expect(negativeCurrentLedger.ageLedgers).toBe(0);
    expect(Number.isFinite(negativeCurrentLedger.score)).toBe(true);
  });

  describe("ReputationBookerBob edge cases and fail-closed fallbacks", () => {
    const verifier = "02".repeat(32);

    function makeListing(overrides: Partial<SellerListing> = {}): SellerListing {
      return {
        resourceUrl: "https://seller.test/api",
        seller: Keypair.random().publicKey(),
        mode: "exact-refund",
        price: "1.00",
        verifier,
        refundWindowLedgers: 100,
        ...overrides,
      };
    }

    it("returns empty array without calling API when listings is empty", async () => {
      const fetchImpl = vi.fn() as unknown as typeof fetch;
      const bb = new ReputationBookerBob({
        bookerBobApiUrl: "https://bookerbob.mock.internal",
        fetchImpl,
      });

      const ranked = await bb.rank([]);
      expect(ranked).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("falls back safely to baseline scores on HTTP 500, timeout, or malformed JSON without NaN", async () => {
      const escrowListing = makeListing({ mode: "escrow" });
      const exactWithValidFloat = makeListing({ mode: "exact-refund", refundFloat: "100.00" });
      const exactWithInvalidFloat = makeListing({
        mode: "exact-refund",
        refundFloat: "not-a-float",
      });
      const exactWithNegativeFloat = makeListing({ mode: "exact-refund", refundFloat: "-500.00" });

      const failureFetchers: Array<typeof fetch> = [
        (async () => new Response("Internal Server Error", { status: 500 })) as typeof fetch,
        (async () => {
          throw new DOMException("Timeout", "AbortError");
        }) as typeof fetch,
        (async () => new Response("{invalid-json", { status: 200 })) as typeof fetch,
        (async () =>
          new Response(JSON.stringify({ scores: null }), { status: 200 })) as typeof fetch,
      ];

      for (const fetchImpl of failureFetchers) {
        const bb = new ReputationBookerBob({
          bookerBobApiUrl: "https://bookerbob.mock.internal",
          fetchImpl,
        });

        const ranked = await bb.rank([
          exactWithInvalidFloat,
          exactWithNegativeFloat,
          exactWithValidFloat,
          escrowListing,
        ]);

        expect(ranked).toHaveLength(4);
        for (const item of ranked) {
          expect(Number.isFinite(item.score)).toBe(true);
          expect(item.score).toBeGreaterThanOrEqual(0);
        }

        // Escrow baseline (80) > valid float 100 (60) > invalid/negative float (50)
        expect(ranked[0]?.seller).toBe(escrowListing.seller);
        expect(ranked[0]?.score).toBe(80);
        expect(ranked[1]?.seller).toBe(exactWithValidFloat.seller);
        expect(ranked[1]?.score).toBe(60);
        expect(ranked[2]?.score).toBe(50);
        expect(ranked[3]?.score).toBe(50);
      }
    });
  });
});
