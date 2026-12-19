import type { z } from "zod";
import type { Pactwright } from "@pactwright-kit/agent";
import type { PactTerms } from "@pactwright-kit/core";

/** What this server learned when it bought a pact: enough to read and dispute it later by id. */
export interface KnownPact {
  terms: PactTerms;
  deliveryReceipt?: string;
  paymentTx?: string;
}

export interface ToolContext {
  agent?: Pactwright;
  /** Pacts bought through this server, by lower-case id. Lives as long as the server process. */
  pacts?: Map<string, KnownPact>;
  /** Custom fetch implementation for read-only HTTP inspection tools and tests. */
  fetchImpl?: typeof fetch;
  /** Opt-in override permitting localhost/private-IP targets in `pactwright_preview_offer`. */
  allowPrivateHosts?: boolean;
}

/**
 * The four MCP behaviour hints, all required. Hosts warn users from these before invoking a tool and
 * the OpenAI and Anthropic directories reject tools where any hint is missing, so a tool that does not
 * state them is a tool that cannot be listed. Values describe what the handler does, not what it is
 * meant to do: see the per-tool comments.
 */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** A tool definition wired to the MCP server. */
export interface ToolDefinition<Input extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  input: Input;
  inputSchema?: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  handler: (input: z.infer<Input>, context?: ToolContext) => Promise<unknown>;
}
