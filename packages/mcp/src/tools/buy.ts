import { z } from "zod";
import type { RankedListing } from "@pactwright-kit/adapters";
import type { ToolDefinition } from "../tool.ts";

const input = z.object({
  resourceUrl: z.string().url(),
  condition: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string(),
  price: z.string().optional(),
  seller: z.string().optional(),
  mode: z.enum(["exact-refund", "escrow"]).optional(),
});

export const buyTool: ToolDefinition<typeof input> = {
  name: "pactwright_buy",
  description: "Buy from a seller under a frozen condition; returns the response and pact ID.",
  // `idempotencyKey` stops a retry buying twice — the same key derives the same nonce and the same
  // pact, and the seller's second answer is a 409 that `agent.buy` throws on
  // (packages/agent/src/buy.ts). A repeat call therefore has no further effect but does not return
  // the first result either, so it is not the equivalence the hint promises a host.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: {
      resourceUrl: { type: "string", description: "The seller URL to invoke" },
      condition: { type: "object", description: "Frozen contract condition" },
      idempotencyKey: { type: "string", description: "Idempotency key for request" },
      price: { type: "string", description: "Price in USDC" },
      seller: { type: "string", description: "Seller Stellar address" },
      mode: { type: "string", enum: ["exact-refund", "escrow"] },
    },
    required: ["resourceUrl", "condition", "idempotencyKey"],
  },
  handler: async (args, context) => {
    if (!context?.agent) {
      throw new Error("Pactwright agent runtime is not initialized");
    }
    const listing: RankedListing = {
      resourceUrl: args.resourceUrl,
      seller: args.seller ?? "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
      price: args.price ?? "1.00",
      mode: args.mode ?? "exact-refund",
      verifier: "02".repeat(32),
      refundWindowLedgers: 17280,
      score: 1.0,
    };
    const pact = await context.agent.buy(listing, {
      condition: args.condition,
      idempotencyKey: args.idempotencyKey,
    });
    context.pacts?.set(pact.terms.pactId.toLowerCase(), {
      terms: pact.terms,
      ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}),
      ...(pact.paymentTx ? { paymentTx: pact.paymentTx } : {}),
    });
    return {
      pactId: pact.terms.pactId,
      terms: pact.terms,
      deliveryReceipt: pact.deliveryReceipt,
      paymentTx: pact.paymentTx,
      body: Buffer.from(pact.body).toString("utf8"),
    };
  },
};
