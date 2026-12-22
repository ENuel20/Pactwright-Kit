/**
 * Client-side spending guardrail (`BudgetGuard`) enforcing per-purchase,
 * rolling-window, seller allow/blocklist, and mode caps before signing any x402
 * payment (Issue #276).
 *
 * All monetary arithmetic uses exact `BigInt` stroops via `@pactwright-kit/core`'s
 * `toStroops` / `fromStroops` (ARCHITECTURE §7). Invalid inputs fail closed.
 */
import { fromStroops, ModeSchema, toStroops, type Mode } from "@pactwright-kit/core";

export const DEFAULT_WINDOW_MS = 3_600_000; // 1 hour

export interface BudgetGuardConfig {
  /** Maximum USDC decimal amount for a single purchase (e.g. `"5.00"`). */
  maxPerPurchase?: string;
  /** Maximum cumulative USDC decimal amount within the rolling window. */
  maxPerWindow?: string;
  /** Rolling window duration in milliseconds. Defaults to 3_600_000 (1 hour). */
  windowMs?: number;
  /** Allowlist of permitted seller addresses. If provided, unlisted sellers are blocked. */
  allowedSellers?: readonly string[];
  /** Denylist of blocked seller addresses. Takes precedence over `allowedSellers`. */
  blockedSellers?: readonly string[];
  /** Permitted pact modes (`"exact-refund"` | `"escrow"`). */
  allowedModes?: readonly Mode[];
  /** Optional clock returning epoch milliseconds (defaults to `Date.now`). */
  now?: () => number;
}

export interface SpendCheckInput {
  /** Decimal USDC amount (up to 7 decimal places). */
  amount: string;
  /** Seller Stellar address. */
  seller: string;
  /** Pact mode (`"exact-refund"` | `"escrow"`). */
  mode: Mode;
}

export type BudgetDenialCode =
  | "INVALID_AMOUNT"
  | "INVALID_SELLER"
  | "INVALID_MODE"
  | "MODE_NOT_ALLOWED"
  | "SELLER_BLOCKED"
  | "SELLER_NOT_ALLOWED"
  | "EXCEEDS_MAX_PER_PURCHASE"
  | "EXCEEDS_MAX_PER_WINDOW";

export type BudgetDecision =
  | {
      allowed: true;
      amountStroops: bigint;
      windowSpentStroops: bigint;
      windowRemainingStroops?: bigint;
    }
  | {
      allowed: false;
      code: BudgetDenialCode;
      reason: string;
    };

export class BudgetExceededError extends Error {
  readonly code: BudgetDenialCode;
  readonly decision: Extract<BudgetDecision, { allowed: false }>;

  constructor(decision: Extract<BudgetDecision, { allowed: false }>) {
    super(decision.reason);
    this.name = "BudgetExceededError";
    this.code = decision.code;
    this.decision = decision;
  }
}

interface SpendEntry {
  timestamp: number;
  amountStroops: bigint;
}

function parsePositiveStroops(amount: unknown): bigint {
  if (typeof amount !== "string") {
    throw new Error("invalid amount: expected a decimal string");
  }
  const stroops = toStroops(amount);
  if (stroops <= 0n) {
    throw new Error(`invalid amount ${JSON.stringify(amount)}: must be greater than 0`);
  }
  return stroops;
}

function validateSellerList(label: string, list: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new Error(`invalid ${label}: seller entries must be non-empty strings`);
    }
    result.add(item.trim());
  }
  return result;
}

export class BudgetGuard {
  private readonly maxPerPurchaseStroops?: bigint;
  private readonly maxPerWindowStroops?: bigint;
  private readonly windowMs: number;
  private readonly allowedSellers?: Set<string>;
  private readonly blockedSellers?: Set<string>;
  private readonly allowedModes?: Set<Mode>;
  private readonly now: () => number;
  private entries: SpendEntry[] = [];

  constructor(config: BudgetGuardConfig = {}) {
    if (config.maxPerPurchase !== undefined) {
      if (typeof config.maxPerPurchase !== "string") {
        throw new Error("invalid maxPerPurchase: expected a decimal string");
      }
      this.maxPerPurchaseStroops = toStroops(config.maxPerPurchase);
    }

    if (config.maxPerWindow !== undefined) {
      if (typeof config.maxPerWindow !== "string") {
        throw new Error("invalid maxPerWindow: expected a decimal string");
      }
      this.maxPerWindowStroops = toStroops(config.maxPerWindow);
    }

    const windowMs = config.windowMs ?? DEFAULT_WINDOW_MS;
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
      throw new Error(`invalid windowMs ${String(windowMs)}: must be a positive integer`);
    }
    this.windowMs = windowMs;

    if (config.allowedSellers !== undefined) {
      this.allowedSellers = validateSellerList("allowedSellers", config.allowedSellers);
    }

    if (config.blockedSellers !== undefined) {
      this.blockedSellers = validateSellerList("blockedSellers", config.blockedSellers);
    }

    if (config.allowedModes !== undefined) {
      const modes = new Set<Mode>();
      for (const mode of config.allowedModes) {
        const parsed = ModeSchema.safeParse(mode);
        if (!parsed.success) {
          throw new Error(`invalid allowedModes entry: ${String(mode)}`);
        }
        modes.add(parsed.data);
      }
      this.allowedModes = modes;
    }

