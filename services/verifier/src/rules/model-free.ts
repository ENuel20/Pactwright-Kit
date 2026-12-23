/**
 * Conditions decided without a model (ROADMAP V-16).
 *
 * A model reading is the expensive, uncertain part of a verdict. These conditions need none: the decision
 * is a pure function of the delivered bytes. What they may claim is bounded by what the seller's delivery
 * receipt proves, and no more:
 *
 * - The receipt signs the sha256 of the exact response body, so a condition on the body (its hash, its
 *   JSON shape, its size) is judged on bytes the seller is bound to.
 * - The seller middleware signs a receipt only for a 2xx answer, so a valid receipt proves "the seller
 *   answered with success". It does not prove which status: no condition here claims one.
 *
 * Kinds:
 * - `file.sha256`  `{ kind, sha256 }`: the body hashes to the frozen value. Needs no bytes, only the receipt.
 * - `json.schema`  `{ kind, schema, maxBytes? }`: the body is JSON matching a JSON Schema subset.
 * - `http.ok`      `{ kind, minBytes?, maxBytes? }`: the seller answered with success, within size bounds.
 *
 * Every decision is all or nothing: ALLOW pays the cap, DENY pays nothing.
 */
import type { CriterionResult, ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision } from "./types.ts";

/** The delivered response body, as the receipt and the evidence store give it. */
export interface DeliveredBody {
  /** From the seller-signed delivery receipt. */
  bodySha256: string;
  /** The bytes, when the verifier could load them; null when it has only the hash. */
  bytes: Uint8Array | null;
}

/** What a model-free rule needs that it could not get: no verdict is signed, and the silence policy applies. */
export type NeedsBytes = { needs: "bytes"; reason: string };

export interface ModelFreeRuleSet {
  kind: string;
  policyVersion: string;
  decide(delivered: DeliveredBody, condition: Record<string, unknown>, capStroops: bigint): RuleDecision | NeedsBytes;
}

const HEX64 = /^[0-9a-f]{64}$/i;
/** Default and hard ceiling on a body judged as JSON: the evidence store refuses larger files anyway. */
const DEFAULT_MAX_BYTES = 1024 * 1024;
const HARD_MAX_BYTES = 10 * 1024 * 1024;

function criterion(verifier: string, id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function decision(policyVersion: string, criteria: CriterionResult[], capStroops: bigint): RuleDecision {
  const failed = criteria.filter((c) => c.result !== "PASS");
  return failed.length === 0
    ? { verdict: "ALLOW", amount: capStroops, criteria, reasons: ["OK"], policyVersion }
    : { verdict: "DENY", amount: 0n, criteria, reasons: [...new Set(failed.map((c) => c.code))], policyVersion };
}

function invalidCondition(verifier: string, policyVersion: string, why: string): RuleDecision {
  return decision(policyVersion, [criterion(verifier, "condition", false, "CONDITION_MISMATCH", why)], 0n);
}

function sizeBound(value: unknown, name: string): { ok: true; value: number | undefined } | { ok: false; why: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > HARD_MAX_BYTES) {
    return { ok: false, why: `${name} must be a whole number of bytes from 0 to ${HARD_MAX_BYTES}` };
  }
  return { ok: true, value };
}

// ------------------------------------------------------------------------------------------- file.sha256

const FILE_POLICY = "pactwright/file.sha256@1";
const FILE_VERIFIER = "rules:file.sha256@1";

export const fileSha256: ModelFreeRuleSet = {
  kind: "file.sha256",
  policyVersion: FILE_POLICY,
  decide(delivered, condition, capStroops) {
    const expected = condition.sha256;
    if (typeof expected !== "string" || !HEX64.test(expected)) {
      return invalidCondition(FILE_VERIFIER, FILE_POLICY, "condition.sha256 must be 64 hexadecimal characters");
    }
    const match = delivered.bodySha256.toLowerCase() === expected.toLowerCase();
    return decision(
      FILE_POLICY,
      [
        criterion(
          FILE_VERIFIER,
          "sha256",
          match,
          "TASK_NOT_DONE",
          match ? "the delivered body is the file the pact named" : `the delivered body hashes to ${delivered.bodySha256}, not ${expected.toLowerCase()}`,
        ),
      ],
      capStroops,
    );
  },
};

