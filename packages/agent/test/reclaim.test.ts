import { describe, expect, it, vi } from "vitest";
import type { PactSubmitOptions, PactSubmitResult } from "@pactwright-kit/contracts-client/submit";
import type { PactwrightConfig } from "../src/client.ts";
import type { PactChainReader, RawPact } from "../src/pact-read.ts";
import { checkReleaseEligibility, reclaimExpiredPact } from "../src/reclaim.ts";

const PACT_ID = "ab".repeat(32);
const PACT_CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const BUYER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const SELLER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBR2V";

const basePact: RawPact = {
  state: 1, // Funded
  buyer: BUYER,
  seller: SELLER,
  cap: 10_000_000n,
  allowedAmount: 0n,
  paidToSeller: 0n,
  returnedToBuyer: 0n,
  openedLedger: 100,
  verdictDeadline: 200,
  settleDeadline: 500,
  silence: 1, // Silence::Refund
  metered: false,
  verdictRecorded: false,
};

function makeConfig(overrides: Partial<PactwrightConfig> = {}): PactwrightConfig {
  return {
    network: {
      network: "testnet",
      passphrase: "Test SDF Network ; September 2015",
      rpcUrl: "https://soroban-testnet.stellar.org",
      usdcSac: USDC_SAC,
      pactContract: PACT_CONTRACT,
      receiptAnchor: PACT_CONTRACT,
      facilitatorUrl: "https://facilitator.example",
    },
    wallet: {
      address: () => BUYER,
      signAuthEntry: vi.fn(),
    },
    verifierUrl: "https://verifier.example",
    adapters: {
      discovery: { search: vi.fn(async () => []) },
      reputation: { rank: vi.fn(async () => []) },
      gate: { approveBudget: vi.fn(async () => ({ approved: true })) },
      verifier: {
        requestVerdict: vi.fn(),
        verifyEnvelope: vi.fn(async () => true),
      },
    },
    ...overrides,
  };
}

function makeReader(pact: RawPact | null, ledger: number): PactChainReader {
  return {
    getPact: vi.fn(async () => pact),
    latestLedger: vi.fn(async () => ledger),
  };
}

