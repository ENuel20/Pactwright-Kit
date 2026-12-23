import { z } from "zod";
import { fromStroops, toStroops } from "@pactwright-kit/core";
import type { ToolDefinition } from "../tool.ts";

// No arguments. Strict, so an argument this tool does not take is refused rather than ignored.
const input = z.strictObject({});

export const checkBudgetTool: ToolDefinition<typeof input> = {
  name: "pactwright_check_budget",
  description:
    "Read this agent's USDC balance and how much it can still spend, before calling pactwright_buy. " +
    "Returns the balance, the spending guardrail's remainder (null when there is none), and `headroom`, " +
    "the smaller of the two. An account with no USDC trustline says so, with a balance of null and headroom 0.",
  // A balance read: no side effects, same answer while the ledger is unchanged, but it reaches the network.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  input,
  inputSchema: { type: "object", properties: {} },
  handler: async (_args, context) => {
    const reader = context?.budget;
    if (!reader) throw new Error("Pactwright budget reader is not configured");
    // Any failed read throws: an agent must not decide whether it can afford a pact on a guessed balance.
    const address = reader.address();
    const balance = await reader.usdcBalance();
    const remaining = (await reader.remainingBudget?.()) ?? null;
    // Values pass through `toStroops` so a malformed amount fails closed instead of being relayed.
    const guardrail = remaining === null ? null : toStroops(remaining);
    const guardrailRemaining = guardrail === null ? null : fromStroops(guardrail);

    if (balance === null) {
      return {
        address,
        asset: "USDC",
        trustline: false,
        usdcBalance: null,
        guardrailRemaining,
        headroom: "0",
        limitedBy: "trustline",
        reason: "the account has no USDC trustline, so it cannot hold or spend USDC until one is established",
      };
    }

    const stroops = toStroops(balance);
    const guardrailBinds = guardrail !== null && guardrail < stroops;
    return {
      address,
      asset: "USDC",
      trustline: true,
      usdcBalance: fromStroops(stroops),
      guardrailRemaining,
      headroom: fromStroops(guardrailBinds ? guardrail : stroops),
      limitedBy: guardrailBinds ? "guardrail" : "balance",
    };
  },
};
