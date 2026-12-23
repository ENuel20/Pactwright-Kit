/**
 * Framework-neutral x402 paywall for Pactwright routes. ROADMAP K-06.
 *
 * No payment → 402. A payment is verified and settled by the facilitator before the route runs,
 * so content is never served for a payment that didn't land. The `pact_id` comes from the chain
 * or is derived from the payer the facilitator verified, never taken from the client.
 */
import { conditionHash, pactBindingContract, pactId as derivePactId } from "@pactwright-kit/core";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  HTTPFacilitatorClient,
} from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { buildPaymentRequired } from "./payment-required.ts";
import type { PactRouteOptions, ResolvedSellerConfig } from "./pact.ts";

/** x402 v2 request header carrying the payment; `X-PAYMENT` is accepted as the v1 name. */
export const PAYMENT_HEADERS = ["payment-signature", "x-payment"] as const;
/** The u64 nonce the buyer used in its `pact_id`; required so the seller can derive the id. */
export const NONCE_HEADER = "x-pactwright-nonce";

export interface PaywallRequest {
  /** Absolute URL of the protected resource. */
  url: string;
  header(name: string): string | undefined;
}

export type PaywallOutcome =
  | { kind: "respond"; status: 402 | 409 | 502; headers: Record<string, string>; body: unknown }
  | { kind: "paid"; pactId: string; settlement: SettleResponse; headers: Record<string, string> };

export function facilitatorFor(cfg: ResolvedSellerConfig): FacilitatorClient {
  return new HTTPFacilitatorClient({
    url: cfg.facilitatorUrl,
    ...(cfg.facilitatorApiKey
      ? {
          createAuthHeaders: async () => {
            const h = { Authorization: `Bearer ${cfg.facilitatorApiKey}` };
            return { verify: h, settle: h, supported: h };
          },
        }
      : {}),
  });
}

/** What a thrown facilitator call means for the buyer. */
type FacilitatorFailure =
  /** The facilitator judged the payment and refused it: the buyer's problem, answered 402. */
  | { kind: "rejected"; reason: string }
  /** The facilitator refused the seller (401/403) or could not be reached: answered 502. */
  | { kind: "unavailable"; reason: string };

/**
 * The x402 client throws, rather than returns, for any non-2xx from the facilitator. A 4xx whose body
 * is a verdict on the payment (`isValid` / `success` false) is a rejection; a 401 or 403 means the
 * seller's own facilitator credentials are wrong; anything else (5xx, timeout, network) is an outage.
 */
export function classifyFacilitatorError(err: unknown): FacilitatorFailure {
  const e = (err ?? {}) as { statusCode?: unknown; invalidReason?: unknown; errorReason?: unknown; message?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : undefined;
  const reason = typeof e.invalidReason === "string" ? e.invalidReason : typeof e.errorReason === "string" ? e.errorReason : undefined;
  if (status === 401 || status === 403) return { kind: "unavailable", reason: reason ?? "facilitator_refused_seller" };
  if (status !== undefined && status >= 400 && status < 500 && reason) return { kind: "rejected", reason };
  return { kind: "unavailable", reason: reason ?? "facilitator_unreachable" };
}

function facilitatorUnavailable(stage: "verify" | "settle", reason: string): PaywallOutcome {
  // Before settle nothing moved. If settle itself failed we cannot know; a signed payment settles at
  // most once, so the buyer can safely retry the same request with the same payment.
  const body =
    stage === "verify"
      ? { error: "payment_not_processed", stage, reason, charged: false }
      : { error: "settlement_unconfirmed", stage, reason, charged: "unknown", retry: "send the same request with the same payment; it settles at most once" };
  console.warn(JSON.stringify({ level: "warn", msg: "facilitator call failed", stage, reason }));
  return { kind: "respond", status: 502, headers: {}, body };
}

function paymentRequired(pr: PaymentRequired, error?: string): PaywallOutcome {
  const body = error ? { ...pr, error } : pr;
  return { kind: "respond", status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(body) }, body };
}

/**
 * The requirement sent to `settle`. For an exact-refund payment it also names the pact (ADR-026): nothing
 * on-chain does, and the facilitator cannot derive the id (it never sees the nonce). The exact scheme
 * checks scheme, network, asset, amount and payee, never `extra`, so this changes nothing about the
 * payment; Studio recomputes the id from these fields and checks the transfer before showing the pact.
 * Escrow pacts are on-chain already and are sent unchanged.
 */
