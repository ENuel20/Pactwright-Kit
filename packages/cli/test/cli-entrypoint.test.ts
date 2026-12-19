/**
 * End-to-end CLI argument parsing and fail-closed error tests (ROADMAP K-36, issue #272).
 *
 * Most cases run through the exported `runCli` entrypoint in-process so the suite stays fast.
 * Two cases spawn the built binary to prove the real process exits cleanly with no unhandled
 * rejection. Nothing touches the network.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { VERSION, runCli } from "../src/index.ts";

const cliBin = path.resolve(__dirname, "../dist/index.js");
const VALID_ADDRESS = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(args: string[]): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = undefined;
  const code = await runCli(args, {
    log: (msg) => out.push(msg),
    error: (msg) => err.push(msg),
    warn: (msg) => err.push(msg),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

function runBinary(args: string[]): { status: number | null; stdout: string; stderr: string; error?: Error } {
  const result = spawnSync(process.execPath, [cliBin, ...args], {
    encoding: "utf8",
    timeout: 4_000,
    env: { PATH: process.env.PATH },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.error ? { error: result.error } : {}),
  };
}

afterEach(() => {
  process.exitCode = undefined;
});

describe("pactwright CLI entrypoint", () => {
  it("prints help for --help, -h and help, and exits 0", async () => {
    for (const args of [["--help"], ["-h"], ["help"]]) {
      const result = await run(args);
      expect(result.code, JSON.stringify(args)).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Usage: pactwright <command> [options]");
      expect(result.stdout).toContain("budget-check");
      expect(result.stdout).toContain("--version");
    }
  });

  it("prints the version for --version, -v and version, and exits 0", async () => {
    for (const args of [["--version"], ["-v"], ["version"]]) {
      const result = await run(args);
      expect(result.code, JSON.stringify(args)).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe(VERSION);
    }
  });

  it("exits 2 with usage on unknown subcommands, empty commands and --", async () => {
    for (const args of [["does-not-exist"], [""], ["--"]]) {
      const result = await run(args);
      expect(result.code, JSON.stringify(args)).toBe(2);
      expect(result.stderr).toContain("usage: pactwright <");
      expect(result.stdout).toBe("");
    }
  });

  it("exits 2 with a clear message when required flags or arguments are missing", async () => {
    const cases: Array<{ args: string[]; message: string }> = [
      { args: ["verify"], message: "usage: pactwright verify" },
      { args: ["envelope"], message: "pactwright envelope" },
      { args: ["pact"], message: "usage: pactwright pact" },
      { args: ["agent-create"], message: "usage: pactwright agent-create" },
      { args: ["agent-topup"], message: "usage: pactwright agent-topup" },
      { args: ["budget-check"], message: "usage: pactwright budget-check" },
      { args: ["canary"], message: "the canary is not configured" },
      { args: ["demo", "--unknown"], message: "unknown option --unknown" },
    ];
    const cleared = ["SPONSOR_SECRET", "FUNDER_SECRET", "CANARY_BUYER_SECRET", "GITHUB_TOKEN", "STELLAR_NETWORK"];
    const saved = Object.fromEntries(cleared.map((key) => [key, process.env[key]]));
    for (const key of cleared) delete process.env[key];
    try {
      for (const testCase of cases) {
        const result = await run(testCase.args);
        expect(result.code, JSON.stringify(testCase.args)).toBe(2);
        expect(result.stderr, JSON.stringify(testCase.args)).toContain(testCase.message);
      }
    } finally {
      for (const key of cleared) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("rejects invalid network values before any network call", async () => {
    const badFlag = await run(["budget-check", VALID_ADDRESS, "--network", "mainnet"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain('--network must be "testnet" or "pubnet"');

    const saved = process.env.STELLAR_NETWORK;
    process.env.STELLAR_NETWORK = "lightspeed";
    try {
      const badEnv = await run(["budget-check", VALID_ADDRESS]);
      expect(badEnv.code).toBe(2);
      expect(badEnv.stderr).toContain('--network must be "testnet" or "pubnet"');
    } finally {
      if (saved === undefined) delete process.env.STELLAR_NETWORK;
      else process.env.STELLAR_NETWORK = saved;
    }

    const missingValue = await run(["budget-check", VALID_ADDRESS, "--network"]);
    expect(missingValue.code).toBe(2);
    expect(missingValue.stderr).toContain("--network needs a value");
  });

  it("handles the -- terminator and empty string arguments without crashing", async () => {
    for (const args of [
      ["budget-check", "--"],
      ["budget-check", "--", ""],
      ["budget-check", ""],
      ["budget-check", "--", "--not-a-flag"],
    ]) {
      const result = await run(args);
      expect(result.code, JSON.stringify(args)).toBe(2);
      expect(result.stdout).toBe("");
    }
  });

  it("catches command failures and exits 1 with no unhandled rejection", async () => {
    const create = await run(["agent-create", "--sponsor-secret", "not-a-secret"]);
    expect(create.code).toBe(1);
    expect(create.stderr).toContain("Failed to create agent account");

    const topup = await run(["agent-topup", VALID_ADDRESS, "1", "--funder-secret", "not-a-secret"]);
    expect(topup.code).toBe(1);
    expect(topup.stderr).toContain("Failed to top up agent account");
  });

  it("spawns the built binary with clean non-zero exit codes and no unhandled exceptions", () => {
    const unknown = runBinary(["does-not-exist"]);
    expect(unknown.error).toBeUndefined();
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("usage: pactwright <");
    expect(`${unknown.stdout}\n${unknown.stderr}`).not.toMatch(
      /UnhandledPromiseRejection|unhandledRejection|ERR_UNHANDLED_REJECTION/,
    );

    const failed = runBinary(["agent-create", "--sponsor-secret", "not-a-secret"]);
    expect(failed.error).toBeUndefined();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("Failed to create agent account");
    expect(`${failed.stdout}\n${failed.stderr}`).not.toMatch(
      /UnhandledPromiseRejection|unhandledRejection|ERR_UNHANDLED_REJECTION/,
    );
  });
});
