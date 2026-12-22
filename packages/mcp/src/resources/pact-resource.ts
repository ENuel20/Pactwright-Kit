/**
 * Read-only MCP Resource for inspecting pact state at `pactwright://pact/{id}`.
 * Validates 64-hex pact IDs and fails closed whenever the runtime or chain backend is unavailable
 * (never fabricating state or timestamps, per ROADMAP K-11).
 */
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ToolContext } from "../tool.ts";

export const PACT_RESOURCE_URI_PREFIX = "pactwright://pact/";

export interface PactResourceTemplate {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface PactResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface PactResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export interface PactResourceReadResult {
  [key: string]: unknown;
  contents: PactResourceContent[];
}

export const PACT_RESOURCE_TEMPLATE: PactResourceTemplate = {
  uriTemplate: "pactwright://pact/{id}",
  name: "Pactwright Pact",
  description: "Read-only inspection of a Pactwright pact by its 64-character hexadecimal ID.",
  mimeType: "application/json",
};

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Extracts and validates the 64-hex pact ID from a `pactwright://pact/{id}` URI.
 * Throws a structured `McpError(ErrorCode.InvalidParams, ...)` for any malformed URI or non-64-hex ID.
 */
export function parsePactResourceUri(uri: string): string {
  if (typeof uri !== "string" || !uri.startsWith(PACT_RESOURCE_URI_PREFIX)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid pact resource URI: expected "${PACT_RESOURCE_URI_PREFIX}<64-hex-id>"`,
    );
  }

  const rawId = uri.slice(PACT_RESOURCE_URI_PREFIX.length);
  if (!HEX_64_RE.test(rawId)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid pact ID in URI "${uri}": expected exactly 64 hexadecimal characters`,
    );
  }

  return rawId.toLowerCase();
}

export function listPactResourceTemplates(): PactResourceTemplate[] {
  return [PACT_RESOURCE_TEMPLATE];
}

export function listPactResources(context?: ToolContext): PactResourceDescriptor[] {
  if (!context?.pacts || context.pacts.size === 0) {
    return [];
  }

  const resources: PactResourceDescriptor[] = [];
  for (const [id, known] of context.pacts.entries()) {
    if (!HEX_64_RE.test(id)) continue;
    const normalized = id.toLowerCase();
    resources.push({
      uri: `${PACT_RESOURCE_URI_PREFIX}${normalized}`,
      name: `Pact ${normalized.slice(0, 12)}`,
      description: `${known.terms.mode} pact for ${known.terms.resourceUrl}`,
      mimeType: "application/json",
    });
  }
  return resources;
}

/**
 * Reads pact state fail-closed for `pactwright://pact/{id}`.
 * Never fabricates state, amounts, or timestamps when the backend or runtime is unavailable.
 */
export async function readPactResource(
  uri: string,
  context?: ToolContext,
): Promise<PactResourceReadResult> {
  const id = parsePactResourceUri(uri);
  const canonicalUri = `${PACT_RESOURCE_URI_PREFIX}${id}`;

  if (!context?.agent) {
    throw new McpError(
      ErrorCode.InternalError,
      "Pactwright agent runtime is not initialized; cannot read pact state",
    );
  }

  let status;
  try {
    status = await context.agent.pact(id);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to read pact ${id} from backend: ${message}`,
    );
  }

  if (status.found) {
    return {
      contents: [
        {
          uri: canonicalUri,
          mimeType: "application/json",
          text: JSON.stringify(status, null, 2),
        },
      ],
    };
  }

  const known = context.pacts?.get(id);
  if (known?.terms.mode === "exact-refund") {
    return {
      contents: [
        {
          uri: canonicalUri,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              found: false,
              pactId: id,
              mode: "exact-refund",
              reason:
                "an exact-refund pact is a plain USDC transfer to the seller, with no contract state; a refund is the seller's own transfer back",
              paymentTx: known.paymentTx ?? null,
              deliveryReceipt: known.deliveryReceipt ?? null,
              delivered: Boolean(known.deliveryReceipt),
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  return {
    contents: [
      {
        uri: canonicalUri,
        mimeType: "application/json",
        text: JSON.stringify(status, null, 2),
      },
    ],
  };
}
