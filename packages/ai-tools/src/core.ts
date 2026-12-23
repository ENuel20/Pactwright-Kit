/**
 * Pactwright's buyer tools for agent frameworks (ROADMAP K-29). Each adapter wraps the same definitions
 * the MCP server serves (`@pactwright-kit/mcp`), so a tool behaves the same in Claude Desktop, the Vercel AI
 * SDK, LangChain.js and the OpenAI Agents SDK, and a fix lands in all of them at once.
 */
import type { Pactwright } from "@pactwright-kit/agent";
import { tools as mcpTools, type ToolContext, type ToolDefinition } from "@pactwright-kit/mcp";

export type PactwrightToolName =
  | "pactwright_find_sellers"
  | "pactwright_preview_offer"
  | "pactwright_buy"
  | "pactwright_get_pact"
  | "pactwright_dispute"
  | "pactwright_get_certificate";

/** The tools these adapters expose. A tool added to the MCP server needs its context wired here first. */
const PORTABLE_TOOLS: ReadonlySet<string> = new Set<PactwrightToolName>([
  "pactwright_find_sellers",
  "pactwright_preview_offer",
  "pactwright_buy",
  "pactwright_get_pact",
  "pactwright_dispute",
  "pactwright_get_certificate",
]);

export interface BuyRequest {
  resourceUrl: string;
  condition: Record<string, unknown>;
  idempotencyKey: string;
  price?: string;
  seller?: string;
  mode?: "exact-refund" | "escrow";
}

export interface PactwrightToolOptions {
  /**
   * Called before every purchase, with what the model asked to buy. Return false to refuse: the tool then
   * answers `{ refused: true, ... }` to the model and spends nothing. The agent's own spending gate still
   * applies after this.
   */
  approveSpend?: (request: BuyRequest) => boolean | Promise<boolean>;
  /** Only these tools. Default: all five. */
  only?: PactwrightToolName[];
}

export interface PortableTool {
  name: PactwrightToolName;
  description: string;
  /** The zod object schema of the tool's input. */
  schema: ToolDefinition["input"];
  /** The MCP behaviour hints: `destructiveHint` marks the one tool that spends money. */
  annotations: ToolDefinition["annotations"];
  run(args: unknown): Promise<unknown>;
}

/** The tools, framework-neutral. Each adapter turns these into its own tool type. */
export function portableTools(
  agent: Pactwright,
  options: PactwrightToolOptions = {},
): PortableTool[] {
  // One context for every tool, so a pact bought in one call can be read or disputed by id in the next.
  const context: ToolContext = { agent, pacts: new Map() };
  return mcpTools
    .filter((t) => PORTABLE_TOOLS.has(t.name))
    .filter((t) => !options.only || options.only.includes(t.name as PactwrightToolName))
    .map((t) => ({
      name: t.name as PactwrightToolName,
      description: t.description,
      schema: t.input,
      annotations: t.annotations,
      async run(raw: unknown) {
        const args = t.input.parse(raw ?? {});
        if (t.name === "pactwright_buy" && options.approveSpend) {
          const approved = await options.approveSpend(args as unknown as BuyRequest);
          if (!approved)
            return { refused: true, reason: "the purchase was not approved; nothing was paid" };
        }
        const handler = t.handler as (input: unknown, ctx: ToolContext) => Promise<unknown>;
        return handler(args, context);
      },
    }));
}

/** Tool output as text, for frameworks whose tools return strings. Errors become `{ error }`, never a guess. */
export async function runAsText(tool: PortableTool, args: unknown): Promise<string> {
  try {
    return JSON.stringify(await tool.run(args), null, 2);
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}
