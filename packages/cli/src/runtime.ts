/**
 * Shared CLI runtime utilities (Issue #269):
 * - Consistent exit codes across all commands
 * - `NO_COLOR` / `--no-color` handling and ANSI stripping
 * - `--quiet` logging support
 * - `--timeout-ms` validation and AbortController timeout helpers
 */

/** Standard CLI exit codes (matches packages/cli/README.md). */
export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

/** Default bounded HTTP timeout in milliseconds (30 seconds). */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Maximum safe 32-bit signed integer delay for Node.js `setTimeout`. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Error carrying a deterministic CLI exit code. */
export class CliRuntimeError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode = EXIT_CODES.ERROR) {
    super(message);
    this.name = "CliRuntimeError";
    this.exitCode = exitCode;
  }
}

export interface GlobalFlags {
  noColor: boolean;
  quiet: boolean;
  timeoutMs: number;
}

export interface ParsedGlobalFlags {
  flags: GlobalFlags;
  /** Remaining CLI arguments with global flags removed. */
  rest: string[];
}

export interface ColorDetectionOptions {
  noColor?: boolean;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
}

/**
 * Matches standard CSI / OSC ANSI escape sequences.
 * Uses `\x1b` hex escapes rather than literal control characters.
 */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * Returns true if the standard `NO_COLOR` environment variable is set to any
 * non-empty value (https://no-color.org/).
 */
export function isNoColorEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.NO_COLOR;
  return raw !== undefined && raw !== "";
}

/**
 * Determines whether ANSI color output should be disabled.
 * Respects `--no-color`, `NO_COLOR` (any non-empty value), `TERM=dumb`, and non-TTY streams.
 */
export function isColorDisabled(options: ColorDetectionOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (options.noColor) return true;
  if (isNoColorEnv(env)) return true;
  if (env.TERM === "dumb") return true;
  if (options.isTTY === false) return true;
  return false;
}

/** Strips ANSI escape codes from a string. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/** Formats text for terminal output, stripping ANSI sequences when color is disabled. */
export function formatOutput(text: string, options: { noColor: boolean }): string {
  return options.noColor ? stripAnsi(text) : text;
}

export interface CliLogger {
  /** Informational output; suppressed when `quiet` is true. */
  info(message: string): void;
  /** Error output; always emitted even when `quiet` is true. */
  error(message: string): void;
}

export interface CreateLoggerOptions {
  quiet: boolean;
  noColor: boolean;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

/** Creates a CLI logger that respects `--quiet` and `--no-color` / `NO_COLOR`. */
export function createLogger(options: CreateLoggerOptions): CliLogger {
  const out = options.out ?? ((line: string) => console.log(line));
  const err = options.err ?? ((line: string) => console.error(line));
  return {
    info(message: string) {
      if (options.quiet) return;
      out(formatOutput(message, { noColor: options.noColor }));
    },
    error(message: string) {
      err(formatOutput(message, { noColor: options.noColor }));
    },
  };
}

/**
 * Validates and parses a `--timeout-ms` value.
 * Rejects non-integers, zero, negative numbers, and values exceeding `MAX_TIMEOUT_MS`
 * with `CliRuntimeError` (exit code 1).
 */
export function parseTimeoutMs(raw: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliRuntimeError(
      `Invalid --timeout-ms value ${JSON.stringify(raw)}: expected a positive integer in milliseconds`,
      EXIT_CODES.ERROR,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliRuntimeError(
      `Invalid --timeout-ms value ${JSON.stringify(raw)}: must be a positive integer (> 0)`,
      EXIT_CODES.ERROR,
    );
  }
  if (value > MAX_TIMEOUT_MS) {
    throw new CliRuntimeError(
      `Invalid --timeout-ms value ${JSON.stringify(raw)}: must be <= ${MAX_TIMEOUT_MS}`,
      EXIT_CODES.ERROR,
    );
  }
  return value;
}

/**
 * Extracts global CLI flags (`--no-color`, `--quiet` / `-q`, `--timeout-ms <ms>`)
 * from `argv` while preserving all remaining arguments in order.
 * Automatically enables `noColor` when `NO_COLOR` is set in `env`.
 */
export function parseGlobalFlags(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedGlobalFlags {
  let noColorFlag = false;
  let quiet = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (arg === "--no-color") {
      noColorFlag = true;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
      continue;
    }
    if (arg === "--timeout-ms") {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("--") && !/^-\d/.test(next))) {
        throw new CliRuntimeError(
          "--timeout-ms requires a positive integer value in milliseconds",
          EXIT_CODES.ERROR,
        );
      }
      timeoutMs = parseTimeoutMs(next);
      i++;
      continue;
    }
    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parseTimeoutMs(arg.slice("--timeout-ms=".length));
      continue;
    }
    rest.push(arg);
  }

  return {
    flags: {
      noColor: isColorDisabled({ noColor: noColorFlag, env }),
      quiet,
      timeoutMs,
    },
    rest,
  };
}

export interface TimeoutHandle {
  signal: AbortSignal;
  cancel: () => void;
}

/**
 * Creates an `AbortController`-backed timeout signal with deterministic cleanup.
 * Fails closed if `timeoutMs` is not a positive safe integer within `MAX_TIMEOUT_MS`.
 */
export function createTimeoutSignal(timeoutMs: number, parentSignal?: AbortSignal): TimeoutHandle {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new CliRuntimeError(
      `Invalid timeoutMs ${String(timeoutMs)}: must be a positive integer <= ${MAX_TIMEOUT_MS}`,
      EXIT_CODES.ERROR,
    );
  }

  const controller = new AbortController();

  const onParentAbort = () => {
    controller.abort(
      parentSignal?.reason ?? new CliRuntimeError("request aborted", EXIT_CODES.ERROR),
    );
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
      return { signal: controller.signal, cancel: () => {} };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(
      new CliRuntimeError(`request timed out after ${timeoutMs}ms`, EXIT_CODES.ERROR),
    );
  }, timeoutMs);
  timer.unref?.();

  const cancel = () => {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };

  return { signal: controller.signal, cancel };
}

/**
 * Runs an async operation with a bounded `AbortSignal` timeout, always clearing the timer.
 */
export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  const { signal, cancel } = createTimeoutSignal(timeoutMs, parentSignal);
  try {
    return await fn(signal);
  } finally {
    cancel();
  }
}

/**
 * Wraps a `fetch` implementation so every request is bounded by `timeoutMs`.
 */
export function createFetchWithTimeout(
  timeoutMs: number,
  baseFetch: typeof fetch = globalThis.fetch,
): typeof fetch {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new CliRuntimeError(
      `Invalid timeoutMs ${String(timeoutMs)}: must be a positive integer <= ${MAX_TIMEOUT_MS}`,
      EXIT_CODES.ERROR,
    );
  }

  return async (input, init) => {
    return withTimeout(
      (signal) => baseFetch(input, { ...init, signal }),
      timeoutMs,
      init?.signal ?? undefined,
    );
  };
}
