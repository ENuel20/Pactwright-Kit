import { describe, expect, it, vi } from "vitest";
import {
  CliRuntimeError,
  DEFAULT_TIMEOUT_MS,
  EXIT_CODES,
  MAX_TIMEOUT_MS,
  createFetchWithTimeout,
  createLogger,
  createTimeoutSignal,
  formatOutput,
  isColorDisabled,
  isNoColorEnv,
  parseGlobalFlags,
  parseTimeoutMs,
  stripAnsi,
  withTimeout,
} from "../src/runtime.ts";

describe("CLI runtime utilities (#269)", () => {
  describe("EXIT_CODES", () => {
    it("exposes standard deterministic exit codes", () => {
      expect(EXIT_CODES.OK).toBe(0);
      expect(EXIT_CODES.ERROR).toBe(1);
      expect(EXIT_CODES.USAGE).toBe(2);
    });
  });

  describe("NO_COLOR handling and ANSI stripping", () => {
    it("automatically respects NO_COLOR=1 and any non-empty NO_COLOR env value", () => {
      expect(isNoColorEnv({ NO_COLOR: "1" })).toBe(true);
      expect(isNoColorEnv({ NO_COLOR: "true" })).toBe(true);
      expect(isNoColorEnv({ NO_COLOR: "0" })).toBe(true);
      expect(isNoColorEnv({ NO_COLOR: "" })).toBe(false);
      expect(isNoColorEnv({})).toBe(false);
    });

    it("disables color on --no-color, NO_COLOR env, TERM=dumb, or non-TTY", () => {
      expect(isColorDisabled({ noColor: true, env: {} })).toBe(true);
      expect(isColorDisabled({ env: { NO_COLOR: "1" } })).toBe(true);
      expect(isColorDisabled({ env: { TERM: "dumb" } })).toBe(true);
      expect(isColorDisabled({ env: {}, isTTY: false })).toBe(true);
      expect(isColorDisabled({ env: {}, isTTY: true })).toBe(false);
    });

    it("strips ANSI escape sequences cleanly when noColor is enabled", () => {
      const colored = "\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m";
      expect(stripAnsi(colored)).toBe("PASS FAIL");
      expect(formatOutput(colored, { noColor: true })).toBe("PASS FAIL");
      expect(formatOutput(colored, { noColor: false })).toBe(colored);
    });
  });

  describe("createLogger (--quiet and --no-color)", () => {
    it("suppresses info messages in quiet mode but still emits errors", () => {
      const out = vi.fn();
      const err = vi.fn();
      const logger = createLogger({ quiet: true, noColor: true, out, err });

      logger.info("\x1b[32mhello\x1b[0m");
      logger.error("\x1b[31mboom\x1b[0m");

      expect(out).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledWith("boom");
    });

    it("emits formatted info and error messages when not quiet", () => {
      const out = vi.fn();
      const err = vi.fn();
      const logger = createLogger({ quiet: false, noColor: false, out, err });

      logger.info("\x1b[32mok\x1b[0m");
      expect(out).toHaveBeenCalledWith("\x1b[32mok\x1b[0m");
      expect(err).not.toHaveBeenCalled();
    });
  });

  describe("parseTimeoutMs & parseGlobalFlags", () => {
    it("parses valid positive integer timeouts", () => {
      expect(parseTimeoutMs("1")).toBe(1);
      expect(parseTimeoutMs("5000")).toBe(5000);
      expect(parseTimeoutMs(String(MAX_TIMEOUT_MS))).toBe(MAX_TIMEOUT_MS);
    });

    it.each([
      "0",
      "-1",
      "-500",
      "abc",
      "1.5",
      "",
      "NaN",
      "Infinity",
      "100ms",
      String(MAX_TIMEOUT_MS + 1),
    ])("rejects invalid --timeout-ms %j with exit code 1", (bad) => {
      let caught: unknown;
      try {
        parseTimeoutMs(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CliRuntimeError);
      expect((caught as CliRuntimeError).exitCode).toBe(EXIT_CODES.ERROR);
    });

    it("parses --no-color, --quiet/-q, and --timeout-ms while preserving command args", () => {
      const parsed = parseGlobalFlags(
        ["--no-color", "--quiet", "--timeout-ms", "2500", "pact", "abc123", "--json"],
        {},
      );
      expect(parsed.flags).toEqual({
        noColor: true,
        quiet: true,
        timeoutMs: 2500,
      });
      expect(parsed.rest).toEqual(["pact", "abc123", "--json"]);
    });

    it("supports --timeout-ms=<ms> syntax and short -q", () => {
      const parsed = parseGlobalFlags(["pact", "abc", "-q", "--timeout-ms=1200"], {});
      expect(parsed.flags).toEqual({
        noColor: false,
        quiet: true,
        timeoutMs: 1200,
      });
      expect(parsed.rest).toEqual(["pact", "abc"]);
    });

    it("automatically enables noColor when NO_COLOR=1 is set in env", () => {
      const parsed = parseGlobalFlags(["verify", "env.json"], { NO_COLOR: "1" });
      expect(parsed.flags.noColor).toBe(true);
      expect(parsed.flags.quiet).toBe(false);
      expect(parsed.flags.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(parsed.rest).toEqual(["verify", "env.json"]);
    });

    it("stops parsing global flags after -- delimiter", () => {
      const parsed = parseGlobalFlags(["verify", "--", "--no-color", "--timeout-ms", "0"], {});
      expect(parsed.flags.noColor).toBe(false);
      expect(parsed.flags.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(parsed.rest).toEqual(["verify", "--", "--no-color", "--timeout-ms", "0"]);
    });

    it("rejects --timeout-ms 0 and negative values via parseGlobalFlags with exit code 1", () => {
      for (const argv of [
        ["--timeout-ms", "0"],
        ["--timeout-ms", "-10"],
        ["--timeout-ms=0"],
        ["--timeout-ms=-5"],
      ]) {
        let caught: unknown;
        try {
          parseGlobalFlags(argv, {});
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CliRuntimeError);
        expect((caught as CliRuntimeError).exitCode).toBe(EXIT_CODES.ERROR);
      }
    });

    it("rejects missing value after --timeout-ms with exit code 1", () => {
      for (const argv of [["--timeout-ms"], ["--timeout-ms", "--quiet"]]) {
        let caught: unknown;
        try {
          parseGlobalFlags(argv, {});
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CliRuntimeError);
        expect((caught as CliRuntimeError).exitCode).toBe(EXIT_CODES.ERROR);
      }
    });
  });

  describe("AbortController timeout helpers", () => {
    it("aborts after the configured timeout using fake timers", () => {
      vi.useFakeTimers();
      try {
        const { signal, cancel } = createTimeoutSignal(100);
        expect(signal.aborted).toBe(false);
        vi.advanceTimersByTime(99);
        expect(signal.aborted).toBe(false);
        vi.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
        expect(signal.reason).toBeInstanceOf(CliRuntimeError);
        expect((signal.reason as CliRuntimeError).exitCode).toBe(EXIT_CODES.ERROR);
        cancel();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not abort if cancel() is called before deadline", () => {
      vi.useFakeTimers();
      try {
        const { signal, cancel } = createTimeoutSignal(100);
        cancel();
        vi.advanceTimersByTime(200);
        expect(signal.aborted).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("forwards parent AbortSignal cancellation immediately", () => {
      const parent = new AbortController();
      parent.abort(new Error("parent cancelled"));
      const { signal, cancel } = createTimeoutSignal(5000, parent.signal);
      expect(signal.aborted).toBe(true);
      cancel();
    });

    it("rejects invalid timeoutMs values in createTimeoutSignal and createFetchWithTimeout", () => {
      expect(() => createTimeoutSignal(0)).toThrow(CliRuntimeError);
      expect(() => createTimeoutSignal(-10)).toThrow(CliRuntimeError);
      expect(() => createTimeoutSignal(1.5)).toThrow(CliRuntimeError);
      expect(() => createTimeoutSignal(MAX_TIMEOUT_MS + 1)).toThrow(CliRuntimeError);
      expect(() => createFetchWithTimeout(0)).toThrow(CliRuntimeError);
      expect(() => createFetchWithTimeout(-1)).toThrow(CliRuntimeError);
    });

    it("withTimeout resolves fast work and rejects timed-out work", async () => {
      const ok = await withTimeout(async () => "done", 1000);
      expect(ok).toBe("done");

      vi.useFakeTimers();
      try {
        const promise = withTimeout(
          (signal) =>
            new Promise<string>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
          50,
        );
        const assertion = expect(promise).rejects.toThrow(/timed out after 50ms/);
        await vi.advanceTimersByTimeAsync(50);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    it("createFetchWithTimeout passes an AbortSignal that aborts stalled requests", async () => {
      vi.useFakeTimers();
      try {
        const stalledFetch: typeof fetch = (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });

        const boundedFetch = createFetchWithTimeout(75, stalledFetch);
        const req = boundedFetch("https://example.test/data");
        const assertion = expect(req).rejects.toThrow(/timed out after 75ms/);
        await vi.advanceTimersByTimeAsync(75);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
