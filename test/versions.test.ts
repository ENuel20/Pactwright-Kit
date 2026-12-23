/**
 * One Kit version. The release tarballs are named from each package.json, and the CLI (`--version`), the
 * MCP server (its `initialize` answer) and `create-pactwright-seller` (the tarball URLs it writes) each
 * carry the version as a constant. A release that bumps one and not the others ships a scaffolder
 * pointing at tarballs that do not exist.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const version = (dir: string) => (JSON.parse(read(`${dir}/package.json`)) as { version: string }).version;
const KIT = version("packages/core");

describe("Kit version", () => {
  it("is the same in every package the release packs", () => {
    const dirs = [...readdirSync(join(ROOT, "packages")).map((d) => `packages/${d}`), "services/verifier"];
    expect(Object.fromEntries(dirs.map((d) => [d, version(d)]))).toEqual(Object.fromEntries(dirs.map((d) => [d, KIT])));
  });

  it("matches the constants in the CLI, the MCP server and create-pactwright-seller", () => {
    expect(read("packages/cli/src/index.ts")).toContain(`export const VERSION = "${KIT}";`);
    expect(read("packages/create-pactwright-seller/src/index.ts")).toContain(`export const VERSION = "${KIT}";`);
    expect(read("packages/mcp/src/server.ts")).toContain(`version: "${KIT}",`);
  });
});
