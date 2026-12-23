export const LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LEVELS)[number];

export interface LogContext {
  requestId?: string | null;
  pactId?: string | null;
  [key: string]: unknown;
}

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 20;
// Matched against the end of the key, so prefixed names (`x-api-key`, `VERIFIER_SECRET_KEY`,
// `accessToken`) are covered too.
const SENSITIVE_KEY = /(authorization|apikey|secret|secretkey|privatekey|password|token|cookie)$/;

function isSensitive(key: string): boolean {
  return SENSITIVE_KEY.test(key.toLowerCase().replace(/[-_]/g, ""));
}

export function scrub(value: unknown, ancestors: WeakSet<object> = new WeakSet(), depth = 0): unknown {
  switch (typeof value) {
    case "bigint":
      return value.toString();
    case "function":
      return "[Function]";
    case "symbol":
      return "[Symbol]";
    case "undefined":
      return undefined;
    case "object":
      break;
    default:
      return value;
  }
  if (value === null) return null;
  if (depth >= MAX_DEPTH) return "[Truncated]";
  if (ancestors.has(value)) return "[Circular]";

  ancestors.add(value);
  try {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
    }
    if (Array.isArray(value)) {
      return value.map((item) => scrubSafe(item, ancestors, depth + 1));
    }

    const out: Record<string, unknown> = {};
    if (value instanceof Error) {
      out["name"] = value.name;
      out["message"] = value.message;
      out["stack"] = value.stack;
    }
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source)) {
      if (isSensitive(key)) {
        out[key] = REDACTED;
        continue;
      }
      try {
        out[key] = scrubSafe(source[key], ancestors, depth + 1);
      } catch {
        out[key] = "[Unserializable]";
      }
    }
    return out;
  } catch {
    return "[Unserializable]";
  } finally {
    ancestors.delete(value);
  }
}

function scrubSafe(value: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  try {
    return scrub(value, ancestors, depth);
  } catch {
    return "[Unserializable]";
  }
}

function fallbackLine(): string {
  return JSON.stringify({
    ts: new Date().toISOString(),
    level: "error",
    msg: "log_serialization_failed",
    requestId: null,
    pactId: null,
  });
}

function buildLine(level: unknown, msg: unknown, ctx: unknown): string {
  const safeLevel: LogLevel = LEVELS.includes(level as LogLevel) ? (level as LogLevel) : "error";
  const scrubbed = scrub(ctx !== null && typeof ctx === "object" ? ctx : {});
  const rest: Record<string, unknown> =
    scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)
      ? { ...(scrubbed as Record<string, unknown>) }
      : {};

  const requestId = rest["requestId"] ?? null;
  const pactId = rest["pactId"] ?? null;

  delete rest["ts"];
  delete rest["level"];
  delete rest["msg"];
  delete rest["requestId"];
  delete rest["pactId"];

  return JSON.stringify({
    ts: new Date().toISOString(),
    level: safeLevel,
    msg: typeof msg === "string" ? msg : String(scrub(msg)),
    requestId,
    pactId,
    ...rest,
  });
}

export function writeLog(level: LogLevel, msg: string, ctx?: LogContext): void {
  let line: string;
  try {
    line = buildLine(level, msg, ctx);
  } catch {
    line = fallbackLine();
  }
  try {
    process.stdout.write(line + "\n");
  } catch {
    return;
  }
}

export const logger = {
  debug: (msg: string, ctx?: LogContext): void => writeLog("debug", msg, ctx),
  info: (msg: string, ctx?: LogContext): void => writeLog("info", msg, ctx),
  warn: (msg: string, ctx?: LogContext): void => writeLog("warn", msg, ctx),
  error: (msg: string, ctx?: LogContext): void => writeLog("error", msg, ctx),
};
