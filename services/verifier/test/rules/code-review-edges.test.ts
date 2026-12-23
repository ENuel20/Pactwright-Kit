import { describe, expect, it } from "vitest";
import { decideCodeReview } from "../../src/rules/code-review.ts";
import { buildPaymentRequired } from "@pactwright-kit/seller";
import { resolveSellerConfig } from "@pactwright-kit/seller";
import { Keypair } from "@pactwright-kit/core";

const cap = 1_000_000n;
const condition = { kind: "code.review", minCoveragePct: 80, maxCriticalIssues: 0 };
const good = { syntaxValid: true, testsPassing: true, coveragePct: 90, criticalIssues: 0, notes: "ok" };

describe("code-review edge cases", () => {
  it("fails closed on empty review output and out-of-range values", () => {
    expect(decideCodeReview({} as never, condition, cap)).toEqual(expect.objectContaining({ verdict: "DENY", amount: 0n }));
    expect(decideCodeReview({ ...good, coveragePct: -1 }, condition, cap).verdict).toBe("DENY");
    expect(decideCodeReview({ ...good, coveragePct: 101 }, condition, cap).verdict).toBe("DENY");
    expect(decideCodeReview({ ...good, criticalIssues: -1 }, condition, cap).verdict).toBe("DENY");
    expect(decideCodeReview({ ...good, coveragePct: Number.NaN }, condition, cap).verdict).toBe("DENY");
  });

  it("pays pro rata for partial file coverage but never beyond the cap", () => {
    const d = decideCodeReview({ ...good, coveragePct: 40 }, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(500_000n);
    expect(d.amount).toBeLessThanOrEqual(cap);
    const full = decideCodeReview({ ...good, coveragePct: 100 }, condition, cap);
    expect(full.amount).toBe(cap);
  });

  it("denies false-positive severity claims and critical issues beyond the allowance", () => {
    expect(decideCodeReview({ ...good, criticalIssues: 1 }, condition, cap).verdict).toBe("DENY");
    expect(decideCodeReview({ ...good, criticalIssues: 1 }, { ...condition, maxCriticalIssues: 2 }, cap).verdict).toBe("ALLOW");
    expect(decideCodeReview({ ...good, criticalIssues: 3 }, { ...condition, maxCriticalIssues: 2 }, cap).verdict).toBe("DENY");
  });

  it("fails closed on model refusal readings and invalid conditions or zero cap", () => {
    expect(decideCodeReview({ ...good, testsPassing: false }, condition, cap).verdict).toBe("DENY");
    expect(decideCodeReview(good, { ...condition, minCoveragePct: 0 }, cap).verdict).toBe("DENY");
    expect(decideCodeReview(good, condition, 0n).verdict).toBe("DENY");
  });

  it("keeps verify.minAmount in the seller terms without bypassing the rule's cap", () => {
    const sellerAddress = Keypair.random().publicKey();
    const cfg = resolveSellerConfig({
      sellerAddress,
      deliverySecret: "01".repeat(32),
      verifierPublicKey: "11".repeat(32),
      verifierUrl: "https://verifier.example",
      usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      facilitatorUrl: "https://facilitator.example",
    });
    const pr = buildPaymentRequired(
      { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => condition, verify: { minAmount: "0.10" }, refundWindowLedgers: 100 },
      {},
      cfg,
      "https://seller.example/code",
    );
    expect(pr.accepts[0]!.extra.pactwright).toMatchObject({ verify: { minAmount: "0.10" } });
    const d = decideCodeReview({ ...good, coveragePct: 40 }, condition, 2_500_000n);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(1_250_000n);
    expect(d.amount).toBeLessThanOrEqual(2_500_000n);
  });
});
