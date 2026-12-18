/**
 * Idempotent paid-request replay cache for Express and Hono seller middlewares.
 * Caches `(status, headers, bodyBytes, deliveryReceipt)` keyed by `pact_id` with
 * bounded LRU capacity and TTL so dropped-connection retries replay the exact
 * delivered response and receipt without double-executing the route handler.
 *
 * Security invariants:
 * - Never caches 5xx (or non-2xx) error responses.
 * - Always refuses terminal pacts (`Settled` / `Released`).
 * - Concurrent duplicate requests either coalesce onto the single in-flight
 *   execution or return 409 Conflict, never running the handler twice.
 */

export type TerminalPactState = "Settled" | "Released";

export interface CachedPaidResponse {
  status: number;
  headers: Record<string, string>;
  bodyBytes: Uint8Array;
  deliveryReceipt: string;
}

export interface IdempotencyCacheOptions {
  /** Maximum number of cached pact responses before LRU eviction. Default 1000. */
  maxEntries?: number;
  /** Time-to-live for cached responses in milliseconds. Default 300_000 (5 minutes). */
  ttlMs?: number;
  /** How to handle a duplicate request arriving while the first is still running. Default `"coalesce"`. */
  inFlightPolicy?: "coalesce" | "conflict";
  /** Clock provider for deterministic tests. Default `Date.now`. */
  now?: () => number;
  /**
   * Optional external check for terminal pact states (`Settled` / `Released`).
   * Returning `true`, `"Settled"`, or `"Released"` refuses both execution and replay.
   */
  isTerminal?: (
    pactId: string,
  ) => boolean | TerminalPactState | null | undefined | Promise<boolean | TerminalPactState | null | undefined>;
}

export type IdempotencyExecutionResult =
  | { kind: "fresh"; response: CachedPaidResponse; cached: boolean }
  | { kind: "replay"; response: CachedPaidResponse }
  | { kind: "conflict"; status: 409; error: string }
  | { kind: "terminal"; status: 409; state?: TerminalPactState; error: string };

export class IdempotencyCacheError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyCacheError";
  }
}

interface StoredEntry {
  response: CachedPaidResponse;
  cachedAt: number;
  expiresAt: number;
}

interface InFlightOutcome {
  response: CachedPaidResponse;
  cacheable: boolean;
}

const PACT_ID_RE = /^[0-9a-fA-F]{64}$/;
const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_TTL_MS = 300_000;

function normalizePactId(pactId: unknown): string {
  if (typeof pactId !== "string" || !PACT_ID_RE.test(pactId)) {
    throw new IdempotencyCacheError(
      `invalid pact_id ${JSON.stringify(pactId)}: expected a 64-character hex string`,
    );
  }
  return pactId.toLowerCase();
}

function cloneResponse(res: CachedPaidResponse): CachedPaidResponse {
  return {
    status: res.status,
    headers: { ...res.headers },
    bodyBytes: new Uint8Array(res.bodyBytes),
    deliveryReceipt: res.deliveryReceipt,
  };
}

function validateResponseShape(res: unknown): CachedPaidResponse {
  if (!res || typeof res !== "object") {
    throw new IdempotencyCacheError("response must be an object");
  }
  const r = res as Partial<CachedPaidResponse>;
  if (typeof r.status !== "number" || !Number.isInteger(r.status) || r.status < 100 || r.status > 599) {
    throw new IdempotencyCacheError(`invalid HTTP status ${String(r.status)}`);
  }
  if (!r.headers || typeof r.headers !== "object" || Array.isArray(r.headers)) {
    throw new IdempotencyCacheError("response.headers must be a plain string map");
  }
  for (const [k, v] of Object.entries(r.headers)) {
    if (typeof k !== "string" || typeof v !== "string") {
      throw new IdempotencyCacheError("response.headers values must be strings");
    }
  }
  if (!(r.bodyBytes instanceof Uint8Array)) {
    throw new IdempotencyCacheError("response.bodyBytes must be a Uint8Array");
  }
  if (typeof r.deliveryReceipt !== "string") {
    throw new IdempotencyCacheError("response.deliveryReceipt must be a string");
  }
  return r as CachedPaidResponse;
}

function isCacheableResponse(res: CachedPaidResponse): boolean {
  // Never cache 5xx errors (or any non-2xx response); only delivered 2xx responses with a receipt are replayable.
  if (res.status >= 500) return false;
  if (res.status < 200 || res.status >= 300) return false;
  if (res.deliveryReceipt.trim().length === 0) return false;
  return true;
}

