/**
 * OpenAPI 3.1 contract for the verifier HTTP API (ROADMAP XC-13 style).
 * Emitted deterministically from one object so docs and tests cannot drift.
 */
export const VERIFIER_OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Pactwright Verifier API",
    version: "0.2.0",
    description: "Signed verdicts, envelopes and health for the Pactwright verifier.",
  },
  paths: {
    "/health": {
      get: {
        operationId: "getHealth",
        responses: {
          "200": {
            description: "Service health and verdict counters",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "verifier", "verifierHex", "verdictRequests", "verdictFailures"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    verifier: { type: "string" },
                    verifierHex: { type: "string" },
                    store: { type: "string", enum: ["postgres", "memory"] },
                    commit: { type: ["string", "null"] },
                    provider: { type: ["string", "null"] },
                    model: { type: ["string", "null"] },
                    verdictRequests: { type: "integer" },
                    verdictFailures: { type: "integer" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/v1/verdicts": {
      post: {
        operationId: "createVerdict",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object" } } },
        },
        responses: {
          "200": { description: "Receipt-only outcome", content: { "application/json": { schema: { type: "object", required: ["receiptOnly", "amount"], properties: { receiptOnly: { const: true }, amount: { type: "string" }, envelope: { type: "null" }, envelopeRef: { type: "null" }, attestation: { type: ["object", "null"] } } } } } },
          "201": { description: "Signed verdict envelope", content: { "application/json": { schema: { type: "object", required: ["envelope", "envelopeRef", "amount"], properties: { envelope: { type: "object" }, envelopeRef: { type: "string" }, amount: { type: "string" }, attestation: { type: ["object", "null"] } } } } } },
          "202": { description: "No verdict (model refusal or no delivery receipt)", content: { "application/json": { schema: { type: "object", required: ["verdict", "reason"], properties: { verdict: { type: "null" }, reason: { type: "string", enum: ["model_refusal", "no_delivery_receipt"] } } } } } },
          "400": { description: "Invalid request", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { type: "string" }, issues: { type: "array" } } } } } },
          "409": { description: "A verdict for this pact and milestone already exists", content: { "application/json": { schema: { type: "object", required: ["error", "envelopeSha256"], properties: { error: { const: "verdict_exists" }, envelopeSha256: { type: "string" } } } } } },
          "410": { description: "The pact's verdict deadline has passed; no verdict can be recorded", content: { "application/json": { schema: { type: "object", required: ["error", "verdictDeadline", "currentLedger", "remainingSeconds"], properties: { error: { const: "verdict_deadline_passed" }, verdictDeadline: { type: "integer" }, currentLedger: { type: "integer" }, remainingSeconds: { type: "number" } } } } } },
          "413": { description: "Request body over the configured cap", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { const: "payload_too_large" } } } } } },
          "422": { description: "Terms do not match the chain", content: { "application/json": { schema: { type: "object", required: ["error", "problems"], properties: { error: { const: "terms_mismatch" }, problems: { type: "array", items: { type: "string" } } } } } } },
          "500": { description: "Internal error", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { const: "internal_error" } } } } } },
          "503": { description: "Chain unavailable", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { const: "chain_unavailable" } } } } } },
        },
      },
    },
    "/v1/envelopes/{sha256}": {
      get: {
        operationId: "getEnvelope",
        parameters: [
          {
            name: "sha256",
            in: "path",
            required: true,
            schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
          },
        ],
        responses: {
          "200": { description: "Stored verdict envelope", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "Invalid hash", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { const: "invalid_sha256" } } } } } },
          "404": { description: "Unknown envelope", content: { "application/json": { schema: { type: "object", required: ["error"], properties: { error: { const: "not_found" } } } } } },
        },
      },
    },
  },
} as const;

export type OpenApiSpec = typeof VERIFIER_OPENAPI;

/** Small deterministic YAML serializer for JSON-compatible documents. */
export function toYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map((item) => {
        const rendered = toYaml(item, indent + 2);
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          return `${pad}- ${rendered.trimStart()}`;
        }
        return `${pad}- ${rendered}`;
      })
      .join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return "{}";
    return entries
      .map(([key, child]) => {
        if (child !== null && typeof child === "object" && !Array.isArray(child)) {
          const nested = toYaml(child, indent + 2);
          if (nested === "{}") return `${pad}${key}: {}`;
          return `${pad}${key}:\n${nested}`;
        }
        if (Array.isArray(child)) {
          if (child.length === 0) return `${pad}${key}: []`;
          return `${pad}${key}:\n${toYaml(child, indent + 2)}`;
        }
        return `${pad}${key}: ${toYaml(child, indent)}`;
      })
      .join("\n");
  }
  return String(value);
}

export function emitOpenApiYaml(): string {
  return `# Generated by services/verifier/src/openapi.ts. Do not edit by hand.\n${toYaml(VERIFIER_OPENAPI)}\n`;
}
