/** Validate a condition JSON file offline and print its canonical JSON and condition_hash. */
import { readFileSync } from "node:fs";
import { VerifierConditionSchema, canonicalize, conditionHash } from "@pactwright-kit/core";

export interface ConditionValidateCommandOptions {
  readFileImpl?: (path: string) => string;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export interface FormattedValidationIssue {
  path: string;
  message: string;
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  let out = "";
  for (const segment of path) {
    if (typeof segment === "number") {
      out += `[${segment}]`;
    } else {
      const key = String(segment);
      out += out.length === 0 ? key : `.${key}`;
    }
  }
  return out;
}

export async function conditionValidate(
  args: string[],
  options?: ConditionValidateCommandOptions,
): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;

  if (args.includes("--help") || args.includes("-h")) {
    log(`usage: pactwright condition-validate <file> [--json]

Validate a condition JSON file against verifier schemas and print its canonical JSON and condition_hash.

Options:
  --json      Print a single JSON object to stdout
  --help, -h  Show this help message`);
    return;
  }

  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");

  const fail = (msg: string, exitCode: number, issues?: FormattedValidationIssue[]): void => {
    if (json) {
      log(JSON.stringify(issues ? { valid: false, error: msg, issues } : { valid: false, error: msg }));
    } else {
      errorLog(msg);
      if (issues) {
        for (const issue of issues) {
          errorLog(`  - ${issue.path}: ${issue.message}`);
        }
      }
    }
    process.exitCode = exitCode;
  };

  for (const arg of rest) {
    if (arg.startsWith("-")) {
      fail(`unknown option: ${arg}`, 2);
      return;
    }
  }

  if (rest.length !== 1) {
    fail("usage: pactwright condition-validate <file> [--json]", 2);
    return;
  }

  const filePath = rest[0]!;
  const reader = options?.readFileImpl ?? ((p: string) => readFileSync(p, "utf8"));

  let rawText: string;
  try {
    rawText = reader(filePath);
  } catch (err) {
    fail(`Failed to read condition file "${filePath}": ${err instanceof Error ? err.message : String(err)}`, 1);
    return;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    fail(`Invalid JSON in "${filePath}": ${err instanceof Error ? err.message : String(err)}`, 1);
    return;
  }

  if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
    fail("Condition must be a JSON object", 1, [{ path: "(root)", message: "expected a JSON object" }]);
    return;
  }

  const result = VerifierConditionSchema.safeParse(parsedJson);
  if (!result.success) {
    const issues: FormattedValidationIssue[] = result.error.issues.map((issue) => ({
      path: formatIssuePath(issue.path),
      message: issue.message,
    }));
    fail("Condition validation failed:", 1, issues);
    return;
  }

  const record = parsedJson as Record<string, unknown>;
  const canonical = canonicalize(record);
  const hash = conditionHash(record);

  if (json) {
    log(
      JSON.stringify({
        valid: true,
        kind: result.data.kind,
        canonical,
        conditionHash: hash,
      }),
    );
    return;
  }

  log(`Valid condition (${result.data.kind})`);
  log(`  Canonical JSON: ${canonical}`);
  log(`  condition_hash: ${hash}`);
}