// ------------------------------------------------------------------------------------------- http.ok

const HTTP_POLICY = "pactwright/http.ok@1";
const HTTP_VERIFIER = "rules:http.ok@1";

export const httpOk: ModelFreeRuleSet = {
  kind: "http.ok",
  policyVersion: HTTP_POLICY,
  decide(delivered, condition, capStroops) {
    const min = sizeBound(condition.minBytes, "minBytes");
    const max = sizeBound(condition.maxBytes, "maxBytes");
    if (!min.ok) return invalidCondition(HTTP_VERIFIER, HTTP_POLICY, min.why);
    if (!max.ok) return invalidCondition(HTTP_VERIFIER, HTTP_POLICY, max.why);
    const minBytes = min.value ?? 1;
    if (max.value !== undefined && max.value < minBytes) return invalidCondition(HTTP_VERIFIER, HTTP_POLICY, "maxBytes is less than minBytes");
    if (!delivered.bytes) return { needs: "bytes", reason: "the size of the delivered body cannot be checked without its bytes" };

    const size = delivered.bytes.length;
    const criteria = [
      // A valid receipt is only ever signed for a 2xx answer; the pipeline has already checked it.
      criterion(HTTP_VERIFIER, "success", true, "OK", "the seller answered with success and signed what it sent"),
      criterion(HTTP_VERIFIER, "min_bytes", size >= minBytes, "TASK_NOT_DONE", `${size} bytes delivered, at least ${minBytes} required`),
    ];
    if (max.value !== undefined) criteria.push(criterion(HTTP_VERIFIER, "max_bytes", size <= max.value, "TASK_NOT_DONE", `${size} bytes delivered, at most ${max.value} allowed`));
    return decision(HTTP_POLICY, criteria, capStroops);
  },
};

// ------------------------------------------------------------------------------------------- json.schema

const JSON_POLICY = "pactwright/json.schema@1";
const JSON_VERIFIER = "rules:json.schema@1";

export const jsonSchema: ModelFreeRuleSet = {
  kind: "json.schema",
  policyVersion: JSON_POLICY,
  decide(delivered, condition, capStroops) {
    const max = sizeBound(condition.maxBytes, "maxBytes");
    if (!max.ok) return invalidCondition(JSON_VERIFIER, JSON_POLICY, max.why);
    const schemaProblem = checkSchema(condition.schema, 0);
    if (schemaProblem) return invalidCondition(JSON_VERIFIER, JSON_POLICY, `condition.schema ${schemaProblem}`);
    if (!delivered.bytes) return { needs: "bytes", reason: "the delivered body cannot be checked against a schema without its bytes" };

    const maxBytes = max.value ?? DEFAULT_MAX_BYTES;
    if (delivered.bytes.length > maxBytes) {
      return decision(JSON_POLICY, [criterion(JSON_VERIFIER, "size", false, "TASK_NOT_DONE", `${delivered.bytes.length} bytes delivered, at most ${maxBytes} allowed`)], capStroops);
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(delivered.bytes));
    } catch {
      return decision(JSON_POLICY, [criterion(JSON_VERIFIER, "is_json", false, "DOCUMENT_ILLEGIBLE", "the delivered body is not valid UTF-8 JSON")], capStroops);
    }
    const errors: string[] = [];
    validate(value, condition.schema as Schema, "$", errors, 0);
    const shown = errors.slice(0, 5).join("; ") + (errors.length > 5 ? `; and ${errors.length - 5} more` : "");
    return decision(
      JSON_POLICY,
      [
        criterion(JSON_VERIFIER, "is_json", true, "OK", "the delivered body is JSON"),
        criterion(JSON_VERIFIER, "schema", errors.length === 0, "TASK_NOT_DONE", errors.length === 0 ? "the JSON matches the schema" : shown),
      ],
      capStroops,
    );
  },
};

/**
 * The JSON Schema keywords supported. A condition using any other keyword is refused when the pact is
 * judged, so a seller never believes a constraint is enforced when it is not. `pattern` is left out on
 * purpose: a seller-chosen regular expression could make the verifier backtrack for minutes.
 */
