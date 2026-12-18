/**
 * The network's money and the `pact` contract, modelled in memory. A model of the contract's rules (state
 * machine, strict deadlines, who gets paid), not the contract: the Soroban tests in pactwright-contracts
 * are the authority, and `releaseNow` in @pactwright-kit/agent is pinned to the same rule.
 */
import { randomBytes } from "node:crypto";
import { fromStroops, toStroops } from "@pactwright-kit/core";
import { releaseNow, type RawPact } from "@pactwright-kit/agent";

export const ESCROW_ACCOUNT = "pact-contract";

export class UsdcLedger {
  private readonly balances = new Map<string, bigint>();

  fund(address: string, amount: string): void {
    this.balances.set(address, this.stroops(address) + toStroops(amount));
  }
  stroops(address: string): bigint {
    return this.balances.get(address) ?? 0n;
  }
  /** Decimal USDC, e.g. "9.99". */
  balance(address: string): string {
    return fromStroops(this.stroops(address));
  }
  transfer(from: string, to: string, amount: bigint): void {
    if (amount < 0n) throw new Error("a transfer cannot be negative");
    if (this.stroops(from) < amount) throw new Error(`${from} holds ${this.balance(from)} USDC, less than ${fromStroops(amount)}`);
    this.balances.set(from, this.stroops(from) - amount);
    this.balances.set(to, this.stroops(to) + amount);
  }
}

export const randomTx = () => randomBytes(32).toString("hex");

export interface ChainPact extends RawPact {
  pactId: string;
  conditionHash: string;
}

/** Escrow pacts and the ledger clock. */
export class PactChain {
  ledger = 1_000;
  private readonly pacts = new Map<string, ChainPact>();

  constructor(private readonly usdc: UsdcLedger) {}

  /** Moves the clock forward, as the network closing ledgers would. */
  advance(ledgers: number): number {
    if (!Number.isInteger(ledgers) || ledgers < 0) throw new Error("advance takes a whole number of ledgers");
    this.ledger += ledgers;
    return this.ledger;
  }

  get(pactId: string): ChainPact | null {
    return this.pacts.get(pactId.toLowerCase()) ?? null;
  }

  /** `open`: the buyer's cap moves into escrow. */
  open(p: Omit<ChainPact, "state" | "allowedAmount" | "paidToSeller" | "returnedToBuyer" | "openedLedger" | "verdictRecorded">): ChainPact {
    const id = p.pactId.toLowerCase();
    if (this.pacts.has(id)) throw new Error(`pact ${id} already exists`);
    this.usdc.transfer(p.buyer, ESCROW_ACCOUNT, p.cap);
    const pact: ChainPact = { ...p, pactId: id, state: 1, allowedAmount: 0n, paidToSeller: 0n, returnedToBuyer: 0n, openedLedger: this.ledger, verdictRecorded: false };
    this.pacts.set(id, pact);
    return pact;
  }

  /** `record_verdict`: one per pact, only while funded and before the verdict deadline. */
  recordVerdict(pactId: string, verdict: "ALLOW" | "DENY", amount: bigint): ChainPact {
    const p = this.must(pactId);
    if (p.state !== 1) throw new Error(`pact ${p.pactId} is not waiting for a verdict`);
    if (this.ledger > p.verdictDeadline) throw new Error(`pact ${p.pactId} is past its verdict deadline`);
    if (amount < 0n || amount > p.cap) throw new Error("the verdict amount is outside the cap");
    p.verdictRecorded = true;
    if (verdict === "ALLOW") {
      p.state = 2;
      p.allowedAmount = amount;
    } else {
      p.state = 3;
    }
    return p;
  }

  /**
   * `settle` (the seller's call): pays `actual` (default: all that is allowed) to the seller and the rest of
   * the cap to the buyer, before the settle deadline. A funded pact whose silence policy is `pay` can settle
   * once its verdict deadline passes, for up to the whole cap.
   */
  settle(pactId: string, actual?: bigint): ChainPact {
    const p = this.must(pactId);
    if (p.metered) throw new Error(`pact ${p.pactId} is metered; it closes through the meter`);
    if (this.ledger > p.settleDeadline) throw new Error(`pact ${p.pactId} is past its settle deadline`);
    if (p.state === 1 && p.silence === 2 && this.ledger > p.verdictDeadline) p.allowedAmount = p.cap;
    else if (p.state !== 2) throw new Error(`pact ${p.pactId} cannot settle in its current state`);
    const amount = actual ?? p.allowedAmount;
    if (amount <= 0n || amount > p.allowedAmount) throw new Error("settle amount must be positive and at most the allowed amount");
    this.pay(p, amount, p.cap - amount);
    p.state = 4;
    return p;
  }

  /** `release`: anyone may call it; it succeeds exactly when the contract's release rule says so. */
  release(pactId: string): ChainPact {
    const p = this.must(pactId);
    const rule = releaseNow(p, this.ledger);
    if (!rule.now) throw new Error(`release is not open for pact ${p.pactId}: ${rule.why}`);
    // Every release returns the whole cap to the buyer (lifecycle.rs `release`).
    this.pay(p, 0n, p.cap);
    p.state = 5;
    return p;
  }

  private pay(p: ChainPact, toSeller: bigint, toBuyer: bigint): void {
    if (toSeller > 0n) this.usdc.transfer(ESCROW_ACCOUNT, p.seller, toSeller);
    if (toBuyer > 0n) this.usdc.transfer(ESCROW_ACCOUNT, p.buyer, toBuyer);
    p.paidToSeller += toSeller;
    p.returnedToBuyer += toBuyer;
  }

  private must(pactId: string): ChainPact {
    const p = this.get(pactId);
    if (!p) throw new Error(`no pact ${pactId}`);
    return p;
  }
}
