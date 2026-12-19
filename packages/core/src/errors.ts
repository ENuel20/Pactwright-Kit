/** Thrown by every scaffold stub. The message names the ROADMAP task that implements it. */
export class NotImplementedError extends Error {
  constructor(public readonly task: string) {
    super(`Not implemented yet (ROADMAP ${task})`);
    this.name = "NotImplementedError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function notImplemented(task: string): never {
  throw new NotImplementedError(task);
}

/** Machine-readable error codes shared across Pactwright Kit packages. */
export const PACTWRIGHT_ERROR_CODES = [
  "NETWORK_TIMEOUT",
  "NETWORK_ERROR",
  "RATE_LIMITED",
  "BUDGET_DENIED",
  "SCHEMA_INVALID",
  "CRYPTO_MISMATCH",
  "RECEIPT_INVALID",
  "VERDICT_DENIED",
  "VERDICT_UNAVAILABLE",
  "PAYMENT_REJECTED",
  "FACILITATOR_ERROR",
  "PACT_NOT_FOUND",
  "PACT_TERMINAL",
  "CONFIG_INVALID",
  "SSRF_BLOCKED",
  "VALIDATION_ERROR",
  "INTERNAL_ERROR",
] as const;

export type PactwrightErrorCode = (typeof PACTWRIGHT_ERROR_CODES)[number];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(PACTWRIGHT_ERROR_CODES);

const DEFAULT_RETRYABLE: Readonly<Record<PactwrightErrorCode, boolean>> = {
  NETWORK_TIMEOUT: true,
  NETWORK_ERROR: true,
  RATE_LIMITED: true,
  BUDGET_DENIED: false,
  SCHEMA_INVALID: false,
  CRYPTO_MISMATCH: false,
  RECEIPT_INVALID: false,
  VERDICT_DENIED: false,
  VERDICT_UNAVAILABLE: true,
  PAYMENT_REJECTED: false,
  FACILITATOR_ERROR: true,
  PACT_NOT_FOUND: false,
  PACT_TERMINAL: false,
  CONFIG_INVALID: false,
  SSRF_BLOCKED: false,
  VALIDATION_ERROR: false,
  INTERNAL_ERROR: false,
};

const SENSITIVE_KEY_PATTERN =
  /secret|authorization|password|passwd|token|api[-_]?key|private[-_]?key|credential|cookie|bearer/i;

export function isPactwrightErrorCode(value: unknown): value is PactwrightErrorCode {
  return typeof value === "string" && ERROR_CODE_SET.has(value);
}

export interface PactwrightErrorOptions {
  code: PactwrightErrorCode;
  retryable?: boolean;
  cause?: unknown;
  details?: Record<string, unknown>;
}

export interface PactwrightErrorJSON {
  name: string;
  code: PactwrightErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  cause?: PactwrightErrorJSON | { name: string; message: string } | string;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    out[key] = sanitizeValue(entry, seen);
  }
  return out;
}

function sanitizeCause(
  cause: unknown,
): PactwrightErrorJSON | { name: string; message: string } | string | undefined {
  if (cause instanceof PactwrightError) {
    return cause.toJSON();
  }
  if (cause instanceof Error) {
    return { name: cause.name, message: cause.message };
  }
  if (typeof cause === "string" || typeof cause === "number" || typeof cause === "boolean") {
    return String(cause);
  }
  return undefined;
}

/**
 * Base structured error for all Pactwright Kit packages.
 * Preserves `Error.cause`, `instanceof` across ESM builds, and strips sensitive metadata in `toJSON()`.
 */
export class PactwrightError extends Error {
  public readonly code: PactwrightErrorCode;
  public readonly retryable: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, options: PactwrightErrorOptions) {
    if (typeof message !== "string" || message.trim().length === 0) {
      throw new TypeError("PactwrightError message must be a non-empty string");
    }
    if (!options || typeof options !== "object" || !isPactwrightErrorCode(options.code)) {
      const badCode =
        options && typeof options === "object" ? (options as { code?: unknown }).code : options;
      throw new TypeError(`Invalid PactwrightError code: ${String(badCode)}`);
    }
    if (options.retryable !== undefined && typeof options.retryable !== "boolean") {
      throw new TypeError("PactwrightError retryable must be a boolean");
    }
    if (
      options.details !== undefined &&
      (typeof options.details !== "object" ||
        options.details === null ||
        Array.isArray(options.details))
    ) {
      throw new TypeError("PactwrightError details must be a plain object");
    }

    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);

    this.code = options.code;
    this.retryable = options.retryable ?? DEFAULT_RETRYABLE[options.code];
    this.details = options.details;
  }

  toJSON(): PactwrightErrorJSON {
    const json: PactwrightErrorJSON = {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };

    if (this.details !== undefined) {
      const sanitized = sanitizeValue(this.details, new WeakSet<object>()) as Record<
        string,
        unknown
      >;
      if (Object.keys(sanitized).length > 0) {
        json.details = sanitized;
      }
    }

    if (this.cause !== undefined) {
      const safeCause = sanitizeCause(this.cause);
      if (safeCause !== undefined) {
        json.cause = safeCause;
      }
    }

    return json;
  }
}

export type SubclassErrorOptions = Omit<PactwrightErrorOptions, "code">;

export class PactwrightNetworkError extends PactwrightError {
  constructor(
    message: string,
    options?: SubclassErrorOptions & {
      code?: "NETWORK_ERROR" | "NETWORK_TIMEOUT" | "RATE_LIMITED";
    },
  ) {
    super(message, {
      ...options,
      code: options?.code ?? "NETWORK_ERROR",
    });
  }
}

export class PactwrightBudgetError extends PactwrightError {
  constructor(message: string, options?: SubclassErrorOptions) {
    super(message, {
      ...options,
      code: "BUDGET_DENIED",
    });
  }
}

export class PactwrightSchemaError extends PactwrightError {
  constructor(message: string, options?: SubclassErrorOptions) {
    super(message, {
      ...options,
      code: "SCHEMA_INVALID",
    });
  }
}

export class PactwrightCryptoError extends PactwrightError {
  constructor(
    message: string,
    options?: SubclassErrorOptions & { code?: "CRYPTO_MISMATCH" | "RECEIPT_INVALID" },
  ) {
    super(message, {
      ...options,
      code: options?.code ?? "CRYPTO_MISMATCH",
    });
  }
}

export function isPactwrightError(value: unknown): value is PactwrightError {
  return value instanceof PactwrightError;
}
