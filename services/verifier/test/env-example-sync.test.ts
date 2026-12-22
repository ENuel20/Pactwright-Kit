import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const config = readFileSync(join(here, "..", "src", "config.ts"), "utf8");
const example = readFileSync(join(here, "..", "..", "..", ".env.example"), "utf8");

/** Names read as `env.NAME`, or passed as a string: `required("NAME")`, `env[portVar]`. */
function variablesRead(source: string): string[] {
  const names = [...source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b|"([A-Z][A-Z0-9_]*)"/g)].map(
    (m) => (m[1] ?? m[2])!,
  );
  return [...new Set(names)].sort();
}

/** A whole-word match, so `VERIFIER_PORT` does not count as listing `PORT`. */
function unlisted(source: string, envExample: string): string[] {
  return variablesRead(source).filter((name) => !new RegExp(`\\b${name}\\b`).test(envExample));
}

describe(".env.example and the verifier config", () => {
  it("finds every way config.ts reads a variable", () => {
    expect(variablesRead(config)).toEqual(
      expect.arrayContaining([
        "DATABASE_URL",
        "NON_DELIVERY_TIMEOUT_SEC",
        "PORT",
        "VERIFIER_SECRET_KEY",
      ]),
    );
  });

  it("lists every variable config.ts reads", () => {
    expect(unlisted(config, example)).toEqual([]);
  });

  it("fails if config.ts reads an unlisted variable", () => {
    const prospective = `${config}\nenv.NEW_UNLISTED_A; required("NEW_UNLISTED_B");`;
    expect(unlisted(prospective, example)).toEqual(["NEW_UNLISTED_A", "NEW_UNLISTED_B"]);
  });

  it("gives NON_DELIVERY_TIMEOUT_SEC its unit and the default config.ts uses", () => {
    const fallback = /positiveInt\(env\.NON_DELIVERY_TIMEOUT_SEC, (\d+)/.exec(config)?.[1];
    expect(fallback).toBeDefined();
    expect(example).toMatch(
      new RegExp(`^NON_DELIVERY_TIMEOUT_SEC=.*seconds.*defaults to ${fallback}$`, "m"),
    );
  });
});
