import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RetryConfigError,
  RetryDeadlineError,
  computeBackoffDelay,
  isRetryableError,
  isRetryableStatus,
  parseRetryAfter,
  withRetry,
} from "../src/retry.ts";

function httpError(status: number, headers?: Record<string, string>): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status, ...(headers ? { headers } : {}) });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("withRetry", () => {
  it("returns the first successful result without retrying", async () => {
    const operation = vi.fn(async () => "ok");
    await expect(withRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("retries transient 429 and 503 with bounded exponential backoff", async () => {
    vi.useFakeTimers();
    const delays: number[] = [];
    let calls = 0;
    const operation = vi.fn(async () => {
      calls++;
      if (calls === 1) throw httpError(503);
      if (calls === 2) throw httpError(429);
      return "done";
    });

    const promise = withRetry(operation, {
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      jitter: false,
      onRetry: (info) => delays.push(info.delayMs),
    });

    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    await expect(promise).resolves.toBe("done");
    expect(operation).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 200]);
  });

  it("never retries deterministic 4xx client errors", async () => {
    for (const status of [400, 401, 403, 422, 402, 404]) {
      const error = httpError(status);
      const operation = vi.fn(async () => {
        throw error;
      });
      const onRetry = vi.fn();
      await expect(withRetry(operation, { maxAttempts: 5, baseDelayMs: 0, onRetry })).rejects.toBe(error);
      expect(operation).toHaveBeenCalledTimes(1);
      expect(onRetry).not.toHaveBeenCalled();
    }
  });

  it("honors Retry-After in seconds and waits the server's delay", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    let calls = 0;
    const delays: number[] = [];
    const operation = async () => {
      calls++;
      if (calls === 1) throw httpError(429, { "Retry-After": "2" });
      return "ok";
    };

    const promise = withRetry(operation, {
      maxAttempts: 2,
      baseDelayMs: 10,
      jitter: false,
      onRetry: (info) => delays.push(info.delayMs),
    });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toBe("ok");
    expect(calls).toBe(2);
    expect(delays).toEqual([2_000]);
    expect(Date.now() - started).toBe(2_000);
  });

  it("honors Retry-After from a Headers-like object and ignores invalid values", async () => {
    vi.useFakeTimers();
    const delays: number[] = [];
    let calls = 0;
    const operation = async () => {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error("busy"), {
          status: 503,
          headers: new Headers({ "Retry-After": "1" }),
        });
      }
      return "ok";
    };
    const promise = withRetry(operation, {
      maxAttempts: 2,
      baseDelayMs: 50,
      jitter: false,
      onRetry: (info) => delays.push(info.delayMs),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(promise).resolves.toBe("ok");
    expect(delays).toEqual([1_000]);
  });

  it("stops with a deadline error instead of waiting past the overall deadline", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const operation = vi.fn(async () => {
      throw httpError(503);
    });

    const promise = withRetry(operation, {
      maxAttempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      jitter: false,
      deadlineMs: 250,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(RetryDeadlineError);
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    expect(operation).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBe(100);
  });

  it("fails with a deadline error without waiting when the next delay would pass the deadline", async () => {
    vi.useFakeTimers();
    const operation = vi.fn(async () => {
      throw httpError(503);
    });
    const promise = withRetry(operation, {
      maxAttempts: 3,
      baseDelayMs: 100,
      jitter: false,
      deadlineMs: 50,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(RetryDeadlineError);
    await assertion;
    expect(operation).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels immediately when AbortSignal fires mid-backoff without waiting for the timer", async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const controller = new AbortController();
    const operation = vi.fn(async () => {
      throw httpError(503);
    });

    const promise = withRetry(operation, {
      maxAttempts: 3,
      baseDelayMs: 1_000,
      jitter: false,
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(new Error("caller cancelled"));
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
    expect(Date.now() - started).toBe(0);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("does not call the operation when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const operation = vi.fn(async () => "ok");
    await expect(withRetry(operation, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(operation).not.toHaveBeenCalled();
  });

  it("preserves the same idempotency key across every retry", async () => {
    vi.useFakeTimers();
    const keys: Array<string | undefined> = [];
    const retryKeys: Array<string | undefined> = [];
    let calls = 0;
    const operation = async (context: { attempt: number; idempotencyKey?: string }) => {
      keys.push(context.idempotencyKey);
      calls++;
      if (calls < 3) throw httpError(503);
      return "ok";
    };
    const promise = withRetry(operation, {
      maxAttempts: 3,
      baseDelayMs: 10,
      jitter: false,
      idempotencyKey: "checkout-42",
      onRetry: (info) => retryKeys.push(info.idempotencyKey),
    });
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(20);
    await expect(promise).resolves.toBe("ok");
    expect(keys).toEqual(["checkout-42", "checkout-42", "checkout-42"]);
    expect(retryKeys).toEqual(["checkout-42", "checkout-42"]);
  });

  it("stops after maxAttempts and throws the last error", async () => {
    vi.useFakeTimers();
    const lastError = httpError(503);
    const operation = vi.fn(async () => {
      throw lastError;
    });
    const promise = withRetry(operation, { maxAttempts: 2, baseDelayMs: 10, jitter: false });
    const assertion = expect(promise).rejects.toBe(lastError);
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("lets retryOn override the default classification", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const operation = async () => {
      calls++;
      if (calls === 1) throw httpError(422);
      return "ok";
    };
    const promise = withRetry(operation, { maxAttempts: 2, baseDelayMs: 10, jitter: false, retryOn: () => true });
    await vi.advanceTimersByTimeAsync(10);
    await expect(promise).resolves.toBe("ok");

    const rejected = vi.fn(async () => {
      throw httpError(503);
    });
    await expect(
      withRetry(rejected, { maxAttempts: 3, baseDelayMs: 0, retryOn: () => false }),
    ).rejects.toMatchObject({ status: 503 });
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it("fails closed on invalid configuration and inputs", async () => {
    const ok = async () => "ok";
    await expect(withRetry(null as never)).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { maxAttempts: 0 })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { maxAttempts: 1.5 })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { baseDelayMs: -1 })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { maxDelayMs: Number.NaN })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { deadlineMs: 0 })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { idempotencyKey: "" })).rejects.toBeInstanceOf(RetryConfigError);
    await expect(withRetry(ok, { signal: {} as AbortSignal })).rejects.toBeInstanceOf(RetryConfigError);
  });
});

describe("backoff and error helpers", () => {
  it("computes bounded exponential delays with and without jitter", () => {
    expect(computeBackoffDelay(1, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: false })).toBe(100);
    expect(computeBackoffDelay(2, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: false })).toBe(200);
    expect(computeBackoffDelay(10, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: false })).toBe(1_000);
    expect(computeBackoffDelay(1, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: true, random: () => 0 })).toBe(50);
    expect(computeBackoffDelay(1, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: true, random: () => 0.5 })).toBe(75);
    expect(computeBackoffDelay(1, { baseDelayMs: 100, maxDelayMs: 1_000, jitter: true, random: () => 0.999 })).toBe(99);
    expect(computeBackoffDelay(1, { baseDelayMs: 0, maxDelayMs: 1_000, jitter: true, random: () => 0.5 })).toBe(0);
  });

  it("classifies retryable statuses and errors", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) expect(isRetryableStatus(status)).toBe(true);
    for (const status of [400, 401, 403, 409, 422, 501]) expect(isRetryableStatus(status)).toBe(false);
    expect(isRetryableError(httpError(503))).toBe(true);
    expect(isRetryableError(httpError(429))).toBe(true);
    expect(isRetryableError(httpError(400))).toBe(false);
    expect(isRetryableError(httpError(401))).toBe(false);
    expect(isRetryableError(httpError(403))).toBe(false);
    expect(isRetryableError(httpError(422))).toBe(false);
    expect(isRetryableError(new Error("transient RPC failure"))).toBe(true);
  });

  it("parses Retry-After seconds and HTTP dates and rejects invalid values", () => {
    expect(parseRetryAfter("3")).toBe(3_000);
    expect(parseRetryAfter(2)).toBe(2_000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("-1")).toBeUndefined();
    expect(parseRetryAfter("12abc")).toBeUndefined();
    expect(parseRetryAfter(undefined)).toBeUndefined();
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    expect(parseRetryAfter(new Date(now + 5_000).toUTCString(), now)).toBe(5_000);
    expect(parseRetryAfter(new Date(now - 5_000).toUTCString(), now)).toBe(0);
  });
});
