/**
 * Deadline-aware LLM budget guard (ROADMAP V-74, issue #307).
 *
 * Stellar closes a ledger roughly every five seconds, so a pact with
 * `verdictDeadline` has `(verdictDeadline - currentLedger) * SECONDS_PER_LEDGER` seconds of
 * headroom before `record_verdict` is guaranteed to be rejected on-chain. The verifier checks
 * this before doing any work and caps the LLM call's AbortSignal timeout to the remaining
 * headroom instead of spending model quota on a verdict that can no longer be recorded.
 */

/** Seconds per Stellar ledger used to turn ledger headroom into wall-clock time. */
export const SECONDS_PER_LEDGER = 5;

const MAX_LEDGER_SEQUENCE = 0xffff_ffff;
// Node's setTimeout overflows above a signed 32-bit delay.
const MAX_TIMER_MS = 2_147_483_647;

function assertLedgerSequence(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_LEDGER_SEQUENCE
  ) {
    throw new RangeError(
      `${name} must be an integer between 0 and ${MAX_LEDGER_SEQUENCE}`,
    );
  }
  return value;
}

function assertTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError("timeoutMs must be a positive finite number");
  }
  return value;
}

/** Remaining seconds until the verdict deadline; negative once the deadline has passed. */
export function remainingSeconds(verdictDeadline: number, currentLedger: number): number {
  const deadline = assertLedgerSequence(verdictDeadline, "verdictDeadline");
  const current = assertLedgerSequence(currentLedger, "currentLedger");
  return (deadline - current) * SECONDS_PER_LEDGER;
}

/** Alias with an explicit name for callers that prefer the calculation wording. */
export function computeRemainingSeconds(verdictDeadline: number, currentLedger: number): number {
  return remainingSeconds(verdictDeadline, currentLedger);
}

/** Raised when a pact is at or past its verdict deadline; no verdict can be recorded. */
export class DeadlineExpiredError extends Error {
  readonly verdictDeadline: number;
  readonly currentLedger: number;
  readonly remainingSeconds: number;

  constructor(verdictDeadline: number, currentLedger: number) {
    const rest = remainingSeconds(verdictDeadline, currentLedger);
    super(
      `verdict deadline ${verdictDeadline} has passed at ledger ${currentLedger} (${rest}s headroom)`,
    );
    this.name = "DeadlineExpiredError";
    this.verdictDeadline = verdictDeadline;
    this.currentLedger = currentLedger;
    this.remainingSeconds = rest;
  }
}

/** A deadline-bounded AbortSignal plus an idempotent disposer for its timer. */
export interface DeadlineSignal {
  signal: AbortSignal;
  timeoutMs: number;
  dispose(): void;
}

/** Immutable deadline arithmetic with validated inputs and an abort signal helper. */
export class DeadlineGuard {
  readonly verdictDeadline: number;
  readonly currentLedger: number;
  readonly remainingLedgers: number;
  readonly remainingSeconds: number;
  /** Remaining headroom in milliseconds, clamped to 0 when expired. */
  readonly remainingMs: number;
  readonly expired: boolean;

  constructor(verdictDeadline: number, currentLedger: number) {
    this.verdictDeadline = assertLedgerSequence(verdictDeadline, "verdictDeadline");
    this.currentLedger = assertLedgerSequence(currentLedger, "currentLedger");
    this.remainingLedgers = this.verdictDeadline - this.currentLedger;
    this.remainingSeconds = this.remainingLedgers * SECONDS_PER_LEDGER;
    this.expired = this.currentLedger >= this.verdictDeadline;
    this.remainingMs = this.expired ? 0 : this.remainingSeconds * 1000;
  }

  /** Throws `DeadlineExpiredError` when no verdict can be recorded for this pact anymore. */
  assertActive(): void {
    if (this.expired) throw new DeadlineExpiredError(this.verdictDeadline, this.currentLedger);
  }

  /** Caps a positive caller timeout to the remaining on-chain headroom. */
  capTimeoutMs(timeoutMs: number): number {
    const requested = assertTimeoutMs(timeoutMs);
    this.assertActive();
    return Math.min(requested, this.remainingMs);
  }

  /**
   * Creates an AbortSignal that aborts with `DeadlineExpiredError` when the remaining headroom
   * elapses. Call `dispose()` in a `finally` block so the timer does not outlive the model call.
   */
  createSignal(): DeadlineSignal {
    this.assertActive();
    const timeoutMs = this.remainingMs;
    const controller = new AbortController();
    const expired = new DeadlineExpiredError(this.verdictDeadline, this.currentLedger);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs <= MAX_TIMER_MS) {
      timer = setTimeout(() => controller.abort(expired), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }
    let disposed = false;
    return {
      signal: controller.signal,
      timeoutMs,
      dispose() {
        if (disposed) return;
        disposed = true;
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  }
}

/** Convenience constructor for a validated deadline guard. */
export function createDeadlineGuard(verdictDeadline: number, currentLedger: number): DeadlineGuard {
  return new DeadlineGuard(verdictDeadline, currentLedger);
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}

/**
 * Fails closed on a timer even when a model adapter ignores the signal it was given: whichever
 * finishes first, the model reading or the deadline, settles the returned promise.
 */
export async function awaitWithDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}