export function settleRequirement(requirement: PaymentRequirements, pactId: string, nonce: bigint, resourceUrl?: string): PaymentRequirements {
  if (requirement.scheme !== "exact") return requirement;
  const terms = requirement.extra.pactwright as Record<string, unknown> & { condition: Record<string, unknown> };
  return {
    ...requirement,
    extra: { ...requirement.extra, pactwright: { ...terms, pactId, nonce: nonce.toString(), conditionHash: conditionHash(terms.condition), ...(resourceUrl ? { resourceUrl } : {}) } },
  };
}

/**
 * Runs the paywall for one request. `isServed` lets the caller refuse a pact that already
 * received its content (checked before settling, so a repeat isn't charged twice).
 */
export async function processPayment<Req>(
  options: PactRouteOptions<Req>,
  raw: Req,
  req: PaywallRequest,
  cfg: ResolvedSellerConfig,
  facilitator: FacilitatorClient,
  isServed: (pactId: string) => boolean,
): Promise<PaywallOutcome> {
  const pr = buildPaymentRequired(options, raw, cfg, req.url);
  const header = PAYMENT_HEADERS.map((h) => req.header(h)).find(Boolean);
  if (!header) return paymentRequired(pr);

  let payload: PaymentPayload;
  try {
    payload = decodePaymentSignatureHeader(header);
  } catch {
    return paymentRequired(pr, "malformed payment header");
  }
  // Always verify against this route's own terms, never the ones the client echoes back.
  const requirement = pr.accepts.find(
    (r) => r.scheme === payload.accepted?.scheme && r.network === payload.accepted?.network,
  );
  if (!requirement) return paymentRequired(pr, "payment does not match an accepted scheme");

  const nonceHeader = req.header(NONCE_HEADER);
  if (!nonceHeader || !/^\d{1,20}$/.test(nonceHeader)) return paymentRequired(pr, `missing ${NONCE_HEADER}`);
  const nonce = BigInt(nonceHeader);

  let verified: Awaited<ReturnType<FacilitatorClient["verify"]>>;
  try {
    verified = await facilitator.verify(payload, requirement);
  } catch (err) {
    const failure = classifyFacilitatorError(err);
    return failure.kind === "rejected" ? paymentRequired(pr, failure.reason) : facilitatorUnavailable("verify", failure.reason);
  }
  if (!verified.isValid || !verified.payer) {
    return paymentRequired(pr, verified.invalidReason ?? "payment rejected");
  }
  const condition = (requirement.extra.pactwright as { condition: Record<string, unknown> }).condition;
  const binding = pactBindingContract(requirement.scheme === "pact" ? "escrow" : "exact-refund", {
    pactContract: cfg.pactContractId,
    token: requirement.asset,
  });
  const expectedId = derivePactId(binding, verified.payer, cfg.sellerAddress, nonce, conditionHash(condition));
  if (isServed(expectedId)) {
    return { kind: "respond", status: 409, headers: {}, body: { error: `pact ${expectedId} was already served` } };
  }

  let settlement: SettleResponse;
  try {
    settlement = await facilitator.settle(payload, settleRequirement(requirement, expectedId, nonce, pr.resource?.url));
  } catch (err) {
    const failure = classifyFacilitatorError(err);
    // A facilitator that judged the settlement and refused it moved nothing.
    return failure.kind === "rejected" ? paymentRequired(pr, failure.reason) : facilitatorUnavailable("settle", failure.reason);
  }
  if (!settlement.success) return paymentRequired(pr, settlement.errorReason ?? "settlement failed");

  // M2: the contract's own pact_id, which must equal the one the seller derived.
  const onChainId = (settlement.extensions?.pactwright as { pactId?: string } | undefined)?.pactId;
  if (requirement.scheme === "pact" && onChainId !== expectedId) {
    return paymentRequired(pr, "settled pact does not match the request's nonce");
  }
  return {
    kind: "paid",
    pactId: expectedId,
    settlement,
    headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settlement), "X-Pactwright-Pact": expectedId },
  };
}
