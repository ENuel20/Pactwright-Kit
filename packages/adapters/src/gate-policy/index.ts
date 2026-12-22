/** A declarative local Gate: auto-approve small pacts to allowlisted sellers, escalate everything else. */
import { StellarAddress, toStroops } from "@pactwright-kit/core";
import type { Mode } from "@pactwright-kit/core";
import type { BudgetRequest, BudgetResult, Gate } from "../types.ts";

export interface GatePolicyOptions {
  /** The most a single request may ask for and still be auto-approved, in USDC (inclusive). */
  autoApproveMaxUsdc: string;
  /** When set, only these sellers are auto-approved. An empty list approves no seller. */
  allowedSellers?: readonly string[];
  /** When set, only these modes are auto-approved. An empty list approves no mode. */
  allowedModes?: readonly Mode[];
  /** Asked for every request the rules do not auto-approve. Without one those requests are denied. */
  fallback?: Gate;
}

/**
 * Every configured rule must pass for a request to be approved here; any other request goes to
 * `fallback` (a human gate, say) or, with none, is denied. It fails closed: a malformed request, a
 * missing seller or mode under a rule that needs it, or a non-USDC asset is denied without asking
 * the fallback, and a fallback that throws propagates, so nothing is approved by accident.
 */
export class GatePolicy implements Gate {
  private readonly maxStroops: bigint;
  private readonly allowedSellers?: ReadonlySet<string>;
  private readonly allowedModes?: ReadonlySet<Mode>;
  private readonly fallback?: Gate;

  constructor(options: GatePolicyOptions) {
    // Parsed once, so a bad configuration fails at startup and not in the middle of a purchase.
    this.maxStroops = toStroops(options.autoApproveMaxUsdc);
    if (options.allowedSellers) {
      for (const seller of options.allowedSellers) {
        if (!StellarAddress.safeParse(seller).success) {
          throw new Error(`allowedSellers: ${JSON.stringify(seller)} is not a Stellar address`);
        }
      }
      this.allowedSellers = new Set(options.allowedSellers);
    }
    if (options.allowedModes) {
      for (const mode of options.allowedModes) {
        if (mode !== "exact-refund" && mode !== "escrow") {
          throw new Error(`allowedModes: ${JSON.stringify(mode)} is not a pact mode`);
        }
      }
      this.allowedModes = new Set(options.allowedModes);
    }
    this.fallback = options.fallback;
  }

  async approveBudget(request: BudgetRequest): Promise<BudgetResult> {
    const verdict = this.evaluate(request);
    if (verdict === "approve") {
      // Auto-approval moves no money, so there is no funding transaction.
      return { approved: true };
    }
    if (verdict === "escalate" && this.fallback) return this.fallback.approveBudget(request);
    return { approved: false };
  }

  private evaluate(request: BudgetRequest): "approve" | "escalate" | "deny" {
    if (request.asset !== "USDC") return "deny";
    let requested: bigint;
    try {
      requested = toStroops(request.amount);
    } catch {
      return "deny";
    }
    if (requested > this.maxStroops) return "escalate";
    if (this.allowedSellers && !(typeof request.seller === "string" && this.allowedSellers.has(request.seller))) {
      return "escalate";
    }
    if (this.allowedModes && !(typeof request.mode === "string" && this.allowedModes.has(request.mode))) {
      return "escalate";
    }
    return "approve";
  }
}