type Schema = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};

const KEYWORDS = new Set(["type", "enum", "const", "properties", "required", "additionalProperties", "items", "minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum", "title", "description"]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const MAX_DEPTH = 32;

/** Returns what is wrong with a schema, or null. Pure; exported for tests. */
export function checkSchema(schema: unknown, depth: number): string | null {
  if (depth > MAX_DEPTH) return `is nested more than ${MAX_DEPTH} levels deep`;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "must be an object";
  const s = schema as Record<string, unknown>;
  for (const key of Object.keys(s)) if (!KEYWORDS.has(key)) return `uses "${key}", which this verifier does not support`;
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (types.length === 0 || !types.every((t) => typeof t === "string" && TYPES.has(t))) return "has an unknown type";
  }
  if (s.enum !== undefined && (!Array.isArray(s.enum) || s.enum.length === 0)) return "has an empty or invalid enum";
  if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every((r) => typeof r === "string"))) return "has an invalid required list";
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") return "additionalProperties must be true or false";
  for (const key of ["minItems", "maxItems", "minLength", "maxLength"]) {
    if (s[key] !== undefined && (typeof s[key] !== "number" || !Number.isInteger(s[key]) || (s[key] as number) < 0)) return `${key} must be a whole number`;
  }
  for (const key of ["minimum", "maximum"]) if (s[key] !== undefined && (typeof s[key] !== "number" || !Number.isFinite(s[key]))) return `${key} must be a number`;
  if (s.properties !== undefined) {
    if (typeof s.properties !== "object" || s.properties === null || Array.isArray(s.properties)) return "properties must be an object";
    for (const [name, sub] of Object.entries(s.properties)) {
      const problem = checkSchema(sub, depth + 1);
      if (problem) return `property "${name}" ${problem}`;
    }
  }
  if (s.items !== undefined) {
    const problem = checkSchema(s.items, depth + 1);
    if (problem) return `items ${problem}`;
  }
  return null;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Collects every mismatch, each with its JSON path, up to a bounded count. Exported for tests. */
export function validate(value: unknown, schema: Schema, path: string, errors: string[], depth: number): void {
  if (errors.length >= 50 || depth > MAX_DEPTH) return;
  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowed.includes(actual) || (actual === "integer" && allowed.includes("number"));
    if (!ok) {
      errors.push(`${path} is ${actual}, expected ${allowed.join(" or ")}`);
      return;
    }
  }
  if (schema.const !== undefined && !same(value, schema.const)) errors.push(`${path} must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !schema.enum.some((e) => same(e, value))) errors.push(`${path} must be one of ${JSON.stringify(schema.enum)}`);

  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) errors.push(`${path} is ${length} characters, at least ${schema.minLength} required`);
    if (schema.maxLength !== undefined && length > schema.maxLength) errors.push(`${path} is ${length} characters, at most ${schema.maxLength} allowed`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} is ${value}, at least ${schema.minimum} required`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} is ${value}, at most ${schema.maximum} allowed`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} has ${value.length} items, at least ${schema.minItems} required`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} has ${value.length} items, at most ${schema.maxItems} allowed`);
    if (schema.items) value.forEach((item, i) => validate(item, schema.items!, `${path}[${i}]`, errors, depth + 1));
  }
  if (actual === "object") {
    const record = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (!(name in record)) errors.push(`${path}.${name} is missing`);
    for (const [name, sub] of Object.entries(schema.properties ?? {})) {
      if (name in record) validate(record[name], sub, `${path}.${name}`, errors, depth + 1);
    }
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(record)) if (!(name in (schema.properties ?? {}))) errors.push(`${path}.${name} is not allowed`);
    }
  }
}

export const modelFreeRuleSets: Record<string, ModelFreeRuleSet> = {
  [fileSha256.kind]: fileSha256,
  [httpOk.kind]: httpOk,
  [jsonSchema.kind]: jsonSchema,
};

export function getModelFreeRuleSet(kind: string): ModelFreeRuleSet | undefined {
  return Object.hasOwn(modelFreeRuleSets, kind) ? modelFreeRuleSets[kind] : undefined;
}
