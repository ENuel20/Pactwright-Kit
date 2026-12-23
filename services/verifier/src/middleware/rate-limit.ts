/**
 * Per-IP and per-`pact_id` sliding-window rate limiter middleware for `POST /v1/verdicts`.
 *
 * - Zero external dependencies.
 * - Bounded in-memory maps with oldest-entry eviction to prevent OOM under random IP floods.
 * - Returns `429 Too Many Requests` with standard `Retry-After` header (in seconds).
 * - Never rate-limits `GET /health`.
 */
import type { Context, MiddlewareHandler } from "hono";

export interface RateLimitRule {
  /** Maximum requests allowed within `windowMs`. Must be a positive integer. */
  maxRequests: number;
  /** Sliding window duration in milliseconds. Must be a positive finite number. */
  windowMs: number;
}

export interface RateLimiterOptions {
  /** Per-IP rate limit rule. Default: 60 requests / 60_000 ms. */
  ipLimit?: RateLimitRule;
  /** Per-`pact_id` rate limit rule. Default: 10 requests / 60_000 ms. */
  pactLimit?: RateLimitRule;
  /** Maximum distinct buckets retained per map (evicts oldest on overflow). Default: 10_000. */
  maxBuckets?: number;
  /** Injectable clock for deterministic testing. Default: `Date.now`. */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Which limit triggered rejection, if `allowed === false`. */
  scope?: "ip" | "pact";
  /** Whole seconds to wait before retrying, present when `allowed === false`. */
  retryAfterSeconds?: number;
  /** Remaining requests in the limiting bucket. */
  remaining: number;
}

export interface RateLimitMiddlewareOptions extends RateLimiterOptions {
  /** Trust `X-Forwarded-For` / `X-Real-IP` headers for client IP resolution. Default: `false`. */
  trustProxy?: boolean;
  /** Custom client IP extractor. Overrides header extraction when provided. */
  getClientIp?: (c: Context) => string;
  /** Shared limiter instance (if omitted, a new `VerdictRateLimiter` is created). */
  limiter?: VerdictRateLimiter;
}

function assertValidRule(name: string, rule: RateLimitRule): void {
  if (typeof rule !== "object" || rule === null) {
    throw new RangeError(`${name} must be an object`);
  }
  if (!Number.isInteger(rule.maxRequests) || rule.maxRequests <= 0) {
    throw new RangeError(`${name}.maxRequests must be a positive integer`);
  }
  if (!Number.isFinite(rule.windowMs) || rule.windowMs <= 0) {
    throw new RangeError(`${name}.windowMs must be a positive finite number`);
  }
}

class BoundedSlidingWindow {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;

  constructor(rule: RateLimitRule, maxBuckets: number, now: () => number) {
    this.maxRequests = rule.maxRequests;
    this.windowMs = rule.windowMs;
    this.maxBuckets = maxBuckets;
    this.now = now;
  }

  get size(): number {
    return this.buckets.size;
  }

  reset(): void {
    this.buckets.clear();
  }

  /**
   * Peek whether a request for `key` would be allowed, without mutating state.
   */
  peek(key: string): { allowed: boolean; retryAfterSeconds?: number; remaining: number } {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing) {
      return { allowed: true, remaining: this.maxRequests };
    }
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(key);
      return { allowed: true, remaining: this.maxRequests };
    }
    if (active.length >= this.maxRequests) {
      const oldest = active[0]!;
      const retryAfterMs = Math.max(1, oldest + this.windowMs - current);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        remaining: 0,
      };
    }
    return { allowed: true, remaining: this.maxRequests - active.length };
  }

  /**
   * Record one request for `key`, evicting the oldest bucket if map size cap is reached.
   */
  consume(key: string): { allowed: boolean; retryAfterSeconds?: number; remaining: number } {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (active.length >= this.maxRequests) {
      // Refresh recency while keeping pruned timestamps
      this.buckets.delete(key);
      this.buckets.set(key, active);
      const oldest = active[0]!;
      const retryAfterMs = Math.max(1, oldest + this.windowMs - current);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        remaining: 0,
      };
    }

    active.push(current);

    if (this.buckets.has(key)) {
      this.buckets.delete(key);
    } else if (this.buckets.size >= this.maxBuckets) {
      // Evict the oldest bucket (Map preserves insertion order)
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }
    this.buckets.set(key, active);

    return { allowed: true, remaining: Math.max(0, this.maxRequests - active.length) };
  }
}

export class VerdictRateLimiter {
  private readonly ipWindow: BoundedSlidingWindow;
  private readonly pactWindow: BoundedSlidingWindow;
  readonly maxBuckets: number;

