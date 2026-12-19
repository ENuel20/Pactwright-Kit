/** Shared timeout and AbortSignal helpers for model adapters. */
import type { ModelReadOptions } from "./types.ts";

// Node's setTimeout (and therefore AbortSignal.timeout) overflows above a signed 32-bit delay.
const MAX_TIMER_MS = 2_147_483_647;

export function validateTimeoutMs(timeoutMs: unknown, name = "timeoutMs"): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return timeoutMs;
}

/** Uses the configured default unless a caller supplies a smaller headroom cap. */
export function resolveTimeoutMs(defaultTimeoutMs: number, requestedTimeoutMs?: number): number {
  const base = validateTimeoutMs(defaultTimeoutMs, "default timeoutMs");
  if (requestedTimeoutMs === undefined) return base;
  return Math.min(base, validateTimeoutMs(requestedTimeoutMs));
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

/** Per-call signal bounded by both the adapter timeout and any caller-supplied deadline signal. */
export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  throwIfAborted(signal);
  const timeout = AbortSignal.timeout(Math.min(validateTimeoutMs(timeoutMs), MAX_TIMER_MS));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function waitOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
    return;
  }
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    // The signal may have aborted between the check above and the listener registration.
    if (signal.aborted) onAbort();
  });
}

export type { ModelReadOptions };
