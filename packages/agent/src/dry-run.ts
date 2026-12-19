/**
 * Read-only pre-flight negotiation preview (`buyDryRun`, Issue #277):
 * Fetches the seller's 402 offer, validates `extra.pactwright` against
 * `PactwrightExtraSchema`, checks the gate and optional `BudgetGuard`, and
 * inspects deadlines and warnings — without ever invoking wallet signing or
 * facilitator `/settle`.
 */
import {
  PactwrightExtraSchema,
  conditionHash,
  fromStroops,
  nonceFromIdempotencyKey,
  toStroops,
  type Mode,
} from "@pactwright-kit/core";
import type { RankedListing } from "@pactwright-kit/adapters";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PactwrightConfig } from "./client.ts";
import { NONCE_HEADER } from "./buy.ts";
import type { BudgetGuard } from "./budget-guard.ts";

export interface BuyDryRunOptions {
  /** Optional condition frozen by the buyer; if set, must match the 402 condition hash. */
  condition?: Record<string, unknown>;
  /** Optional idempotency key used to derive `X-Pactwright-Nonce` for the probe request. */
  idempotencyKey?: string;
  request?: { method?: string; headers?: Record<string, string>; body?: string };
  fetchImpl?: typeof fetch;
  /** Optional client-side spending guardrail checked in read-only mode (spend is NOT recorded). */
  budgetGuard?: BudgetGuard;
}

export interface DryRunDeadlines {
  verdictLedgers?: number;
  settleLedgers?: number;
  refundWindowLedgers: number;
}

export interface BuyDryRunResult {
  mode: Mode;
  /** Decimal USDC cap requested by the seller's 402 offer. */
  cap: string;
  /** SHA-256 hash of the validated `extra.pactwright.condition`. */
  conditionHash: string;
  /** Payee Stellar address from the 402 requirement. */
  seller: string;
  /** Verifier URL advertised in `extra.pactwright.verifierUrl`. */
  verifierUrl: string;
  deadlines: DryRunDeadlines;
  /** True only if both the configured gate and optional `budgetGuard` allow the offer. */
  budgetAllowed: boolean;
  /** Advisory warnings surfaced during pre-flight inspection. */
  warnings: string[];
}

function parseRequirementStroops(rawAmount: unknown): bigint {
  if (typeof rawAmount !== "string" || !/^\d+$/.test(rawAmount)) {
    throw new Error(`Invalid 402 requirement amount: ${JSON.stringify(rawAmount)}`);
  }
  const stroops = BigInt(rawAmount);
  if (stroops <= 0n) {
    throw new Error(`Invalid 402 requirement amount: must be positive, got ${rawAmount}`);
  }
  return stroops;
}

/**
 * Fetches and validates a seller's 402 offer without signing or funding anything.
 * Fails closed on non-402 responses, malformed `extra.pactwright`, payee/price/condition
 * mismatches, or unsupported modes.
 */
