import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  McpError,
  type GetPromptResult,
  type Prompt,
  type PromptArgument,
} from "@modelcontextprotocol/sdk/types.js";
import { DecimalAmount, Hex64, ModeSchema } from "@pactwright-kit/core";
import { z } from "zod";

export interface PromptDefinition<Args extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  arguments: PromptArgument[];
  schema: Args;
  buildMessages: (args: z.infer<Args>) => GetPromptResult["messages"];
}

const safePurchaseSchema = z.object({
  query: z.string().trim().min(1, "query is required"),
  maxPrice: DecimalAmount.optional(),
  mode: ModeSchema.optional(),
});

const verifyReceiptSchema = z.object({
  pactId: Hex64,
  deliveryReceipt: z.string().trim().min(1).optional(),
});

const triageDisputeSchema = z.object({
  pactId: Hex64,
  reason: z.string().trim().min(1, "reason is required"),
  evidenceUri: z.string().trim().min(1).optional(),
});

export const safePurchasePrompt: PromptDefinition<typeof safePurchaseSchema> = {
  name: "safe-purchase",
  description:
    "Step-by-step protocol for safely discovering sellers, previewing 402 terms, checking budget headroom, and executing a Pactwright purchase.",
  arguments: [
    {
      name: "query",
      description: "Service or capability to purchase (e.g. 'document translation').",
      required: true,
    },
    {
      name: "maxPrice",
      description: "Optional maximum budget in decimal USDC (e.g. '1.00').",
      required: false,
    },
    {
      name: "mode",
      description: "Optional preferred pact mode ('exact-refund' or 'escrow').",
      required: false,
    },
  ],
  schema: safePurchaseSchema,
  buildMessages: (args) => {
    const budgetClause = args.maxPrice
      ? ` Enforce a strict maximum price of ${args.maxPrice} USDC.`
      : "";
    const modeClause = args.mode ? ` Prefer sellers supporting the "${args.mode}" mode.` : "";

    return [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            `Safely purchase "${args.query}" using Pactwright.${budgetClause}${modeClause}`,
            "",
            "Follow these steps in order before committing any funds:",
            "1. Call `pactwright_find_sellers` with the query (and `maxPrice` if specified) to discover ranked sellers and inspect reputation/scores.",
            "2. For each shortlisted seller URL, call `pactwright_preview_offer` (read-only) to inspect the HTTP 402 `PactwrightExtra` v2 terms: price, mode (`exact-refund` vs `escrow`), verifier key, refund window, and condition.",
            "3. Verify that the offer fits within budget headroom and that the frozen condition matches the required deliverable. If confirmation is required, present the previewed terms to the user before paying.",
            "4. Call `pactwright_buy` with a unique `idempotencyKey`, the verified `resourceUrl`, and the exact frozen `condition`.",
            "5. After purchase, check the returned `deliveryReceipt` and call `pactwright_get_pact` to confirm pact state. Once terminal, retrieve the proof via `pactwright_get_certificate`.",
          ].join("\n"),
        },
      },
    ];
  },
};

export const verifyReceiptPrompt: PromptDefinition<typeof verifyReceiptSchema> = {
  name: "verify-receipt",
  description:
    "Step-by-step workflow to inspect a seller delivery receipt and verify pact status or certificate after purchase.",
  arguments: [
    {
      name: "pactId",
      description: "64-character lowercase hexadecimal pact ID.",
      required: true,
    },
    {
      name: "deliveryReceipt",
      description: "Optional raw X-Pactwright-Delivery header returned by the seller.",
      required: false,
    },
  ],
  schema: verifyReceiptSchema,
  buildMessages: (args) => {
    const receiptLine = args.deliveryReceipt
      ? `Delivery receipt header provided: \`${args.deliveryReceipt}\`.`
      : "No delivery receipt header was provided; inspect the pact record for any recorded receipt.";

    return [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            `Verify delivery and settlement status for pact \`${args.pactId}\`.`,
            receiptLine,
            "",
            "Follow these steps:",
            "1. Call `pactwright_get_pact` with `pactId` to read on-chain escrow state (or local exact-refund purchase metadata, including whether a delivery receipt was recorded).",
            "2. Confirm that the `X-Pactwright-Delivery` receipt is present and matches the delivered body hash and seller delivery key.",
            "3. If the pact is terminal (`settled`, `released`, or `refunded`), call `pactwright_get_certificate` to fetch the anchored receipt certificate.",
            "4. If the delivery receipt is missing or the delivered output fails the frozen condition within the refund window, do not assume success; prepare evidence and escalate to `pactwright_dispute`.",
          ].join("\n"),
        },
      },
    ];
  },
};

export const triageDisputePrompt: PromptDefinition<typeof triageDisputeSchema> = {
  name: "triage-dispute",
  description:
    "Step-by-step workflow for triaging a failed or non-conforming delivery and filing a Pactwright dispute with verifiable evidence.",
  arguments: [
    {
      name: "pactId",
      description: "64-character lowercase hexadecimal pact ID.",
      required: true,
    },
    {
      name: "reason",
      description:
        "Concise description of how the delivery failed or violated the frozen condition.",
      required: true,
    },
    {
      name: "evidenceUri",
      description: "Optional URI of the evidence item uploaded to the verifier's evidence bucket.",
      required: false,
    },
  ],
  schema: triageDisputeSchema,
  buildMessages: (args) => {
    const evidenceLine = args.evidenceUri
      ? `Candidate evidence URI: \`${args.evidenceUri}\`.`
      : "No evidence URI provided yet; gather at least one evidence item (URI, sha256, mimeType) accessible to the verifier before filing.";

    return [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            `Triage a potential dispute for pact \`${args.pactId}\`.`,
            `Reported issue: ${args.reason}`,
            evidenceLine,
            "",
            "Follow these steps:",
            "1. Call `pactwright_get_pact` with `pactId` to inspect current state, mode, deadlines, and whether the pact is still inside its refund window or eligible for release.",
            "2. Confirm the pact is not already terminal. If it is already terminal, call `pactwright_get_certificate` to inspect the final outcome instead of filing a dispute.",
            "3. Verify you have concrete evidence items (`uri`, `sha256`, `mimeType`) that the verifier can load from its evidence bucket — the verifier judges evidence, not free-form argument.",
            "4. Call `pactwright_dispute` with `pactId`, `evidence`, and (if the pact was bought in another session) `terms` and `deliveryReceipt`.",
            "5. Report the verifier's signed verdict (`ALLOW` or `DENY`), milestone, and envelope reference back to the user.",
          ].join("\n"),
        },
      },
    ];
  },
};

export const prompts: readonly PromptDefinition[] = [
  safePurchasePrompt,
  verifyReceiptPrompt,
  triageDisputePrompt,
];

export function listPrompts(): Prompt[] {
  return prompts.map((p) => ({
    name: p.name,
    description: p.description,
    arguments: p.arguments,
  }));
}

export function getPrompt(name: string, rawArgs?: Record<string, string>): GetPromptResult {
  const prompt = prompts.find((p) => p.name === name);
  if (!prompt) {
    throw new McpError(ErrorCode.InvalidParams, `Prompt not found: ${name}`);
  }

  const parsed = prompt.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue && issue.path.length > 0 ? issue.path.map(String).join(".") : "arguments";
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid prompt argument "${field}" for "${name}": ${issue?.message ?? "validation failed"}`,
    );
  }

  return {
    description: prompt.description,
    messages: prompt.buildMessages(parsed.data),
  };
}

export function registerPrompts(server: Server): void {
  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return { prompts: listPrompts() };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    return getPrompt(request.params.name, request.params.arguments);
  });
}
