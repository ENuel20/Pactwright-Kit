/** The OpenAI Agents SDK: `new Agent({ tools: pactwrightTools(agent), ... })`. */
import { tool, type FunctionTool } from "@openai/agents";
import { z } from "zod";
import type { Pactwright } from "@pactwright-kit/agent";
import { portableTools, runAsText, type PactwrightToolOptions } from "./core.ts";

export function pactwrightTools(agent: Pactwright, options: PactwrightToolOptions = {}): FunctionTool[] {
  return portableTools(agent, options).map(
    (t) =>
      tool({
        name: t.name,
        description: t.description,
        // The SDK only takes zod schemas in strict mode, which would make the optional fields (a price, a
        // seller) required. So it gets the same schema as JSON Schema, and `run` still validates with zod.
        parameters: plainJsonSchema(t.schema) as never,
        strict: false,
        execute: async (input: unknown) => runAsText(t, input),
      }) as unknown as FunctionTool,
  );
}

/** The schema as plain JSON Schema: no `$schema` and no Standard Schema marker, so the SDK reads it as JSON. */
function plainJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...json } = JSON.parse(JSON.stringify(z.toJSONSchema(schema))) as Record<string, unknown>;
  delete json["~standard"];
  return json;
}
