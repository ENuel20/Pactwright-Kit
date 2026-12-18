import { z } from "zod";
import { PactTermsSchema } from "@pactwright-kit/core";
import type { ToolDefinition } from "../tool.ts";

const evidence = z.object({
  uri: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  mimeType: z.string().min(1),
});

const input = z.object({
  pactId: z.string().regex(/^[0-9a-fA-F]{64}$/, "a pact id is 64 hexadecimal characters"),
  evidence: z.array(evidence).min(1, "a dispute needs at least one evidence item"),
  /** For a pact bought in another session; otherwise the terms this server saw at purchase are used. */
  terms: PactTermsSchema.optional(),
  deliveryReceipt: z.string().optional(),
});

export const disputeTool: ToolDefinition<typeof input> = {
  name: "pactwright_dispute",
  description:
    "Ask the verifier for a fresh verdict on a pact inside its refund window, as the next free dispute milestone. " +
    "The verifier judges evidence, not argument: pass evidence items it can load from its evidence bucket. " +
    "Returns the signed verdict; the seller's refund hook acts on a DENY.",
  // Files a new, signed verdict each call (dispute-1, dispute-2, ...): not read-only, not idempotent.
  // It cannot move money by itself, so not destructive; it calls the verifier, so open-world.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: {
      pactId: { type: "string", description: "Pact ID, 64 hex characters" },
      evidence: {
        type: "array",
        description: "Evidence the verifier can load: items under its evidence bucket",
        items: {
          type: "object",
          properties: { uri: { type: "string" }, sha256: { type: "string" }, mimeType: { type: "string" } },
          required: ["uri", "sha256", "mimeType"],
        },
      },
      terms: { type: "object", description: "The pact's terms, for a pact not bought through this server" },
      deliveryReceipt: { type: "string", description: "The seller's X-Pactwright-Delivery header, if not bought through this server" },
    },
    required: ["pactId", "evidence"],
  },
  handler: async (args, context) => {
    if (!context?.agent) throw new Error("Pactwright agent runtime is not initialized");
    const id = args.pactId.toLowerCase();
    const known = context.pacts?.get(id);
    const terms = args.terms ?? known?.terms;
    if (!terms) {
      throw new Error(`nothing was filed: this server did not buy pact ${id}, so pass its terms (the verifier checks them against the chain)`);
    }
    if (terms.pactId.toLowerCase() !== id) throw new Error("nothing was filed: the terms are for a different pact");
    const receipt = args.deliveryReceipt ?? known?.deliveryReceipt;
    const result = await context.agent.dispute({ terms, evidence: args.evidence, ...(receipt ? { deliveryReceipt: receipt } : {}) });
    return { filed: true, pactId: id, ...result };
  },
};
