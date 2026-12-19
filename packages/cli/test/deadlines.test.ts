import { afterEach, describe, expect, it } from "vitest";
import {
  computeDeadlines,
  deadlines,
  parseWindow,
  secondsToLedgers,
  SECONDS_PER_LEDGER,
} from "../src/commands/deadlines.ts";

function run(args: string[]) {
  const logs: string[] = [];
  const errors: string[] = [];
  process.exitCode = 0;
  return deadlines(args, {
    log: (msg) => logs.push(msg),
    error: (msg) => errors.push(msg),
  }).then(() => ({ logs, errors, exitCode: process.exitCode }));
}

afterEach(() => {
  process.exitCode = 0;
});

describe("pactwright deadlines", () => {
  it("supports s, m, h and d duration suffixes", () => {
    expect(SECONDS_PER_LEDGER).toBe(5);
    expect(parseWindow("5s")).toBe(5);
    expect(parseWindow("1m")).toBe(60);
    expect(parseWindow("1h")).toBe(3600);
    expect(parseWindow("1d")).toBe(86400);
    expect(secondsToLedgers(5)).toBe(1);
    expect(secondsToLedgers(6)).toBe(2);
    expect(secondsToLedgers(60)).toBe(12);
    expect(secondsToLedgers(3600)).toBe(720);
    expect(secondsToLedgers(86400)).toBe(17280);
  });

  it("computes absolute ledger deadlines and respects max-pact-ledgers at the boundary", () => {
    const result = computeDeadlines({
      currentLedger: 1000,
      verdictWindow: "5m",
      settleWindow: "1h",
      maxPactLedgers: 720,
    });
    expect(result).toEqual({
      currentLedger: 1000,
      verdictWindow: "5m",
      settleWindow: "1h",
      verdictLedgers: 60,
      settleLedgers: 720,
      verdictDeadline: 1060,
      settleDeadline: 1720,
      maxPactLedgers: 720,
    });
  });

  it("prints a single JSON object with --json", async () => {
    const { logs, errors, exitCode } = await run([
      "--current-ledger",
      "1000",
      "--verdict-window",
      "5m",
      "--settle-window",
      "1h",
      "--json",
    ]);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(0);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual({
      currentLedger: 1000,
      verdictWindow: "5m",
      settleWindow: "1h",
      verdictLedgers: 60,
      settleLedgers: 720,
      verdictDeadline: 1060,
      settleDeadline: 1720,
    });
  });

  it("accepts --flag=value syntax and prints a human summary", async () => {
    const { logs, errors, exitCode } = await run([
      "--current-ledger=2000",
      "--verdict-window=10s",
      "--settle-window=1m",
      "--max-pact-ledgers=12",
    ]);
    expect(errors).toEqual([]);
    expect(exitCode).toBe(0);
    expect(logs.join("\n")).toContain("verdict_deadline 2002");
    expect(logs.join("\n")).toContain("settle_deadline 2012");
    expect(logs.join("\n")).toContain("Max pact ledgers");
  });

  it("rejects settle_deadline <= verdict_deadline", async () => {
    expect(() =>
      computeDeadlines({ currentLedger: 10, verdictWindow: "1h", settleWindow: "1h" }),
    ).toThrow(/settle_deadline/);
    expect(() =>
      computeDeadlines({ currentLedger: 10, verdictWindow: "2h", settleWindow: "1h" }),
    ).toThrow(/settle_deadline \(.*\) must be greater than verdict_deadline/);
    const equal = await run([
      "--current-ledger",
      "10",
      "--verdict-window",
      "5m",
      "--settle-window",
      "5m",
      "--json",
    ]);
    expect(equal.exitCode).toBe(2);
    expect(JSON.parse(equal.logs[0]!).error).toMatch(/settle_deadline/);
  });

  it("rejects a settle window that exceeds max_pact_ledgers", () => {
    expect(() =>
      computeDeadlines({
        currentLedger: 10,
        verdictWindow: "1m",
        settleWindow: "1h",
        maxPactLedgers: 719,
      }),
    ).toThrow(/exceeds max_pact_ledgers/);
    expect(() =>
      computeDeadlines({
        currentLedger: 10,
        verdictWindow: "1m",
        settleWindow: "1h",
        maxPactLedgers: 0,
      }),
    ).toThrow(/max-pact-ledgers must be a positive integer/);
  });

  it("rejects zero, negative, fractional and unsupported windows", () => {
    for (const bad of ["0s", "0m", "0h", "0d", "-5m", "1.5h", "5", "5x", "m5", "", "  "]) {
      expect(() => parseWindow(bad), bad).toThrow();
    }
    expect(() =>
      computeDeadlines({ currentLedger: 1, verdictWindow: "0m", settleWindow: "1m" }),
    ).toThrow(/greater than zero/);
  });

  it("fails closed on missing, malformed or unknown arguments", async () => {
    const cases: Array<{ args: string[]; pattern: RegExp }> = [
      { args: ["--current-ledger", "1", "--verdict-window", "1m"], pattern: /--settle-window/ },
      { args: ["--current-ledger", "abc", "--verdict-window", "1m", "--settle-window", "1h"], pattern: /current-ledger must be an integer/ },
      { args: ["--current-ledger", "-1", "--verdict-window", "1m", "--settle-window", "1h"], pattern: /current-ledger must be an integer/ },
      { args: ["--current-ledger", "1.5", "--verdict-window", "1m", "--settle-window", "1h"], pattern: /current-ledger must be an integer/ },
      { args: ["--current-ledger", "1", "--verdict-window", "0m", "--settle-window", "1h"], pattern: /greater than zero/ },
      { args: ["--current-ledger", "1", "--verdict-window", "1m", "--settle-window", "1x"], pattern: /invalid duration/ },
      { args: ["--current-ledger", "1", "--verdict-window", "1m", "--settle-window", "1h", "--max-pact-ledgers", "0"], pattern: /max-pact-ledgers must be greater than zero/ },
      { args: ["--current-ledger", "1", "--verdict-window", "1m", "--settle-window", "1h", "--max-pact-ledgers"], pattern: /requires a value/ },
      { args: ["--current-ledger", "1", "--verdict-window", "1m", "--settle-window", "1h", "--unknown"], pattern: /unknown argument/ },
    ];
    for (const { args, pattern } of cases) {
      const { logs, errors, exitCode } = await run([...args, "--json"]);
      expect(exitCode, args.join(" ")).toBe(2);
      expect(errors, args.join(" ")).toEqual([]);
      expect(logs, args.join(" ")).toHaveLength(1);
      expect(JSON.parse(logs[0]!).error, args.join(" ")).toMatch(pattern);
    }
  });

  it("prints usage on --help without failing", async () => {
    const { logs, errors, exitCode } = await run(["--help"]);
    expect(exitCode).toBe(0);
    expect(errors).toEqual([]);
    expect(logs.join("\n")).toContain("pactwright deadlines");
    expect(logs.join("\n")).toContain("--verdict-window");
  });
});
