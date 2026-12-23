/**
 * The seller's answer to a non-delivery challenge (ADR-020, ADR-025).
 *
 * When a buyer asks for a verdict without a delivery receipt, the verifier asks the seller. A `2xx` with
 * the receipt means "delivered"; a `2xx` without one is the seller admitting it took payment and did not
 * deliver, and the verifier signs a DENY. Any other answer means no verdict.
 *
 * That last rule is what makes this safe to run. A seller that does not know about a pact (a restart
 * wiped an in-memory ledger, or the pact was served by another instance) answers 404, never "not
 * delivered": forgetting must never turn into a refund of something that was delivered. So the ledger
 * records only two facts it is sure of, each written at the moment it happens: a receipt it signed, and
 * a paid request it answered with something other than success.
 */
import type { Request, RequestHandler, Response } from "express";
import type { Context, Handler } from "hono";

export type DeliveryRecord =
  /** The seller answered 2xx and signed this receipt over the body. */
  | { kind: "delivered"; receipt: string; at: string }
  /** Payment was accepted, and the seller answered with this non-2xx status. */
  | { kind: "not-delivered"; status: number; at: string };

/**
 * Where a seller keeps what it delivered. The default is in memory, which forgets on restart; that is
 * safe (a forgotten pact answers 404, not "not delivered") but means a buyer's non-delivery claim on a
 * forgotten pact gets no verdict. Production sellers should give `pact()` a durable ledger.
 */
export interface DeliveryLedger {
  record(pactId: string, record: DeliveryRecord): void | Promise<void>;
  lookup(pactId: string): DeliveryRecord | null | Promise<DeliveryRecord | null>;
}

export class MemoryDeliveryLedger implements DeliveryLedger {
  private readonly records = new Map<string, DeliveryRecord>();

  record(pactId: string, record: DeliveryRecord): void {
    const key = pactId.toLowerCase();
    // A delivery is never overwritten by a later failure for the same pact: once delivered, it was delivered.
    if (this.records.get(key)?.kind === "delivered" && record.kind !== "delivered") return;
    this.records.set(key, record);
  }

  lookup(pactId: string): DeliveryRecord | null {
    return this.records.get(pactId.toLowerCase()) ?? null;
  }
}

/** The ledger `pact()` and `pactHono()` use when given none. */
export const defaultDeliveryLedger = new MemoryDeliveryLedger();

const PACT_ID = /^[0-9a-f]{64}$/i;

export interface ChallengeAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** Pure: what to answer a challenge body with. Shared by both frameworks and their tests. */
export async function answerChallenge(body: unknown, ledger: DeliveryLedger): Promise<ChallengeAnswer> {
  const request = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (request.type !== "non_delivery_challenge") {
    return { status: 400, body: { error: 'expected {"type": "non_delivery_challenge", "pactId": "<64 hex>"}' } };
  }
  const pactId = typeof request.pactId === "string" ? request.pactId : "";
  if (!PACT_ID.test(pactId)) return { status: 400, body: { error: "pactId must be 64 hexadecimal characters" } };

  let record: DeliveryRecord | null;
  try {
    record = await ledger.lookup(pactId);
  } catch {
    // An unreadable ledger is not knowledge of non-delivery: no verdict.
    return { status: 503, body: { error: "the delivery ledger could not be read" } };
  }
  if (!record) return { status: 404, body: { error: "this seller has no record of that pact" } };
  if (record.kind === "delivered") return { status: 200, body: { pactId: pactId.toLowerCase(), deliveryReceipt: record.receipt } };
  return { status: 200, body: { pactId: pactId.toLowerCase(), delivered: false, status: record.status } };
}

/** Express handler for the seller's challenge endpoint. Mount it with `express.json()` on a POST route. */
export function challengeHandler(ledger: DeliveryLedger = defaultDeliveryLedger): RequestHandler {
  return (req: Request, res: Response): void => {
    answerChallenge(req.body, ledger)
      .then((answer) => {
        res.status(answer.status).json(answer.body);
      })
      .catch(() => {
        res.status(503).json({ error: "the challenge could not be answered" });
      });
  };
}

/** Hono handler for the seller's challenge endpoint. */
export function challengeHandlerHono(ledger: DeliveryLedger = defaultDeliveryLedger): Handler {
  return async (c: Context) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = null;
    }
    const answer = await answerChallenge(body, ledger);
    return c.json(answer.body, answer.status as 200);
  };
}

/** Records the outcome of a paid request. Never throws into the response path. */
export async function recordDelivery(ledger: DeliveryLedger, pactId: string, status: number, receipt: string | null): Promise<void> {
  const at = new Date().toISOString();
  try {
    await ledger.record(pactId, receipt ? { kind: "delivered", receipt, at } : { kind: "not-delivered", status, at });
  } catch (err) {
    // A failed write leaves the pact unknown, which answers 404 and so can never cause a wrong DENY.
    console.warn(`delivery ledger: could not record pact ${pactId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
