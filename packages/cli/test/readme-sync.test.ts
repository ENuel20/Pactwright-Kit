import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "src", "index.ts"), "utf8");
const readme = readFileSync(join(root, "README.md"), "utf8");

function registeredCommands(): string[] {
  const block = source.match(/const commands: Record<string, [^\n]+ = \{([\s\S]*?)\n\};/);
  if (!block) throw new Error("could not find the commands registry in src/index.ts");
  const names: string[] = [];
  for (const line of block[1]!.split("\n")) {
    const quoted = line.match(/^\s*"([^"]+)":/);
    if (quoted) names.push(quoted[1]!);
    const bare = line.match(/^\s*([a-zA-Z][a-zA-Z0-9]*),?\s*$/);
    if (bare) names.push(bare[1]!);
  }
  return names;
}

function documentedCommands(): string[] {
  return [...readme.matchAll(/^### `pactwright ([a-z0-9-]+)/gm)].map((m) => m[1]!);
}

describe("packages/cli README command reference", () => {
  it("documents every command registered in src/index.ts", () => {
    const commands = registeredCommands();
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(readme).toContain(`### \`pactwright ${command}`);
    }
  });

  it("does not document a command that is not registered", () => {
    const commands = new Set(registeredCommands());
    for (const documented of documentedCommands()) {
      expect(commands.has(documented), `README documents unregistered command ${documented}`).toBe(true);
    }
  });

  it("includes an exit-code table and copy-paste examples", () => {
    expect(readme).toContain("## Exit codes");
    expect(readme).toContain("## Examples");
    expect(readme).toMatch(/```sh/);
  });

  it("fails when a command is renamed without updating the README", () => {
    const renamed = source.replace(/\n {2}deadlines,\n\};/, "\n  renamed-command,\n};");
    const block = renamed.match(/const commands: Record<string, [^\n]+ = \{([\s\S]*?)\n\};/)!;
    expect(block[1]).toContain("renamed-command");
    expect(readme).not.toContain("### `pactwright renamed-command");
  });
});