export class IdempotencyCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly inFlightPolicy: "coalesce" | "conflict";
  private readonly now: () => number;
  private readonly externalIsTerminal?: IdempotencyCacheOptions["isTerminal"];

  private readonly entries = new Map<string, StoredEntry>();
  private readonly inFlight = new Map<string, Promise<InFlightOutcome>>();
  private readonly terminalStates = new Map<string, TerminalPactState>();

  constructor(options?: IdempotencyCacheOptions) {
    const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS;
    const inFlightPolicy = options?.inFlightPolicy ?? "coalesce";
    const now = options?.now ?? Date.now;

    if (typeof maxEntries !== "number" || !Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new IdempotencyCacheError(`maxEntries must be a positive integer (received ${String(maxEntries)})`);
    }
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new IdempotencyCacheError(`ttlMs must be a positive finite number (received ${String(ttlMs)})`);
    }
    if (inFlightPolicy !== "coalesce" && inFlightPolicy !== "conflict") {
      throw new IdempotencyCacheError(`invalid inFlightPolicy ${JSON.stringify(inFlightPolicy)}`);
    }
    if (typeof now !== "function") {
      throw new IdempotencyCacheError("now must be a function");
    }

    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.inFlightPolicy = inFlightPolicy;
    this.now = now;
    this.externalIsTerminal = options?.isTerminal;
  }

  /** Marks a pact as terminal (`Settled` or `Released`) and evicts any cached entry for it. */
  markTerminal(pactId: string, state: TerminalPactState = "Settled"): void {
    const key = normalizePactId(pactId);
    if (state !== "Settled" && state !== "Released") {
      throw new IdempotencyCacheError(`invalid terminal pact state ${JSON.stringify(state)}`);
    }
    this.terminalStates.set(key, state);
    this.entries.delete(key);
  }

  private async resolveTerminalState(key: string): Promise<TerminalPactState | true | false> {
    const local = this.terminalStates.get(key);
    if (local) return local;
    if (this.externalIsTerminal) {
      const ext = await this.externalIsTerminal(key);
      if (ext === "Settled" || ext === "Released") {
        this.entries.delete(key);
        return ext;
      }
      if (ext === true) {
        this.entries.delete(key);
        return true;
      }
    }
    return false;
  }

  private evictExpired(currentTime: number): void {
    for (const [key, entry] of this.entries) {
      if (currentTime >= entry.expiresAt) {
        this.entries.delete(key);
      }
    }
  }

  /** Returns a defensive copy of a valid non-expired cached response, or `undefined`. */
  get(pactId: string): CachedPaidResponse | undefined {
    const key = normalizePactId(pactId);
    if (this.terminalStates.has(key)) {
      this.entries.delete(key);
      return undefined;
    }
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return cloneResponse(entry.response);
  }

  /**
   * Stores a paid response if it is cacheable (2xx with non-empty delivery receipt)
   * and the pact is not terminal. Never caches 5xx responses.
   * Returns `true` if cached, `false` if skipped.
   */
  set(pactId: string, response: CachedPaidResponse): boolean {
    const key = normalizePactId(pactId);
    const validated = validateResponseShape(response);
    if (this.terminalStates.has(key)) return false;
    if (!isCacheableResponse(validated)) return false;

    const currentTime = this.now();
    this.evictExpired(currentTime);

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      response: cloneResponse(validated),
      cachedAt: currentTime,
      expiresAt: currentTime + this.ttlMs,
    });
    return true;
  }

  /**
   * Executes `handler` at most once per `pactId` while valid in the cache:
   * - Refuses terminal pacts (`Settled` / `Released`) with 409.
   * - Replays cached delivered responses without invoking `handler`.
   * - Coalesces concurrent duplicate requests (or returns 409 Conflict if `inFlightPolicy: "conflict"`).
   * - Never caches 5xx responses or thrown errors.
   */
  async execute(
    pactId: string,
    handler: () => Promise<CachedPaidResponse>,
  ): Promise<IdempotencyExecutionResult> {
    const key = normalizePactId(pactId);
    if (typeof handler !== "function") {
      throw new IdempotencyCacheError("handler must be a function");
    }

    // 1. Refuse terminal pacts before replay or execution
    const terminal = await this.resolveTerminalState(key);
    if (terminal) {
      return {
        kind: "terminal",
        status: 409,
        ...(typeof terminal === "string" ? { state: terminal } : {}),
        error: `pact ${key} is terminal${typeof terminal === "string" ? ` (${terminal})` : ""} and cannot be replayed`,
      };
    }

    // 2. Cache hit -> replay exact response + delivery receipt
    const cached = this.get(key);
    if (cached) {
      return { kind: "replay", response: cached };
    }

    // 3. Concurrent in-flight duplicate request
    const active = this.inFlight.get(key);
    if (active) {
      if (this.inFlightPolicy === "conflict") {
        return {
          kind: "conflict",
          status: 409,
          error: `pact ${key} is already in flight`,
        };
      }
      const outcome = await active;
      const terminalAfter = await this.resolveTerminalState(key);
      if (terminalAfter) {
        return {
          kind: "terminal",
          status: 409,
          ...(typeof terminalAfter === "string" ? { state: terminalAfter } : {}),
          error: `pact ${key} is terminal${typeof terminalAfter === "string" ? ` (${terminalAfter})` : ""} and cannot be replayed`,
        };
      }
      return outcome.cacheable
        ? { kind: "replay", response: cloneResponse(outcome.response) }
        : { kind: "fresh", response: cloneResponse(outcome.response), cached: false };
    }

    // 4. Execute handler once
    const promise = (async (): Promise<InFlightOutcome> => {
      const raw = await handler();
      const validated = validateResponseShape(raw);
      const stored = this.set(key, validated);
      return { response: cloneResponse(validated), cacheable: stored };
    })();

    this.inFlight.set(key, promise);
    try {
      const outcome = await promise;
      return {
        kind: "fresh",
        response: cloneResponse(outcome.response),
        cached: outcome.cacheable,
      };
    } finally {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    }
  }

  delete(pactId: string): boolean {
    const key = normalizePactId(pactId);
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.terminalStates.clear();
  }

  get size(): number {
    this.evictExpired(this.now());
    return this.entries.size;
  }
}

export function createIdempotencyCache(options?: IdempotencyCacheOptions): IdempotencyCache {
  return new IdempotencyCache(options);
}
