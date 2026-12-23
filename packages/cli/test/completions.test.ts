import { describe, expect, it } from "vitest";
import {
  completions,
  generateCompletions,
  registeredCommands,
  SUPPORTED_SHELLS,
} from "../src/index.ts";

describe("pactwright completions", () => {
  const allCommands = registeredCommands();

  it.each(SUPPORTED_SHELLS)(
    "generates a valid %s completion script containing every registered subcommand",
    async (shell) => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await completions([shell], {
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
      });

      expect(process.exitCode).toBe(0);
      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);

      const script = logs[0]!;
      expect(allCommands.length).toBeGreaterThan(4);
      for (const cmd of allCommands) {
        expect(script, `${shell} script missing command ${cmd}`).toContain(cmd);
      }

      if (shell === "bash") {
        expect(script).toContain("_pactwright_completions()");
        expect(script).toContain("complete -F _pactwright_completions pactwright");
      } else if (shell === "zsh") {
        expect(script).toContain("#compdef pactwright");
        expect(script).toContain("_describe -t commands");
      } else if (shell === "fish") {
        expect(script).toContain("complete -c pactwright");
        expect(script).toContain("__fish_use_subcommand");
      }
    },
  );

  it("dynamically derives subcommands from the provided command list", () => {
    const custom = ["alpha-cmd", "beta-cmd"];
    for (const shell of SUPPORTED_SHELLS) {
      const script = generateCompletions(shell, custom);
      expect(script).toContain("alpha-cmd");
      expect(script).toContain("beta-cmd");
      expect(script).not.toContain("receipt-verify");
    }
  });

  it("rejects unsupported shell names with exit code 1 and lists supported shells", async () => {
    for (const bad of ["powershell", "tcsh", "cmd", ""]) {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await completions([bad], {
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
      });

      expect(process.exitCode, `shell=${bad}`).toBe(1);
      expect(logs).toHaveLength(0);
      const errOut = errors.join("\n");
      expect(errOut).toContain("bash");
      expect(errOut).toContain("zsh");
      expect(errOut).toContain("fish");
    }
    process.exitCode = 0;
  });

  it("rejects missing shell argument or extra arguments with exit code 1", async () => {
    for (const badArgs of [[], ["bash", "extra"]]) {
      const errors: string[] = [];
      process.exitCode = 0;

      await completions(badArgs, {
        log: () => {},
        error: (m) => errors.push(m),
      });

      expect(process.exitCode).toBe(1);
      const errOut = errors.join("\n");
      expect(errOut).toContain("bash");
      expect(errOut).toContain("zsh");
      expect(errOut).toContain("fish");
    }
    process.exitCode = 0;
  });

  it("prints help with --help and exits 0", async () => {
    const logs: string[] = [];
    process.exitCode = 0;
    await completions(["--help"], { log: (m) => logs.push(m), error: () => {} });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("pactwright completions <bash|zsh|fish>");
  });
});
