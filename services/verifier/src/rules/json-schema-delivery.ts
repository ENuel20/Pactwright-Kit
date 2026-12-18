/**
 * `json-schema-delivery` rules: deterministic JSON schema conformance with optional partial
 * delivery scoring for a declared record array.
 *
 * Condition: `{ kind: "json-schema-delivery", schema: JsonSchemaNode, recordArray?: string,
 * minItems?: number, strict?: boolean }`. The reading carries the delivered JSON text; the rule
 * parses and validates it. Malformed JSON, wrong types, missing required keys and strict-mode
 * extra keys are DENY. A declared `recordArray` with fewer than `minItems` entries pays pro rata.
 */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const JSON_SCHEMA_DELIVERY_POLICY_VERSION = "pactwright/json-schema-delivery@1";
const VERIFIER = "rules:json-schema-delivery@1";

const JsonType = z.enum(["string", "number", "integer", "boolean", "array", "object", "null"]);
type JsonSchemaNode = {
  type?: z.infer<typeof JsonType> | z.infer<typeof JsonType>[];
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  additionalProperties?: boolean;
};
const SchemaNode: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.object({
    type: z.union([JsonType, z.array(JsonType)]).optional(),
    required: z.array(z.string()).optional(),
    properties: z.record(z.string(), SchemaNode).optional(),
    items: SchemaNode.optional(),
    additionalProperties: z.boolean().optional(),
  }),
);

const modelOutput = z.object({ rawJson: z.string() });
export type JsonSchemaDeliveryReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("json-schema-delivery"),
  schema: SchemaNode,
  recordArray: z.string().min(1).optional(),
  minItems: z.number().int().min(1).default(1),
  strict: z.boolean().default(false),
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string, mandatory = true): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory };
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(value: unknown, expected: z.infer<typeof JsonType>): boolean {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  return actual === expected;
}

function validateNode(value: unknown, node: JsonSchemaNode, path: string, errors: string[]): void {
  if (node.type) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push(`${path} expected ${types.join("|")}, got ${typeOf(value)}`);
      return;
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of node.required ?? []) {
      if (!(key in obj)) errors.push(`${path}.${key} is required`);
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (key in obj) validateNode(obj[key], child, `${path}.${key}`, errors);
    }
    if (node.additionalProperties === false) {
      const allowed = new Set(Object.keys(node.properties ?? {}));
      for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`);
      }
    }
  }
  if (Array.isArray(value) && node.items) {
    value.forEach((item, i) => validateNode(item, node.items!, `${path}[${i}]`, errors));
  }
}

function readPath(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function decideJsonSchemaDelivery(
  output: JsonSchemaDeliveryReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const parsed = ConditionSchema.safeParse(rawCondition);
  if (!parsed.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition is not a valid json-schema-delivery condition")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION };
  }
  const condition = parsed.data;

  let delivered: unknown;
  try {
    delivered = JSON.parse(output.rawJson);
  } catch {
    const criteria = [criterion("valid_json", false, "CONDITION_MISMATCH", "delivered body is not valid JSON")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION };
  }

  const errors: string[] = [];
  validateNode(delivered, condition.schema, "$", errors);
  if (condition.strict && delivered !== null && typeof delivered === "object" && !Array.isArray(delivered)) {
    const allowed = new Set(Object.keys(condition.schema.properties ?? {}));
    for (const key of Object.keys(delivered as Record<string, unknown>)) {
      if (!allowed.has(key)) errors.push(`$.${key} is not allowed in strict mode`);
    }
  }

  const criteria: CriterionResult[] = [
    criterion("valid_json", true, "CONDITION_MISMATCH", "delivered body is valid JSON"),
    criterion(
      "schema_conformance",
      errors.length === 0,
      "TASK_NOT_DONE",
      errors.length === 0 ? "delivered JSON matches the declared schema" : errors.slice(0, 3).join("; "),
    ),
  ];

  if (condition.recordArray && errors.length === 0) {
    const value = readPath(delivered, condition.recordArray);
    if (!Array.isArray(value)) {
      criteria.push(criterion("record_array", false, "TASK_NOT_VISIBLE", `${condition.recordArray} is not an array`));
    } else if (value.length === 0) {
      criteria.push(criterion("record_array", false, "TASK_NOT_VISIBLE", `${condition.recordArray} has no entries`));
    } else if (value.length < condition.minItems) {
      criteria.push(
        criterion(
          "record_array",
          false,
          "ITEMS_MISMATCH",
          `${value.length} of ${condition.minItems} required entries in ${condition.recordArray}`,
          false,
        ),
      );
    } else {
      criteria.push(criterion("record_array", true, "OK", `${value.length} entries in ${condition.recordArray}`));
    }
  }

  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION };
  }

  if (condition.recordArray) {
    const count = (readPath(delivered, condition.recordArray) as unknown[]).length;
    if (count < condition.minItems) {
      const prorated = (capStroops * BigInt(count)) / BigInt(condition.minItems);
      const amount = prorated > 0n ? prorated : 1n;
      return { verdict: "ALLOW", amount, criteria, reasons: ["ITEMS_MISMATCH"], policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION };
    }
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: JSON_SCHEMA_DELIVERY_POLICY_VERSION };
}

const instructions = [
  "The first evidence item is the delivered JSON response.",
  "Return its exact text as rawJson without adding commentary or modifying it.",
  "Do not decide whether it is valid; code checks the schema.",
].join("\n");

export const jsonSchemaDelivery: RuleSet<typeof modelOutput> = {
  kind: "json-schema-delivery",
  modelOutput,
  instructions,
  decide: decideJsonSchemaDelivery,
};
