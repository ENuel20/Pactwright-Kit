/**
 * Bounded retry with exponential backoff and jitter for the agent (ROADMAP K-34, issue #274).
 *
 * Soroban RPC and hosted facilitators occasionally answer 429 or 503 during load spikes. This
 * helper retries only transient failures, honors `Retry-After` headers, and stops immediately
 * when its `AbortSignal` fires or its overall deadline would pass.
 *
 * Idempotency: the context carries one `idempotencyKey` for every attempt. Use the same key on
 * each retry so a retried purchase derives the same nonce and never double-funds a pact.
 */

export class RetryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryConfigError";
  }
}

export class RetryDeadlineError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetryDeadlineError";
  }
}

export interface RetryContext {
  /** 1-based attempt number. */
  attempt: number;
  /** The same key on every attempt, when the caller supplied one. */
  idempotencyKey?: string;
}

export interface RetryAttemptInfo {
  attempt: number;
  delayMs: number;
  error: unknown;
  idempotencyKey?: string;
}

export interface RetryOptions {
  /** Total attempts including the first. Default: 3. Must be an integer >= 1. */
  maxAttempts?: number;
  /** First backoff delay in milliseconds. Default: 250. Must be >= 0 and finite. */
  baseDelayMs?: number;
  /** Cap for the computed exponential delay. Default: 10_000. Must be >= 0 and finite. */
  maxDelayMs?: number;
  /** Add equal jitter to the computed delay. Default: true. */
  jitter?: boolean;
  /** Overall budget from the start of the call, in milliseconds. Must be > 0 and finite. */
  deadlineMs?: number;
  /** Cancels the wait between attempts immediately. */
  signal?: AbortSignal;
  /** Deterministic random source for tests. Returns a number in [0, 1). */
  random?: () => number;
  /** Overrides the default retryable-error classification. */
  retryOn?: (error: unknown) => boolean;
  /** Observes each retry before it waits. */
  onRetry?: (info: RetryAttemptInfo) => void;
  /** Preserved across retries; passed to the operation through `RetryContext`. */
  idempotencyKey?: string;
}

export type RetryOperation<T> = (context: RetryContext) => Promise<T>;

function validateOptions(options: RetryOptions): Required<Pick<RetryOptions, "maxAttempts" | "baseDelayMs" | "maxDelayMs" | "jitter">> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RetryConfigError("maxAttempts must be an integer >= 1");
  }
  const baseDelayMs = options.baseDelayMs ?? 250;
  if (typeof baseDelayMs !== "number" || !Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RetryConfigError("baseDelayMs must be a finite number >= 0");
  }
  const maxDelayMs = options.maxDelayMs ?? 10_000;
  if (typeof maxDelayMs !== "number" || !Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RetryConfigError("maxDelayMs must be a finite number >= 0");
  }
  if (options.deadlineMs !== undefined) {
    if (typeof options.deadlineMs !== "number" || !Number.isFinite(options.deadlineMs) || options.deadlineMs <= 0) {
      throw new RetryConfigError("deadlineMs must be a finite number > 0");
    }
  }
  if (options.jitter !== undefined && typeof options.jitter !== "boolean") {
    throw new RetryConfigError("jitter must be a boolean");
  }
  if (options.retryOn !== undefined && typeof options.retryOn !== "function") {
    throw new RetryConfigError("retryOn must be a function");
  }
  if (options.onRetry !== undefined && typeof options.onRetry !== "function") {
    throw new RetryConfigError("onRetry must be a function");
  }
  if (options.random !== undefined && typeof options.random !== "function") {
    throw new RetryConfigError("random must be a function");
  }
  if (options.idempotencyKey !== undefined && (typeof options.idempotencyKey !== "string" || options.idempotencyKey.length === 0)) {
    throw new RetryConfigError("idempotencyKey must be a non-empty string");
  }
  if (options.signal !== undefined && (typeof options.signal !== "object" || options.signal === null || typeof options.signal.aborted !== "boolean")) {
    throw new RetryConfigError("signal must be an AbortSignal");
  }
  return { maxAttempts, baseDelayMs, maxDelayMs, jitter: options.jitter ?? true };
}

function makeAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  const suffix = reason === undefined ? "" : `: ${reason instanceof Error ? reason.message : String(reason)}`;
  const error = new Error(`retry aborted${suffix}`);
  error.name = "AbortError";
  return error;
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get: (key: string) => unknown }).get(name);
    return value === undefined || value === null ? undefined : String(value);
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (key.toLowerCase() === name && value !== undefined && value !== null) return String(value);
    }
  }
  return undefined;
}