export async function buyDryRun(
  config: PactwrightConfig,
  listing: RankedListing,
  options?: BuyDryRunOptions,
): Promise<BuyDryRunResult> {
  if (listing.mode !== "exact-refund" && listing.mode !== "escrow") {
    throw new Error(`Unsupported mode: ${(listing as { mode: string }).mode}`);
  }

  const listingCapStroops = toStroops(listing.price);
  const nonce = options?.idempotencyKey ? nonceFromIdempotencyKey(options.idempotencyKey) : 0n;
  const doFetch = options?.fetchImpl ?? config.fetchImpl ?? globalThis.fetch;

  // 1. Fetch the 402 offer only — never sign, never call /settle, never retry with payment.
  const first = await doFetch(listing.resourceUrl, {
    method: options?.request?.method ?? "POST",
    headers: { ...options?.request?.headers, [NONCE_HEADER]: nonce.toString() },
    body: options?.request?.body,
  });

  if (first.status !== 402) {
    throw new Error(`expected 402 Payment Required, got HTTP ${first.status}`);
  }

  const http = new x402HTTPClient(new x402Client());
  const paymentRequired = http.getPaymentRequiredResponse(
    (name) => first.headers.get(name),
    await first.json().catch(() => undefined),
  );

  // 2. Match scheme, seller, and cap.
  const scheme = listing.mode === "escrow" ? "pact" : "exact";
  const requirement = paymentRequired.accepts.find((r) => r.scheme === scheme);
  if (!requirement) {
    throw new Error(`seller does not accept the ${scheme} scheme`);
  }
  if (requirement.payTo !== listing.seller) {
    throw new Error("402 names a different payee than the listing");
  }

  const amountStroops = parseRequirementStroops(requirement.amount);
  if (amountStroops > listingCapStroops) {
    throw new Error("402 asks for more than the listing price");
  }
  const cap = fromStroops(amountStroops);

  // 3. Strictly validate extra.pactwright against PactwrightExtraSchema (fail closed).
  const parsedExtra = PactwrightExtraSchema.safeParse(requirement.extra?.pactwright);
  if (!parsedExtra.success) {
    const details = parsedExtra.error.issues
      .map((issue) => `${issue.path.join(".") || "pactwright"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid extra.pactwright: ${details}`);
  }
  const extra = parsedExtra.data;

  if (extra.mode !== listing.mode) {
    throw new Error(
      `402 extra.pactwright.mode (${extra.mode}) does not match listing mode (${listing.mode})`,
    );
  }

  const condHash = conditionHash(extra.condition);
  if (options?.condition !== undefined && conditionHash(options.condition) !== condHash) {
    throw new Error("402 names a different condition than the buyer froze");
  }

  const offeredPact =
    typeof requirement.extra?.pactContract === "string"
      ? requirement.extra.pactContract
      : extra.pactContract;
  if (
    listing.mode === "escrow" &&
    config.network.pactContract &&
    offeredPact !== config.network.pactContract
  ) {
    throw new Error("402 names a different pact contract than the configured one");
  }

  // 4. Inspect deadlines and collect advisory warnings.
  const warnings: string[] = [];
  const deadlines: DryRunDeadlines = {
    ...(extra.deadlines
      ? {
          verdictLedgers: extra.deadlines.verdictLedgers,
          settleLedgers: extra.deadlines.settleLedgers,
        }
      : {}),
    refundWindowLedgers: extra.refundWindowLedgers,
  };

  if (extra.mode === "escrow" && !extra.deadlines) {
    warnings.push("Seller omitted deadlines in extra.pactwright; client defaults will apply.");
  }
  if (
    extra.mode === "escrow" &&
    extra.deadlines &&
    extra.deadlines.settleLedgers <= extra.deadlines.verdictLedgers
  ) {
    warnings.push(
      `settleLedgers (${extra.deadlines.settleLedgers}) must exceed verdictLedgers (${extra.deadlines.verdictLedgers}).`,
    );
  }
  if (extra.silence === "pay") {
    warnings.push(
      "Silence policy is 'pay': if the verifier is silent, funds remain locked until settle_deadline.",
    );
  }
  if (extra.mode === "exact-refund") {
    warnings.push("Mode 'exact-refund' (M0) relies on seller-cooperative refunds, not escrow.");
  }
  if (extra.verify?.minAmount) {
    const minStroops = toStroops(extra.verify.minAmount);
    if (amountStroops < minStroops) {
      warnings.push(
        `Offer cap (${cap} USDC) is below verify.minAmount (${extra.verify.minAmount} USDC); receipt-only without verifier verdict.`,
      );
    }
  }

  // 5. Evaluate budget gate and optional BudgetGuard (read-only: never records spend).
  let budgetAllowed = true;
  const gateRes = await config.adapters.gate.approveBudget({
    agent: config.wallet.address(),
    amount: cap,
    asset: "USDC",
  });
  if (!gateRes.approved) {
    budgetAllowed = false;
    warnings.push("Budget approval rejected by gate.");
  }

  if (options?.budgetGuard) {
    const guardDecision = options.budgetGuard.check({
      amount: cap,
      seller: requirement.payTo,
      mode: extra.mode,
    });
    if (!guardDecision.allowed) {
      budgetAllowed = false;
      warnings.push(`BudgetGuard rejected offer: ${guardDecision.reason}`);
    }
  }

  return {
    mode: extra.mode,
    cap,
    conditionHash: condHash,
    seller: requirement.payTo,
    verifierUrl: extra.verifierUrl,
    deadlines,
    budgetAllowed,
    warnings,
  };
}
