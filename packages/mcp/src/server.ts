import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Pactwright } from "@pactwright-kit/agent";
import { tools } from "./index.ts";
import {
  listPactResources,
  listPactResourceTemplates,
  readPactResource,
} from "./resources/pact-resource.ts";
import { registerPrompts } from "./prompts/index.ts";
import type { BudgetReader, ToolContext } from "./tool.ts";

export interface ServerOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transport?: any;
  agent?: Pactwright;
  fetchImpl?: typeof fetch;
  allowPrivateHosts?: boolean;
  /** Where `pactwright_check_budget` reads the agent's USDC balance and spending guardrail. */
  budget?: BudgetReader;
}

export function createServer(options?: ServerOptions): Server {
  const server = new Server(
    {
      name: "pactwright-mcp",
      version: "0.2.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  const context: ToolContext = {
    agent: options?.agent,
    budget: options?.budget,
    pacts: new Map(),
    fetchImpl: options?.fetchImpl,
    allowPrivateHosts: options?.allowPrivateHosts,
  };

  registerPrompts(server);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        annotations: t.annotations,
        inputSchema: t.inputSchema ?? {
          type: "object",
          properties: {},
        },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.find((t) => t.name === request.params.name);
    if (!tool) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: `Tool not found: ${request.params.name}` }),
          },
        ],
        isError: true,
      };
    }

    try {
      const parsedArgs = tool.input.parse(request.params.arguments ?? {});
      const handler = tool.handler as (args: unknown, ctx?: ToolContext) => Promise<unknown>;
      const result = await handler(parsedArgs, context);
      return {
        content: [
          {
            type: "text",
            text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          },
        ],
        isError: true,
      };
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: listPactResources(context),
    };
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
    return {
      resourceTemplates: listPactResourceTemplates(),
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    return readPactResource(request.params.uri, context);
  });

  return server;
}

export async function startServer(options?: ServerOptions): Promise<void> {
  const server = createServer(options);
  const transport = options?.transport ?? new StdioServerTransport();
  await server.connect(transport);
}
