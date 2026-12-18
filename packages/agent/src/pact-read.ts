/**
 * Reads one pact from the `pact` contract, and says what the buyer can do about it (ROADMAP K-26).
 *
 * Nothing here is invented: a pact the contract does not have is `found: false` with the reason, and a
 * read that fails throws. Exact-refund (M0) pacts are a plain USDC transfer with no contract state, so
 * they are always `found: false` here; their record is the payment transaction and the certificate.
 */
import { Client, rpc } from "@pactwright-kit/contracts-client";
import { fromStroops } from "@pactwright-kit/core";
import type { PactwrightConfig } from "./client.ts";

/** The contract's `Pact`, reduced to what a buyer needs. Amounts in stroops. */
export interface RawPact {
  state: number;
  buyer: string;
  seller: string;
  cap: bigint;
  allowedAmount: bigint;
  paidToSeller: bigint;
  returnedToBuyer: bigint;
  openedLedger: number;
  verdictDeadline: number;
  settleDeadline: number;
  /** 1 Refund, 2 Pay. */
  silence: number;
  metered: boolean;
  verdictRecorded: boolean;
}

export interface PactChainReader {
  /** Null when the contract has no pact with this id. Throws when the chain cannot be read. */
  getPact(pactIdHex: string): Promise<RawPact | null>;
  latestLedger(): Promise<number>;
}

export type OnChainState = "funded" | "allowed" | "denied" | "settled" | "released";

export type PactStatus =
  | {
      found: true;
      pactId: string;
      mode: "escrow";
      state: OnChainState;
      buyer: string;
      seller: string;
      /** Decimal USDC. */
      cap: string;
      allowedAmount: string;
      paidToSeller: string;
      returnedToBuyer: string;
      openedLedger: number;
      verdictDeadline: number;
      settleDeadline: number;
      silence: "refund" | "pay";
      metered: boolean;
      verdictRecorded: boolean;
      /** The ledger this read was checked against. */
      ledger: number;
      /** Whether `release` (which anyone may call) would succeed now, and why. */
      release: { now: boolean; why: string };
    }
  | { found: false; pactId: string; reason: string };

const STATES: Record<number, OnChainState> = { 1: "funded", 2: "allowed", 3: "denied", 4: "settled", 5: "released" };

/**
 * The contract's release rule (ROADMAP XC-18 vectors), judged at `ledger`. Conservative: the deadline
 * comparisons are strict, as on-chain, against the latest closed ledger, so "not yet" may be one ledger
 * early but "now" is never wrong.
 */
export function releaseNow(p: RawPact, ledger: number): { now: boolean; why: string } {
  const state = STATES[p.state];
  if (state === "settled" || state === "released") return { now: false, why: `the pact is ${state}; nothing is left to release` };
  if (state === "denied") return { now: true, why: "the verifier denied it; release returns the cap to the buyer" };
  // Released pacts always return the whole cap to the buyer (lifecycle.rs `release`), allowed or not.
  if (ledger > p.settleDeadline) return { now: true, why: `past the settle deadline (ledger ${p.settleDeadline}); release returns the cap to the buyer` };
  if (state === "funded" && !p.metered && p.silence === 1 && ledger > p.verdictDeadline) {
    return { now: true, why: `no verdict by the verdict deadline (ledger ${p.verdictDeadline}) and the silence policy is refund; release returns the cap to the buyer` };
  }
  if (state === "funded" && !p.metered && p.silence === 1) {
    return { now: false, why: `waiting for a verdict; if none is recorded, release opens after ledger ${p.verdictDeadline}` };
  }
  return { now: false, why: `release opens after the settle deadline, ledger ${p.settleDeadline}` };
}

export async function readPact(reader: PactChainReader, pactId: string): Promise<PactStatus> {
  const id = pactId.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) return { found: false, pactId, reason: "a pact id is 64 hexadecimal characters" };
  const [raw, ledger] = await Promise.all([reader.getPact(id), reader.latestLedger()]);
  if (!raw) {
    return {
      found: false,
      pactId: id,
      reason:
        "the pact contract has no pact with this id. Escrow pacts appear once the payment settles; " +
        "exact-refund pacts are a plain transfer with no contract state (check the payment transaction and the certificate).",
    };
  }
  const state = STATES[raw.state];
  if (!state) throw new Error(`the contract returned an unknown state ${raw.state} for pact ${id}`);
  return {
    found: true,
    pactId: id,
    mode: "escrow",
    state,
    buyer: raw.buyer,
    seller: raw.seller,
    cap: fromStroops(raw.cap),
    allowedAmount: fromStroops(raw.allowedAmount),
    paidToSeller: fromStroops(raw.paidToSeller),
    returnedToBuyer: fromStroops(raw.returnedToBuyer),
    openedLedger: raw.openedLedger,
    verdictDeadline: raw.verdictDeadline,
    settleDeadline: raw.settleDeadline,
    silence: raw.silence === 2 ? "pay" : "refund",
    metered: raw.metered,
    verdictRecorded: raw.verdictRecorded,
    ledger,
    release: releaseNow(raw, ledger),
  };
}

/** Reads the configured `pact` contract over Soroban RPC. */
export function rpcPactReader(config: PactwrightConfig): PactChainReader {
  const contractId = config.network.pactContract;
  if (!contractId) throw new Error("no pact contract is configured (network.pactContract / PACT_CONTRACT_ID), so no pact can be read");
  const allowHttp = config.network.rpcUrl.startsWith("http://");
  const client = new Client({ contractId, networkPassphrase: config.network.passphrase, rpcUrl: config.network.rpcUrl, allowHttp });
  const server = new rpc.Server(config.network.rpcUrl, { allowHttp });
  return {
    async getPact(id) {
      const tx = await client.get_pact({ pact_id: Buffer.from(id, "hex") });
      // A contract error (NotFound) is "no such pact"; a failed read threw above.
      if (tx.result.isErr()) return null;
      const p = tx.result.unwrap();
      return {
        state: Number(p.state),
        buyer: p.buyer,
        seller: p.seller,
        cap: BigInt(p.cap),
        allowedAmount: BigInt(p.allowed_amount),
        paidToSeller: BigInt(p.paid_to_seller),
        returnedToBuyer: BigInt(p.returned_to_buyer),
        openedLedger: Number(p.opened_ledger),
        verdictDeadline: Number(p.verdict_deadline),
        settleDeadline: Number(p.settle_deadline),
        silence: Number(p.silence),
        metered: p.meter.tag !== "None",
        verdictRecorded: p.envelope_hash !== undefined && p.envelope_hash !== null,
      };
    },
    async latestLedger() {
      return (await server.getLatestLedger()).sequence;
    },
  };
}
