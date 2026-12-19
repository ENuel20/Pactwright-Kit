/**
 * Automated MCP client example demonstrating tool discovery, budget guard,
 * safe purchase, and graceful refusal handling over MCP's InMemoryTransport (#295).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Pactwright } from "@pactwright-kit/agent";
import { createServer } from "@pactwright-kit/mcp";

export interface McpSellerSummary {
  resourceUrl: string;
  seller: string;
  mode: string;
  price: string;
  verifier?: string;
  refundWindowLedgers?: number;
  score?: number;
}

export interface McpEvidenceItem {
  uri: string;
  sha256: string;
  mimeType: string;
}

export type McpToolCallResult<T = Record<string, unknown>> =
  { ok: true; data: T } | { ok: false; error: string };

export interface McpClientFlowOptions {
  agent: Pactwright;
  query: string;
  maxBudget: string;
  condition: Record<string, unknown>;
  idempotencyKey?: string;
  /** Optional evidence to test dispute filing after purchase. */
  evidence?: McpEvidenceItem[];
}

export interface McpPurchaseFlowResult {
  discoveredTools: string[];
  selectedSeller?: McpSellerSummary;
  budgetApproved: boolean;
  purchased: boolean;
  purchase?: Record<string, unknown>;
  pactStatus?: McpToolCallResult<Record<string, unknown>>;
  disputeResult?: McpToolCallResult<Record<string, unknown>>;
  reason?: string;
}

const REQUIRED_TOOLS = [
  "pactwright_find_sellers",
  "pactwright_buy",
  "pactwright_get_pact",
  "pactwright_dispute",
  "pactwright_get_certificate",
] as const;

export function parsePositiveDecimal(value: string): number | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

export function parseToolResponse<T = Record<string, unknown>>(
  rawResponse: unknown,
): McpToolCallResult<T> {
  const res = rawResponse as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };

  const text = res?.content?.find((c) => c.type === "text")?.text ?? "";
  let parsed: unknown = undefined;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (res?.isError) {
        return { ok: false, error: text };
      }
      return { ok: false, error: "MCP tool returned non-JSON text payload" };
    }
  }

  if (res?.isError) {
    const errMsg =
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : text || "MCP tool returned an error";
    return { ok: false, error: errMsg };
  }

  if (parsed === undefined) {
    return { ok: false, error: "MCP tool returned empty response" };
  }

  return { ok: true, data: parsed as T };
}

export async function safeGetPact(
  client: Client,
  pactId: string,
): Promise<McpToolCallResult<Record<string, unknown>>> {
  try {
    const res = await client.callTool({
      name: "pactwright_get_pact",
      arguments: { pactId },
    });
    return parseToolResponse<Record<string, unknown>>(res);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function safeDisputePact(
  client: Client,
  pactId: string,
  evidence: McpEvidenceItem[],
): Promise<McpToolCallResult<Record<string, unknown>>> {
  try {
    const res = await client.callTool({
      name: "pactwright_dispute",
      arguments: { pactId, evidence },
    });
    return parseToolResponse<Record<string, unknown>>(res);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runMcpClientFlow(
  options: McpClientFlowOptions,
): Promise<McpPurchaseFlowResult> {
  if (!options.query || options.query.trim().length === 0) {
    return {
      discoveredTools: [],
      budgetApproved: false,
      purchased: false,
      reason: "Invalid query: query must be a non-empty string",
    };
  }

  const maxBudgetNum = parsePositiveDecimal(options.maxBudget);
  if (maxBudgetNum === null) {
    return {
      discoveredTools: [],
      budgetApproved: false,
      purchased: false,
      reason: `Invalid maxBudget: "${options.maxBudget}" must be a positive decimal amount`,
    };
  }

  if (
    typeof options.condition !== "object" ||
    options.condition === null ||
    Array.isArray(options.condition)
  ) {
    return {
      discoveredTools: [],
      budgetApproved: false,
      purchased: false,
      reason: "Invalid condition: condition must be a plain object",
    };
  }

  const server = createServer({ agent: options.agent });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "pactwright-example-mcp-client", version: "0.1.0" },
    { capabilities: {} },
  );

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // 1. Discover available MCP tools
    const listed = await client.listTools();
    const discoveredTools = listed.tools.map((t) => t.name);

    const missing = REQUIRED_TOOLS.filter((name) => !discoveredTools.includes(name));
    if (missing.length > 0) {
      return {
        discoveredTools,
        budgetApproved: false,
        purchased: false,
        reason: `MCP server missing required tools: ${missing.join(", ")}`,
      };
    }

    // 2. Find sellers matching query within maxPrice
    const findRaw = await client.callTool({
      name: "pactwright_find_sellers",
      arguments: {
        query: options.query,
        maxPrice: options.maxBudget,
      },
    });
    const findParsed = parseToolResponse<McpSellerSummary[]>(findRaw);
    if (!findParsed.ok) {
      return {
        discoveredTools,
        budgetApproved: false,
        purchased: false,
        reason: `Seller discovery failed: ${findParsed.error}`,
      };
    }

    const sellers = Array.isArray(findParsed.data) ? findParsed.data : [];
    const selectedSeller = sellers[0];
    if (!selectedSeller) {
      return {
        discoveredTools,
        budgetApproved: false,
        purchased: false,
        reason: "No sellers found for query",
      };
    }

    // 3. Enforce client-side budget check (fail closed on invalid or excessive price)
    const sellerPriceNum = parsePositiveDecimal(selectedSeller.price);
    if (sellerPriceNum === null || sellerPriceNum > maxBudgetNum) {
      return {
        discoveredTools,
        selectedSeller,
        budgetApproved: false,
        purchased: false,
        reason: `Seller price "${selectedSeller.price}" fails budget check (max ${options.maxBudget} USDC)`,
      };
    }

    // 4. Execute safe purchase via MCP
    const buyRaw = await client.callTool({
      name: "pactwright_buy",
      arguments: {
        resourceUrl: selectedSeller.resourceUrl,
        condition: options.condition,
        idempotencyKey: options.idempotencyKey ?? `mcp_buy_${Date.now()}`,
      },
    });
    const buyParsed = parseToolResponse<Record<string, unknown>>(buyRaw);
    if (!buyParsed.ok) {
      return {
        discoveredTools,
        selectedSeller,
        budgetApproved: true,
        purchased: false,
        reason: `Purchase refused: ${buyParsed.error}`,
      };
    }

    const pactId = typeof buyParsed.data.pactId === "string" ? buyParsed.data.pactId : "";

    // 5. Inspect pact state (gracefully handles refused responses without crashing)
    const pactStatus = pactId ? await safeGetPact(client, pactId) : undefined;

    // 6. Optional dispute call (gracefully handles refused responses without crashing)
    const disputeResult =
      pactId && options.evidence !== undefined
        ? await safeDisputePact(client, pactId, options.evidence)
        : undefined;

    return {
      discoveredTools,
      selectedSeller,
      budgetApproved: true,
      purchased: true,
      purchase: buyParsed.data,
      pactStatus,
      disputeResult,
    };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

const isMain =
  process.argv[1] && (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));
if (process.env.NODE_ENV !== "test" && isMain) {
  console.log(
    "Run the offline MCP client example test suite with:\n  pnpm --filter @pactwright-kit/example-agent-mcp-client test",
  );
}
