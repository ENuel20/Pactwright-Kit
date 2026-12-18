/**
 * The Vercel AI SDK: `generateText({ model, tools: pactwrightTools(agent), ... })`.
 * Returns plain AI SDK tool objects; `ai` itself is not imported.
 */
import type { Pactwright } from "@pactwright-kit/agent";
import { portableTools, type PactwrightToolOptions } from "./core.ts";

export interface VercelAiTool {
  description: string;
  inputSchema: unknown;
  execute: (input: unknown) => Promise<unknown>;
}

export function pactwrightTools(agent: Pactwright, options: PactwrightToolOptions = {}): Record<string, VercelAiTool> {
  return Object.fromEntries(
    portableTools(agent, options).map((t) => [
      t.name,
      {
        description: t.description,
        inputSchema: t.schema,
        // Errors are thrown: the AI SDK turns them into tool-error parts the model can read.
        execute: (input: unknown) => t.run(input),
      },
    ]),
  );
}