describe("reclaimExpiredPact (#279)", () => {
  describe("eligible conditions (submits release via /pact/submit)", () => {
    it("1. reclaims Denied pact immediately even before deadlines", async () => {
      const submitFn = vi.fn<
        (
          fn: "release",
          args: Array<{ toXDR(): Buffer }>,
          options: PactSubmitOptions,
        ) => Promise<PactSubmitResult>
      >(async () => ({ transaction: "cc".repeat(32), function: "release", feeStroops: 100 }));

      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, state: 3 }, 150),
        submitFn,
      });

      expect(res).toMatchObject({
        reclaimed: true,
        pactId: PACT_ID,
        condition: "denied",
        state: "denied",
        ledger: 150,
        transaction: "cc".repeat(32),
        feeStroops: 100,
      });
      expect(submitFn).toHaveBeenCalledTimes(1);
      expect(submitFn.mock.calls[0]![0]).toBe("release");
      expect(submitFn.mock.calls[0]![2]).toMatchObject({
        facilitatorUrl: "https://facilitator.example",
        network: "stellar:testnet",
        pactContractId: PACT_CONTRACT,
      });
    });

    it("2. reclaims Funded Silence::Refund pact strictly past verdict_deadline", async () => {
      const submitFn = vi.fn(async () => ({
        transaction: "dd".repeat(32),
        function: "release" as const,
      }));

      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, state: 1, silence: 1, metered: false }, 201),
        submitFn,
      });

      expect(res).toMatchObject({
        reclaimed: true,
        condition: "verdict_deadline_silence_refund",
        state: "funded",
        ledger: 201,
        transaction: "dd".repeat(32),
      });
      expect(submitFn).toHaveBeenCalledTimes(1);
    });

    it("3a. reclaims Allowed pact strictly past settle_deadline", async () => {
      const submitFn = vi.fn(async () => ({
        transaction: "ee".repeat(32),
        function: "release" as const,
      }));

      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, state: 2 }, 501),
        submitFn,
      });

      expect(res).toMatchObject({
        reclaimed: true,
        condition: "settle_deadline_expired",
        state: "allowed",
        ledger: 501,
        transaction: "ee".repeat(32),
      });
      expect(submitFn).toHaveBeenCalledTimes(1);
    });

    it("3b. reclaims Funded Silence::Pay pact strictly past settle_deadline", async () => {
      const submitFn = vi.fn(async () => ({
        transaction: "ff".repeat(32),
        function: "release" as const,
      }));

      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, state: 1, silence: 2 }, 501),
        submitFn,
      });

      expect(res).toMatchObject({
        reclaimed: true,
        condition: "settle_deadline_expired",
        state: "funded",
        ledger: 501,
        transaction: "ff".repeat(32),
      });
      expect(submitFn).toHaveBeenCalledTimes(1);
    });
  });

  describe("ineligible early or terminal calls (never calls submitFn)", () => {
    it("does NOT release Silence::Pay pact between verdict_deadline and settle_deadline", async () => {
      const submitFn = vi.fn();

      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, state: 1, silence: 2 }, 350),
        submitFn,
      });

      expect(res.reclaimed).toBe(false);
      expect(res.state).toBe("funded");
      expect(res.reason).toMatch(/Silence::Pay/);
      expect(submitFn).not.toHaveBeenCalled();
    });

    it.each([
      [
        "Funded Silence::Refund exactly at verdict_deadline (strict >)",
        { state: 1, silence: 1 },
        200,
      ],
      ["Funded Silence::Refund before verdict_deadline", { state: 1, silence: 1 }, 150],
      ["Funded Silence::Pay at settle_deadline (strict >)", { state: 1, silence: 2 }, 500],
      [
        "Funded metered past verdict_deadline before settle_deadline",
        { state: 1, metered: true },
        300,
      ],
      ["Allowed at settle_deadline (strict >)", { state: 2 }, 500],
      ["Settled terminal pact", { state: 4 }, 9999],
      ["Released terminal pact", { state: 5 }, 9999],
    ] as const)("%s does not submit", async (_label, patch, ledger) => {
      const submitFn = vi.fn();
      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader({ ...basePact, ...patch }, ledger),
        submitFn,
      });
      expect(res.reclaimed).toBe(false);
      expect(submitFn).not.toHaveBeenCalled();
    });

    it("returns reclaimed: false without submitting when pact is not found on-chain", async () => {
      const submitFn = vi.fn();
      const res = await reclaimExpiredPact(makeConfig(), PACT_ID, {
        chainReader: makeReader(null, 300),
        submitFn,
      });
      expect(res).toMatchObject({ reclaimed: false, pactId: PACT_ID, ledger: 300 });
      expect(res.reason).toMatch(/not found/);
      expect(submitFn).not.toHaveBeenCalled();
    });
  });

  describe("fail-closed negative / invalid inputs", () => {
    it("rejects malformed pactId before reading the chain or submitting", async () => {
      const reader = makeReader(basePact, 999);
      const submitFn = vi.fn();

      await expect(
        reclaimExpiredPact(makeConfig(), "not-a-valid-hex-id", { chainReader: reader, submitFn }),
      ).rejects.toThrow(/Invalid pactId/);

      expect(reader.getPact).not.toHaveBeenCalled();
      expect(submitFn).not.toHaveBeenCalled();
    });

    it("fails closed in checkReleaseEligibility on negative ledger, unknown state, or unknown silence", () => {
      expect(checkReleaseEligibility(basePact, -1).eligible).toBe(false);
      expect(checkReleaseEligibility({ ...basePact, state: 99 }, 999).eligible).toBe(false);
      expect(checkReleaseEligibility({ ...basePact, silence: 3 }, 999).eligible).toBe(false);
    });

    it("fails closed when pactContract or facilitatorUrl is missing for an eligible pact", async () => {
      const cfgNoContract = makeConfig();
      delete cfgNoContract.network.pactContract;

      await expect(
        reclaimExpiredPact(cfgNoContract, PACT_ID, {
          chainReader: makeReader({ ...basePact, state: 3 }, 150),
          submitFn: vi.fn(),
        }),
      ).rejects.toThrow(/pactContract is not configured/);

      const cfgNoFac = makeConfig();
      cfgNoFac.network.facilitatorUrl = "";

      await expect(
        reclaimExpiredPact(cfgNoFac, PACT_ID, {
          chainReader: makeReader({ ...basePact, state: 3 }, 150),
          submitFn: vi.fn(),
        }),
      ).rejects.toThrow(/facilitatorUrl is not configured/);
    });
  });
});
