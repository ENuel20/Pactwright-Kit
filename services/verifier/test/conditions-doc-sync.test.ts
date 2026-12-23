import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ruleSets } from "../src/rules/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const doc = readFileSync(join(here, "..", "docs", "CONDITIONS.md"), "utf8");

describe("verifier condition documentation", () => {
  it("lists every registered condition kind", () => {
    const kinds = Object.keys(ruleSets);
    expect(kinds.length).toBeGreaterThan(0);
    for (const kind of kinds) {
      expect(doc).toContain(`\`${kind}\``);
    }
  });

  it("documents the contract, amount rules, refusal semantics and eval format", () => {
    for (const heading of ["## The `RuleSet` contract", "## Amount rules", "## Refusal semantics", "## Eval pack format"]) {
      expect(doc).toContain(heading);
    }
  });

  it("fails if an undocumented rule is registered", () => {
    const prospective = [...Object.keys(ruleSets), "new.undocumented.kind"];
    const missing = prospective.filter((kind) => !doc.includes(`\`${kind}\``));
    expect(missing).toEqual(["new.undocumented.kind"]);
  });
});
