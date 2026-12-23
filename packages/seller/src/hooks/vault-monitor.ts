/**
 * M0 seller `RefundVault` low-float alerting hook.
 * Checks the seller's RefundVault USDC balance against `minFloatUsdc` (via `core/amounts.ts`)
 * and triggers a configurable alert callback before DENY refunds fail from insufficient float.
 */
import { fromStroops, StellarAddress, toStroops } from "@pactwright-kit/core";

export interface LowFloatAlert {
  readonly vaultId: string;
  readonly balanceStroops: bigint;
  readonly balanceUsdc: string;
  readonly minFloatStroops: bigint;
  readonly minFloatUsdc: string;
  readonly deficitStroops: bigint;
  readonly deficitUsdc: string;
  readonly checkedAt: number;
}

export interface VaultMonitorCheckResult {
  readonly healthy: boolean;
  readonly lowFloat: boolean;
  readonly vaultId: string;
  readonly balanceStroops: bigint;
  readonly balanceUsdc: string;
  readonly minFloatStroops: bigint;
  readonly minFloatUsdc: string;
  readonly deficitStroops: bigint;
  readonly deficitUsdc: string;
  readonly checkedAt: number;
}

export interface VaultMonitorOptions {
  /** Seller's RefundVault contract or account address. */
  vaultId: string;
  /** Minimum healthy USDC float as a decimal string (converted via `core/amounts.ts`). Must be > 0. */
  minFloatUsdc: string;
  /** Injected balance reader returning current USDC balance in stroops (`bigint`). */
  readBalance: (vaultId: string) => Promise<bigint>;
  /** Alert callback invoked whenever vault balance drops strictly below `minFloatUsdc`. */
  onLowFloat: (alert: LowFloatAlert) => void | Promise<void>;
  /** Optional callback invoked if balance reading fails (fail-closed errors are still thrown from `check()`). */
  onError?: (error: VaultMonitorError) => void | Promise<void>;
  /** Optional polling interval in milliseconds when using `start()`. Must be > 0 if set. */
  pollIntervalMs?: number;
  /** Optional clock provider for deterministic tests. Default `Date.now`. */
  now?: () => number;
}

export interface VaultMonitor {
  /** Performs a single balance check; throws `VaultMonitorError` (fail closed) if balance read fails. */
  check(): Promise<VaultMonitorCheckResult>;
  /** Starts periodic polling if `pollIntervalMs` is configured. */
  start(): void;
  /** Stops periodic polling. */
  stop(): void;
  /** Returns true while periodic polling is active. */
  isRunning(): boolean;
}

export class VaultMonitorError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VaultMonitorError";
  }
}

interface ValidatedOptions {
  vaultId: string;
  minFloatStroops: bigint;
  minFloatUsdc: string;
  readBalance: (vaultId: string) => Promise<bigint>;
  onLowFloat: (alert: LowFloatAlert) => void | Promise<void>;
  onError?: (error: VaultMonitorError) => void | Promise<void>;
  pollIntervalMs?: number;
  now: () => number;
}

