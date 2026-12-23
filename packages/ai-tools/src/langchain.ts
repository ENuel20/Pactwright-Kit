/** LangChain.js: `pactwrightTools(agent)` returns `StructuredTool`s for any LangChain agent. */
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import type { Pactwright } from "@pactwright-kit/agent";
import { portableTools, runAsText, type PactwrightToolOptions } from "./core.ts";

export function pactwrightTools(agent: Pactwright, options: PactwrightToolOptions = {}): StructuredToolInterface[] {
  return portableTools(agent, options).map(
    (t) =>
      tool(async (input: unknown) => runAsText(t, input), {
        name: t.name,
        description: t.description,
        schema: t.schema as never,
      }) as unknown as StructuredToolInterface,
  );
}