    this.now = config.now ?? (() => Date.now());
  }

  private pruneExpired(currentTime: number): void {
    this.entries = this.entries.filter((entry) => currentTime - entry.timestamp < this.windowMs);
  }

  private sumWindowStroops(currentTime: number): bigint {
    this.pruneExpired(currentTime);
    let total = 0n;
    for (const entry of this.entries) {
      total += entry.amountStroops;
    }
    return total;
  }

  /**
   * Evaluates whether a proposed spend is permitted under this guard without recording it.
   * Fails closed on invalid amounts, sellers, or modes.
   */
  check(input: SpendCheckInput): BudgetDecision {
    let amountStroops: bigint;
    try {
      amountStroops = parsePositiveStroops(input?.amount);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { allowed: false, code: "INVALID_AMOUNT", reason: msg };
    }

    if (typeof input?.seller !== "string" || input.seller.trim() === "") {
      return {
        allowed: false,
        code: "INVALID_SELLER",
        reason: "invalid seller: expected a non-empty seller address",
      };
    }
    const seller = input.seller.trim();

    const parsedMode = ModeSchema.safeParse(input?.mode);
    if (!parsedMode.success) {
      return {
        allowed: false,
        code: "INVALID_MODE",
        reason: `unsupported mode ${JSON.stringify(input?.mode)}: expected "exact-refund" or "escrow"`,
      };
    }
    const mode = parsedMode.data;

    if (this.allowedModes !== undefined && !this.allowedModes.has(mode)) {
      return {
        allowed: false,
        code: "MODE_NOT_ALLOWED",
        reason: `mode "${mode}" is not in allowedModes`,
      };
    }

    if (this.blockedSellers !== undefined && this.blockedSellers.has(seller)) {
      return {
        allowed: false,
        code: "SELLER_BLOCKED",
        reason: `seller ${seller} is blocked`,
      };
    }

    if (this.allowedSellers !== undefined && !this.allowedSellers.has(seller)) {
      return {
        allowed: false,
        code: "SELLER_NOT_ALLOWED",
        reason: `seller ${seller} is not in allowedSellers`,
      };
    }

    if (this.maxPerPurchaseStroops !== undefined && amountStroops > this.maxPerPurchaseStroops) {
      return {
        allowed: false,
        code: "EXCEEDS_MAX_PER_PURCHASE",
        reason: `amount ${fromStroops(amountStroops)} USDC (${amountStroops} stroops) exceeds maxPerPurchase ${fromStroops(this.maxPerPurchaseStroops)} USDC (${this.maxPerPurchaseStroops} stroops)`,
      };
    }

    const currentTime = this.now();
    const windowSpentStroops = this.sumWindowStroops(currentTime);

    if (
      this.maxPerWindowStroops !== undefined &&
      windowSpentStroops + amountStroops > this.maxPerWindowStroops
    ) {
      return {
        allowed: false,
        code: "EXCEEDS_MAX_PER_WINDOW",
        reason: `cumulative spend ${fromStroops(windowSpentStroops + amountStroops)} USDC (${windowSpentStroops + amountStroops} stroops) exceeds maxPerWindow ${fromStroops(this.maxPerWindowStroops)} USDC (${this.maxPerWindowStroops} stroops)`,
      };
    }

    return {
      allowed: true,
      amountStroops,
      windowSpentStroops,
      ...(this.maxPerWindowStroops !== undefined
        ? { windowRemainingStroops: this.maxPerWindowStroops - windowSpentStroops - amountStroops }
        : {}),
    };
  }

  /**
   * Checks a spend and atomically records it in the rolling window if permitted.
   * Rejected spends are never recorded.
   */
  authorize(input: SpendCheckInput): BudgetDecision {
    const decision = this.check(input);
    if (decision.allowed) {
      this.entries.push({ timestamp: this.now(), amountStroops: decision.amountStroops });
    }
    return decision;
  }

  /**
   * Checks and records a spend, throwing `BudgetExceededError` if denied.
   */
  assertAllowed(input: SpendCheckInput): Extract<BudgetDecision, { allowed: true }> {
    const decision = this.authorize(input);
    if (!decision.allowed) {
      throw new BudgetExceededError(decision);
    }
    return decision;
  }

  /** Records an already-approved spend amount into the rolling window. */
  recordSpend(amount: string): bigint {
    const amountStroops = parsePositiveStroops(amount);
    const currentTime = this.now();
    this.pruneExpired(currentTime);
    this.entries.push({ timestamp: currentTime, amountStroops });
    return amountStroops;
  }

  /** Returns cumulative stroops spent inside the current rolling window. */
  getWindowSpentStroops(): bigint {
    return this.sumWindowStroops(this.now());
  }

  /** Returns cumulative decimal USDC spent inside the current rolling window. */
  getWindowSpent(): string {
    return fromStroops(this.getWindowSpentStroops());
  }

  /** Returns remaining decimal USDC available in the current rolling window, if configured. */
  getWindowRemaining(): string | undefined {
    if (this.maxPerWindowStroops === undefined) return undefined;
    const remaining = this.maxPerWindowStroops - this.getWindowSpentStroops();
    return fromStroops(remaining > 0n ? remaining : 0n);
  }

  /** Clears recorded spend history. */
  reset(): void {
    this.entries = [];
  }
}