function validateOptions(options: VaultMonitorOptions): ValidatedOptions {
  if (!options || typeof options !== "object") {
    throw new VaultMonitorError("vault monitor options must be an object");
  }
  if (typeof options.vaultId !== "string" || !StellarAddress.safeParse(options.vaultId).success) {
    throw new VaultMonitorError(`invalid vaultId ${JSON.stringify(options.vaultId)}: expected a valid Stellar address`);
  }
  if (typeof options.minFloatUsdc !== "string") {
    throw new VaultMonitorError("minFloatUsdc must be a decimal USDC string");
  }

  let minFloatStroops: bigint;
  try {
    minFloatStroops = toStroops(options.minFloatUsdc);
  } catch (err) {
    throw new VaultMonitorError(
      `invalid minFloatUsdc: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (minFloatStroops <= 0n) {
    throw new VaultMonitorError(`minFloatUsdc must be greater than 0 (received "${options.minFloatUsdc}")`);
  }

  if (typeof options.readBalance !== "function") {
    throw new VaultMonitorError("readBalance must be a function");
  }
  if (typeof options.onLowFloat !== "function") {
    throw new VaultMonitorError("onLowFloat must be a function");
  }
  if (options.onError !== undefined && typeof options.onError !== "function") {
    throw new VaultMonitorError("onError must be a function when provided");
  }
  if (
    options.pollIntervalMs !== undefined &&
    (typeof options.pollIntervalMs !== "number" ||
      !Number.isFinite(options.pollIntervalMs) ||
      options.pollIntervalMs <= 0)
  ) {
    throw new VaultMonitorError(
      `pollIntervalMs must be a positive finite number (received ${String(options.pollIntervalMs)})`,
    );
  }
  const now = options.now ?? Date.now;
  if (typeof now !== "function") {
    throw new VaultMonitorError("now must be a function");
  }

  return {
    vaultId: options.vaultId,
    minFloatStroops,
    minFloatUsdc: fromStroops(minFloatStroops),
    readBalance: options.readBalance,
    onLowFloat: options.onLowFloat,
    onError: options.onError,
    pollIntervalMs: options.pollIntervalMs,
    now,
  };
}

/**
 * Performs a single RefundVault balance check against `minFloatUsdc`.
 * - Balance equal to `minFloatUsdc` is healthy (no alert).
 * - Balance 1 stroop below `minFloatUsdc` triggers `onLowFloat`.
 * - Fails closed by throwing `VaultMonitorError` if reading balance throws or returns an invalid value.
 */
export async function checkVaultFloat(options: VaultMonitorOptions): Promise<VaultMonitorCheckResult> {
  const cfg = validateOptions(options);
  return runCheck(cfg);
}

async function runCheck(cfg: ValidatedOptions): Promise<VaultMonitorCheckResult> {
  const checkedAt = cfg.now();
  let balanceStroops: bigint;
  try {
    balanceStroops = await cfg.readBalance(cfg.vaultId);
  } catch (err) {
    const wrapped = new VaultMonitorError(
      `failed to read RefundVault ${cfg.vaultId} balance: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
    if (cfg.onError) {
      await cfg.onError(wrapped);
    }
    throw wrapped;
  }

  if (typeof balanceStroops !== "bigint" || balanceStroops < 0n) {
    const invalidErr = new VaultMonitorError(
      `invalid balance returned for RefundVault ${cfg.vaultId}: expected non-negative bigint stroops`,
    );
    if (cfg.onError) {
      await cfg.onError(invalidErr);
    }
    throw invalidErr;
  }

  let balanceUsdc: string;
  try {
    balanceUsdc = fromStroops(balanceStroops);
  } catch (err) {
    const rangeErr = new VaultMonitorError(
      `balance out of i128 range for RefundVault ${cfg.vaultId}`,
      { cause: err },
    );
    if (cfg.onError) {
      await cfg.onError(rangeErr);
    }
    throw rangeErr;
  }

  // Exact boundary: balance === minFloatStroops is healthy; 1 stroop below triggers alert.
  const lowFloat = balanceStroops < cfg.minFloatStroops;
  const deficitStroops = lowFloat ? cfg.minFloatStroops - balanceStroops : 0n;
  const deficitUsdc = fromStroops(deficitStroops);

  const result: VaultMonitorCheckResult = {
    healthy: !lowFloat,
    lowFloat,
    vaultId: cfg.vaultId,
    balanceStroops,
    balanceUsdc,
    minFloatStroops: cfg.minFloatStroops,
    minFloatUsdc: cfg.minFloatUsdc,
    deficitStroops,
    deficitUsdc,
    checkedAt,
  };

  if (lowFloat) {
    await cfg.onLowFloat({
      vaultId: cfg.vaultId,
      balanceStroops,
      balanceUsdc,
      minFloatStroops: cfg.minFloatStroops,
      minFloatUsdc: cfg.minFloatUsdc,
      deficitStroops,
      deficitUsdc,
      checkedAt,
    });
  }

  return result;
}

/**
 * Creates a reusable RefundVault low-float monitor with one-shot `check()`
 * and optional interval polling via `start()` / `stop()`.
 */
export function createVaultMonitor(options: VaultMonitorOptions): VaultMonitor {
  const cfg = validateOptions(options);
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    check(): Promise<VaultMonitorCheckResult> {
      return runCheck(cfg);
    },
    start(): void {
      if (timer !== null) return;
      if (cfg.pollIntervalMs === undefined) {
        throw new VaultMonitorError("cannot start polling without pollIntervalMs configured");
      }
      timer = setInterval(() => {
        void runCheck(cfg).catch(() => {
          // Errors are already surfaced to cfg.onError inside runCheck.
        });
      }, cfg.pollIntervalMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    },
    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    isRunning(): boolean {
      return timer !== null;
    },
  };
}