  constructor(options: RateLimiterOptions = {}) {
    const ipLimit = options.ipLimit ?? { maxRequests: 60, windowMs: 60_000 };
    const pactLimit = options.pactLimit ?? { maxRequests: 10, windowMs: 60_000 };
    const maxBuckets = options.maxBuckets ?? 10_000;

    assertValidRule("ipLimit", ipLimit);
    assertValidRule("pactLimit", pactLimit);
    if (!Number.isInteger(maxBuckets) || maxBuckets <= 0) {
      throw new RangeError("maxBuckets must be a positive integer");
    }

    const clock = options.now ?? (() => Date.now());
    this.maxBuckets = maxBuckets;
    this.ipWindow = new BoundedSlidingWindow(ipLimit, maxBuckets, clock);
    this.pactWindow = new BoundedSlidingWindow(pactLimit, maxBuckets, clock);
  }

  get ipBucketCount(): number {
    return this.ipWindow.size;
  }

  get pactBucketCount(): number {
    return this.pactWindow.size;
  }

  reset(): void {
    this.ipWindow.reset();
    this.pactWindow.reset();
  }

  /**
   * Evaluates per-IP and optional per-`pact_id` limits.
   * Fails closed on empty IP.
   */
  check(input: { ip: string; pactId?: string }): RateLimitDecision {
    const normalizedIp = typeof input.ip === "string" ? input.ip.trim() : "";
    if (!normalizedIp) {
      return { allowed: false, scope: "ip", retryAfterSeconds: 1, remaining: 0 };
    }

    const ipStatus = this.ipWindow.peek(normalizedIp);
    if (!ipStatus.allowed) {
      return {
        allowed: false,
        scope: "ip",
        retryAfterSeconds: ipStatus.retryAfterSeconds ?? 1,
        remaining: 0,
      };
    }

    const normalizedPactId =
      typeof input.pactId === "string" && input.pactId.trim().length > 0
        ? input.pactId.trim().toLowerCase()
        : undefined;

    if (normalizedPactId) {
      const pactStatus = this.pactWindow.peek(normalizedPactId);
      if (!pactStatus.allowed) {
        return {
          allowed: false,
          scope: "pact",
          retryAfterSeconds: pactStatus.retryAfterSeconds ?? 1,
          remaining: 0,
        };
      }
    }

    const ipResult = this.ipWindow.consume(normalizedIp);
    if (!ipResult.allowed) {
      return {
        allowed: false,
        scope: "ip",
        retryAfterSeconds: ipResult.retryAfterSeconds ?? 1,
        remaining: 0,
      };
    }

    let remaining = ipResult.remaining;
    if (normalizedPactId) {
      const pactResult = this.pactWindow.consume(normalizedPactId);
      if (!pactResult.allowed) {
        return {
          allowed: false,
          scope: "pact",
          retryAfterSeconds: pactResult.retryAfterSeconds ?? 1,
          remaining: 0,
        };
      }
      remaining = Math.min(remaining, pactResult.remaining);
    }

    return { allowed: true, remaining };
  }
}

function extractClientIp(c: Context, options: RateLimitMiddlewareOptions): string {
  if (options.getClientIp) {
    return options.getClientIp(c);
  }
  if (options.trustProxy) {
    const forwarded = c.req.header("x-forwarded-for");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first;
    }
    const realIp = c.req.header("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  const direct = c.req.header("x-client-ip")?.trim();
  return direct || "unknown";
}

async function extractPactId(c: Context): Promise<string | undefined> {
  try {
    const body = (await c.req.raw.clone().json()) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return undefined;
    if (typeof body.pact_id === "string" && body.pact_id.trim()) {
      return body.pact_id.trim();
    }
    if (typeof body.pactId === "string" && body.pactId.trim()) {
      return body.pactId.trim();
    }
    const terms = body.terms as Record<string, unknown> | undefined;
    if (terms && typeof terms === "object") {
      if (typeof terms.pactId === "string" && terms.pactId.trim()) {
        return terms.pactId.trim();
      }
      if (typeof terms.pact_id === "string" && terms.pact_id.trim()) {
        return terms.pact_id.trim();
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hono middleware that enforces per-IP and per-`pact_id` rate limits on `POST /v1/verdicts`.
 * Never rate-limits `GET /health`.
 */
export function createRateLimitMiddleware(
  options: RateLimitMiddlewareOptions = {},
): MiddlewareHandler {
  const limiter = options.limiter ?? new VerdictRateLimiter(options);

  return async (c, next) => {
    // Health probes must never be rate-limited.
    if (c.req.method === "GET" && c.req.path === "/health") {
      await next();
      return;
    }

    // Only rate-limit POST /v1/verdicts.
    if (c.req.method !== "POST" || c.req.path !== "/v1/verdicts") {
      await next();
      return;
    }

    const ip = extractClientIp(c, options);
    const pactId = await extractPactId(c);
    const decision = limiter.check({ ip, ...(pactId ? { pactId } : {}) });

    if (!decision.allowed) {
      const retryAfter = decision.retryAfterSeconds ?? 1;
      c.header("Retry-After", String(retryAfter));
      return c.json(
        {
          error: "rate_limited",
          scope: decision.scope ?? "ip",
          retryAfterSeconds: retryAfter,
        },
        429,
      );
    }

    await next();
  };
}
