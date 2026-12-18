// Aggregates accuracy across services/verifier/eval/*.cases.json and prints a Markdown table.
// Exits non-zero if any condition has < 50 cases or < 90% accuracy.
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { toStroops } from "@pactwright-kit/core";
import { getRuleSet } from "../src/rules/index.ts";

export const MIN_CASES = 50;
export const MIN_ACCURACY = 90;

function capOf(value) {
  try { return toStroops(String(value)); } catch { return 0n; }
}

export async function runEvalSummary(rootDir = join(dirname(fileURLToPath(import.meta.url)), ".."), log = console.log) {
  const evalDir = join(rootDir, "eval");
  let files;
  try {
    files = readdirSync(evalDir).filter((f) => f.endsWith(".cases.json")).sort();
  } catch (err) {
    log(`Cannot read eval directory ${evalDir}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  if (files.length === 0) {
    log("No eval/*.cases.json files found.");
    return false;
  }
  const rows = [];
  let allPass = true;
  for (const file of files) {
    const kind = basename(file, ".cases.json");
    let cases;
    try {
      cases = JSON.parse(readFileSync(join(evalDir, file), "utf8"));
    } catch (err) {
      log(`Cannot parse ${file}: ${err instanceof Error ? err.message : String(err)}`);
      allPass = false;
      rows.push({ kind, total: 0, passed: 0, accuracy: "0.0%", status: "FAIL (invalid JSON)" });
      continue;
    }
    if (!Array.isArray(cases)) {
      log(`${file} is not an array of cases`);
      allPass = false;
      rows.push({ kind, total: 0, passed: 0, accuracy: "0.0%", status: "FAIL (not an array)" });
      continue;
    }
    const rule = getRuleSet(kind);
    if (!rule) {
      log(`Rule set for kind '${kind}' is not registered`);
      allPass = false;
      rows.push({ kind, total: cases.length, passed: 0, accuracy: "0.0%", status: "FAIL (rule not registered)" });
      continue;
    }
    let passed = 0;
    for (const c of cases) {
      const d = rule.decide(c.reading, c.condition, capOf(c.cap));
      let ok = d.verdict === c.expected?.verdict;
      if (ok && c.expected?.amountStroops !== undefined) ok = d.amount === BigInt(c.expected.amountStroops);
      if (ok && c.expected?.reason !== undefined) ok = d.reasons.includes(c.expected.reason);
      if (ok) passed++;
    }
    const accuracy = cases.length === 0 ? 0 : (passed / cases.length) * 100;
    const status = cases.length < MIN_CASES ? "FAIL (<50 cases)" : accuracy < MIN_ACCURACY ? "FAIL (<90% accuracy)" : "PASS";
    if (status !== "PASS") allPass = false;
    rows.push({ kind, total: cases.length, passed, accuracy: `${accuracy.toFixed(1)}%`, status });
  }
  log("| Condition | Cases | Passed | Accuracy | Status |");
  log("|---|---:|---:|---:|---|");
  for (const r of rows) log(`| ${r.kind} | ${r.total} | ${r.passed} | ${r.accuracy} | ${r.status} |`);
  return allPass;
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2] ? process.argv[2] : undefined;
  runEvalSummary(target).then((ok) => process.exit(ok ? 0 : 1));
}