/** Parses a `Retry-After` header or value into milliseconds. Returns undefined when invalid. */
export function parseRetryAfter(value: string | number | undefined, now = Date.now()): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.ceil(value * 1000) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  } else if (/^\d/.test(trimmed)) {
    // Reject numeric-looking garbage like "12abc" instead of letting Date.parse guess.
    return undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

function retryAfterFromError(error: unknown, now: number): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    retryAfter?: unknown;
    headers?: unknown;
    response?: { headers?: unknown };
  };
  const header = headerValue(record.headers, "retry-after") ?? headerValue(record.response?.headers, "retry-after");
  if (header !== undefined) return parseRetryAfter(header, now);
  if (typeof record.retryAfter === "number" || typeof record.retryAfter === "string") {
    return parseRetryAfter(record.retryAfter, now);
  }
  return undefined;
}

function statusFromError(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  for (const value of [record.status, record.response?.status, record.statusCode]) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return undefined;
}

/** True for transient HTTP statuses: 408, 429, 500, 502, 503 and 504. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/**
 * Default classification. Deterministic 4xx client errors (400, 401, 403, 422 and their peers)
 * are not retried. Aborts and retry-deadline errors are not retried.
 */
export function isRetryableError(error: unknown): boolean {
  const status = statusFromError(error);
  if (status !== undefined) {
    if (status >= 400 && status < 500) return status === 408 || status === 429;
    if (status >= 500 && status <= 599) return status === 500 || status === 502 || status === 503 || status === 504;
    return false;
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "RetryDeadlineError")) {
    return false;
  }
  return true;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 0.999999999;
  return value;
}

/** Computes the bounded exponential backoff with optional equal jitter for a failed attempt. */
export function computeBackoffDelay(
  attempt: number,
  options: { baseDelayMs: number; maxDelayMs: number; jitter: boolean; random?: () => number },
): number {
  const exponential = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  if (!options.jitter) return Math.floor(exponential);
  const random = clamp01((options.random ?? Math.random)());
  // Equal jitter: keep half the exponential delay, randomize the other half.
  return Math.floor(exponential / 2 + random * (exponential / 2));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(makeAbortError(signal!));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `operation` with bounded retry. Retries transient failures with exponential backoff and
 * jitter, honors `Retry-After` headers, and never retries deterministic 4xx client errors.
 */
export async function withRetry<T>(operation: RetryOperation<T>, options: RetryOptions = {}): Promise<T> {
  if (typeof operation !== "function") {
    throw new RetryConfigError("operation must be a function");
  }
  const { maxAttempts, baseDelayMs, maxDelayMs, jitter } = validateOptions(options);
  const signal = options.signal;
  const deadlineAt = options.deadlineMs === undefined ? undefined : Date.now() + options.deadlineMs;
  const idempotencyKey = options.idempotencyKey;
  const context = (attempt: number): RetryContext => ({
    attempt,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw makeAbortError(signal);
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw new RetryDeadlineError(`retry deadline of ${options.deadlineMs}ms passed before attempt ${attempt}`);
    }

    let lastError: unknown;
    try {
      return await operation(context(attempt));
    } catch (error) {
      lastError = error;
    }

    if (signal?.aborted) throw makeAbortError(signal);
    const retryable = options.retryOn ? options.retryOn(lastError) : isRetryableError(lastError);
    if (!retryable) throw lastError;
    if (attempt >= maxAttempts) throw lastError;

    const serverDelay = retryAfterFromError(lastError, Date.now());
    const delayMs = serverDelay ?? computeBackoffDelay(attempt, { baseDelayMs, maxDelayMs, jitter, random: options.random });

    if (deadlineAt !== undefined) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0 || delayMs >= remaining) {
        throw new RetryDeadlineError(
          `retry deadline of ${options.deadlineMs}ms would pass during the ${delayMs}ms wait`,
          { cause: lastError },
        );
      }
    }

    options.onRetry?.({
      attempt,
      delayMs,
      error: lastError,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    await sleep(delayMs, signal);
  }

  // The loop either returns or throws; this is unreachable, but it keeps TypeScript satisfied.
  throw new RetryConfigError("retry ended without a result");
}
