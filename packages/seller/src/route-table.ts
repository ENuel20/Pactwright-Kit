/**
 * Multi-route pricing and per-route condition registry helper.
 * Validates all route patterns, decimal USDC amounts (via `@pactwright-kit/core`),
 * mode-specific required fields (M0 exact-refund vs M2 escrow), and route overlaps
 * up front at server startup.
 */
import {
  fromStroops,
  ModeSchema,
  SilenceSchema,
  StellarAddress,
  toStroops,
  type Mode,
  type Silence,
} from "@pactwright-kit/core";
import type { PactRouteOptions } from "./pact.ts";

export const ROUTE_HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "*",
] as const;

export type RouteHttpMethod = (typeof ROUTE_HTTP_METHODS)[number];

const METHOD_SET = new Set<string>(ROUTE_HTTP_METHODS);
const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface RoutePricingEntry<Req = unknown> {
  /** Path pattern starting with `/`, supporting static segments and `:param` segments. */
  pattern: string;
  /** HTTP method, or `"*"` for all methods. Defaults to `"*"`. */
  method?: RouteHttpMethod;
  /** Payment mode: M0 (`"exact-refund"`) or M2 (`"escrow"`). */
  mode: Mode;
  /** Decimal USDC amount (cap for escrow), validated via `core/amounts.ts`. Must be > 0. */
  amount: string;
  /** Asset code. Defaults to `"USDC"`. */
  asset?: "USDC";
  /** Per-route condition object or builder function. */
  condition: ((req: Req) => Record<string, unknown>) | Record<string, unknown>;
  /** Optional verification threshold; below this amount, receipt only. Must satisfy 0 <= minAmount <= amount. */
  verify?: { minAmount: string };
  /** Required for M0 (`"exact-refund"`): seller's RefundVault address. */
  refundVault?: string;
  /** Required for M2 (`"escrow"`): Pact contract address. */
  pactContract?: string;
  /** Non-negative ledger count for the refund window. Defaults to `0`. */
  refundWindowLedgers?: number;
  /** Escrow only: two deadlines (verdict and settle), both positive integers. */
  deadlines?: { verdictLedgers: number; settleLedgers: number };
  /** Escrow only: silence policy (`"refund"` or `"pay"`). */
  silence?: Silence;
  /** Escrow only: metering unit and decimal unit price. */
  meter?: { unit: string; unitPrice: string };
}

interface ParsedSegment {
  kind: "static" | "param";
  value: string;
}

export interface ResolvedRoutePricing<Req = unknown> {
  readonly pattern: string;
  readonly method: RouteHttpMethod;
  readonly mode: Mode;
  readonly amount: string;
  readonly amountStroops: bigint;
  readonly asset: "USDC";
  readonly condition: (req: Req) => Record<string, unknown>;
  readonly verify?: { minAmount: string };
  readonly minAmountStroops?: bigint;
  readonly refundVault?: string;
  readonly pactContract?: string;
  readonly refundWindowLedgers: number;
  readonly deadlines?: { verdictLedgers: number; settleLedgers: number };
  readonly silence?: Silence;
  readonly meter?: { unit: string; unitPrice: string; unitPriceStroops: bigint };
  toPactRouteOptions(): PactRouteOptions<Req>;
}

export interface RoutePricingMatch<Req = unknown> {
  readonly route: ResolvedRoutePricing<Req>;
  readonly params: Record<string, string>;
}

export interface RoutePricingTable<Req = unknown> {
  readonly routes: readonly ResolvedRoutePricing<Req>[];
  match(path: string, method?: string): RoutePricingMatch<Req> | null;
}

export class RouteTableError extends Error {
  constructor(public readonly problems: readonly string[]) {
    super(`invalid route pricing table:\n- ${problems.join("\n- ")}`);
    this.name = "RouteTableError";
  }
}

function parsePattern(pattern: unknown, label: string, problems: string[]): ParsedSegment[] | null {
  if (typeof pattern !== "string" || pattern.length === 0) {
    problems.push(`${label}: pattern must be a non-empty string starting with "/"`);
    return null;
  }
  if (!pattern.startsWith("/")) {
    problems.push(`${label}: pattern "${pattern}" must start with "/"`);
    return null;
  }
  if (/[\s?#]/.test(pattern)) {
    problems.push(`${label}: pattern "${pattern}" must not contain whitespace, query strings, or fragments`);
    return null;
  }
  if (pattern === "/") {
    return [];
  }
  if (pattern.endsWith("/")) {
    problems.push(`${label}: pattern "${pattern}" must not have a trailing slash`);
    return null;
  }
  const rawSegments = pattern.slice(1).split("/");
  const segments: ParsedSegment[] = [];
  const seenParams = new Set<string>();

  for (const seg of rawSegments) {
    if (seg.length === 0) {
      problems.push(`${label}: pattern "${pattern}" contains an empty path segment`);
      return null;
    }
    if (seg.includes("*")) {
      problems.push(`${label}: pattern "${pattern}" contains unsupported wildcard segment "${seg}"`);
      return null;
    }
    if (seg.startsWith(":")) {
      const name = seg.slice(1);
      if (!PARAM_NAME_RE.test(name)) {
        problems.push(`${label}: pattern "${pattern}" has invalid parameter segment "${seg}"`);
        return null;
      }
      if (seenParams.has(name)) {
        problems.push(`${label}: pattern "${pattern}" has duplicate parameter ":${name}"`);
        return null;
      }
      seenParams.add(name);
      segments.push({ kind: "param", value: name });
    } else {
      segments.push({ kind: "static", value: seg });
    }
  }
  return segments;
}

function methodsOverlap(a: RouteHttpMethod, b: RouteHttpMethod): boolean {
  return a === "*" || b === "*" || a === b;
}

function classifyPatternConflict(
  a: readonly ParsedSegment[],
  b: readonly ParsedSegment[],
): "none" | "duplicate" | "overlap" {
  if (a.length !== b.length) return "none";

  let exactSameStructure = true;
  for (let i = 0; i < a.length; i++) {
    const segA = a[i]!;
    const segB = b[i]!;
    if (segA.kind === "static" && segB.kind === "static") {
      if (segA.value !== segB.value) return "none";
    } else if (segA.kind !== segB.kind) {
      exactSameStructure = false;
    }
  }
  return exactSameStructure ? "duplicate" : "overlap";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates all route pricing entries at startup and builds a typed route matcher.
 * Fails fast with `RouteTableError` if any route has invalid patterns, amounts,
 * mode-specific fields, or duplicate/overlapping routes.
 */
export function createRoutePricingTable<Req = unknown>(
  entries: readonly RoutePricingEntry<Req>[],
): RoutePricingTable<Req> {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new RouteTableError(["routes must be a non-empty array"]);
  }

  const problems: string[] = [];
  const parsedRoutes: Array<{
    segments: ParsedSegment[];
    resolved: ResolvedRoutePricing<Req>;
  }> = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const label = `route[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${label}: entry must be an object`);
      continue;
    }

    const patternLabel = typeof entry.pattern === "string" ? `${label} (${entry.pattern})` : label;
    const segments = parsePattern(entry.pattern, patternLabel, problems);

    // HTTP method
    const rawMethod = entry.method === undefined ? "*" : entry.method;
    let method: RouteHttpMethod = "*";
    if (typeof rawMethod !== "string" || !METHOD_SET.has(rawMethod.toUpperCase())) {
      problems.push(`${patternLabel}: invalid HTTP method ${JSON.stringify(rawMethod)}`);
    } else {
      method = rawMethod.toUpperCase() as RouteHttpMethod;
    }

    // Mode (strictly M0 exact-refund or M2 escrow; never M1 upto)
    const parsedMode = ModeSchema.safeParse(entry.mode);
    if (!parsedMode.success) {
      problems.push(`${patternLabel}: invalid mode ${JSON.stringify(entry.mode)}; expected "exact-refund" or "escrow"`);
    }
    const mode: Mode | undefined = parsedMode.success ? parsedMode.data : undefined;

    // Asset
    const asset = entry.asset ?? "USDC";
    if (asset !== "USDC") {
      problems.push(`${patternLabel}: unsupported asset ${JSON.stringify(asset)}; expected "USDC"`);
    }

    // Amount via core/amounts.ts
    let amountStroops: bigint | undefined;
    let normalizedAmount: string | undefined;
    if (typeof entry.amount !== "string") {
      problems.push(`${patternLabel}: amount must be a decimal string`);
    } else {
      try {
        const parsed = toStroops(entry.amount);
        if (parsed <= 0n) {
          problems.push(`${patternLabel}: amount must be greater than 0 (received "${entry.amount}")`);
        } else {
          amountStroops = parsed;
          normalizedAmount = fromStroops(parsed);
        }
      } catch (err) {
        problems.push(`${patternLabel}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Condition
    let conditionFn: ((req: Req) => Record<string, unknown>) | undefined;
    if (typeof entry.condition === "function") {
      conditionFn = entry.condition as (req: Req) => Record<string, unknown>;
    } else if (isPlainObject(entry.condition)) {
      const staticCondition = { ...entry.condition };
      conditionFn = () => ({ ...staticCondition });
    } else {
      problems.push(`${patternLabel}: condition must be a function or plain object`);
    }

    // verify.minAmount
    let minAmountStroops: bigint | undefined;
    let normalizedVerify: { minAmount: string } | undefined;
    if (entry.verify !== undefined) {
      if (
        typeof entry.verify !== "object" ||
        entry.verify === null ||
        Array.isArray(entry.verify) ||
        typeof entry.verify.minAmount !== "string"
      ) {
        problems.push(`${patternLabel}: verify.minAmount must be a decimal string`);
      } else {
        try {
          const parsedMin = toStroops(entry.verify.minAmount);
          if (amountStroops !== undefined && parsedMin > amountStroops) {
            problems.push(
              `${patternLabel}: verify.minAmount (${entry.verify.minAmount}) cannot exceed amount (${entry.amount})`,
            );
          } else {
            minAmountStroops = parsedMin;
            normalizedVerify = { minAmount: fromStroops(parsedMin) };
          }
        } catch (err) {
          problems.push(`${patternLabel}: invalid verify.minAmount: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // refundWindowLedgers
    const refundWindowLedgers = entry.refundWindowLedgers ?? 0;
    if (
      typeof refundWindowLedgers !== "number" ||
      !Number.isInteger(refundWindowLedgers) ||
      refundWindowLedgers < 0
    ) {
      problems.push(`${patternLabel}: refundWindowLedgers must be a non-negative integer`);
    }

    // Mode-specific required fields
    let refundVault: string | undefined;
    let pactContract: string | undefined;
    if (mode === "exact-refund") {
      if (typeof entry.refundVault !== "string" || !StellarAddress.safeParse(entry.refundVault).success) {
        problems.push(`${patternLabel}: mode "exact-refund" requires a valid Stellar refundVault address`);
      } else {
        refundVault = entry.refundVault;
      }
      if (entry.pactContract !== undefined) {
        if (typeof entry.pactContract !== "string" || !StellarAddress.safeParse(entry.pactContract).success) {
          problems.push(`${patternLabel}: pactContract must be a valid Stellar address`);
        } else {
          pactContract = entry.pactContract;
        }
      }
      if (entry.meter !== undefined) {
        problems.push(`${patternLabel}: metering is only supported in "escrow" mode`);
      }
    } else if (mode === "escrow") {
      if (typeof entry.pactContract !== "string" || !StellarAddress.safeParse(entry.pactContract).success) {
        problems.push(`${patternLabel}: mode "escrow" requires a valid Stellar pactContract address`);
      } else {
        pactContract = entry.pactContract;
      }
      if (entry.refundVault !== undefined) {
        if (typeof entry.refundVault !== "string" || !StellarAddress.safeParse(entry.refundVault).success) {
          problems.push(`${patternLabel}: refundVault must be a valid Stellar address`);
        } else {
          refundVault = entry.refundVault;
        }
      }
    }

    // Two deadlines validation (never a single expiry)
    let deadlines: { verdictLedgers: number; settleLedgers: number } | undefined;
    if (entry.deadlines !== undefined) {
      if (
        typeof entry.deadlines !== "object" ||
        entry.deadlines === null ||
        Array.isArray(entry.deadlines) ||
        typeof entry.deadlines.verdictLedgers !== "number" ||
        !Number.isInteger(entry.deadlines.verdictLedgers) ||
        entry.deadlines.verdictLedgers <= 0 ||
        typeof entry.deadlines.settleLedgers !== "number" ||
        !Number.isInteger(entry.deadlines.settleLedgers) ||
        entry.deadlines.settleLedgers <= 0
      ) {
        problems.push(`${patternLabel}: deadlines must specify positive integer verdictLedgers and settleLedgers`);
      } else {
        deadlines = {
          verdictLedgers: entry.deadlines.verdictLedgers,
          settleLedgers: entry.deadlines.settleLedgers,
        };
      }
    }

    // Silence validation
    let silence: Silence | undefined;
    if (entry.silence !== undefined) {
      const parsedSilence = SilenceSchema.safeParse(entry.silence);
      if (!parsedSilence.success) {
        problems.push(`${patternLabel}: invalid silence policy ${JSON.stringify(entry.silence)}`);
      } else {
        silence = parsedSilence.data;
      }
    }

    // Meter validation (escrow only)
    let meter: { unit: string; unitPrice: string; unitPriceStroops: bigint } | undefined;
    if (entry.meter !== undefined && mode === "escrow") {
      if (
        typeof entry.meter !== "object" ||
        entry.meter === null ||
        Array.isArray(entry.meter) ||
        typeof entry.meter.unit !== "string" ||
        entry.meter.unit.trim().length === 0 ||
        typeof entry.meter.unitPrice !== "string"
      ) {
        problems.push(`${patternLabel}: meter must provide non-empty unit and decimal unitPrice`);
      } else {
        try {
          const unitPriceStroops = toStroops(entry.meter.unitPrice);
          if (unitPriceStroops <= 0n) {
            problems.push(`${patternLabel}: meter.unitPrice must be greater than 0`);
          } else {
            meter = {
              unit: entry.meter.unit.trim(),
              unitPrice: fromStroops(unitPriceStroops),
              unitPriceStroops,
            };
          }
        } catch (err) {
          problems.push(`${patternLabel}: invalid meter.unitPrice: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (segments && mode && amountStroops !== undefined && normalizedAmount && conditionFn) {
      const resolvedMode = mode;
      const resolvedAmount = normalizedAmount;
      const resolvedCondition = conditionFn;
      const resolvedVerify = normalizedVerify;
      const resolvedSilence = silence;
      const resolvedDeadlines = deadlines;
      const resolvedMeter = meter;

      const resolved: ResolvedRoutePricing<Req> = {
        pattern: entry.pattern,
        method,
        mode: resolvedMode,
        amount: resolvedAmount,
        amountStroops,
        asset: "USDC",
        condition: resolvedCondition,
        ...(resolvedVerify ? { verify: resolvedVerify, minAmountStroops } : {}),
        ...(refundVault ? { refundVault } : {}),
        ...(pactContract ? { pactContract } : {}),
        refundWindowLedgers,
        ...(resolvedDeadlines ? { deadlines: resolvedDeadlines } : {}),
        ...(resolvedSilence ? { silence: resolvedSilence } : {}),
        ...(resolvedMeter ? { meter: resolvedMeter } : {}),
        toPactRouteOptions(): PactRouteOptions<Req> {
          return {
            mode: resolvedMode,
            price: resolvedAmount,
            asset: "USDC",
            condition: resolvedCondition,
            ...(resolvedVerify ? { verify: { ...resolvedVerify } } : {}),
            ...(resolvedSilence ? { silence: resolvedSilence } : {}),
            ...(resolvedDeadlines ? { deadlines: { ...resolvedDeadlines } } : {}),
            refundWindowLedgers,
            ...(resolvedMeter ? { meter: { unit: resolvedMeter.unit, unitPrice: resolvedMeter.unitPrice } } : {}),
          };
        },
      };

      // Check duplicate and overlapping route conflicts against previously accepted routes
      for (const existing of parsedRoutes) {
        if (!methodsOverlap(existing.resolved.method, method)) continue;
        const conflict = classifyPatternConflict(existing.segments, segments);
        if (conflict === "duplicate") {
          problems.push(
            `${patternLabel}: duplicate route "${method} ${entry.pattern}" conflicts with "${existing.resolved.method} ${existing.resolved.pattern}"`,
          );
        } else if (conflict === "overlap") {
          problems.push(
            `${patternLabel}: overlapping route "${method} ${entry.pattern}" conflicts with "${existing.resolved.method} ${existing.resolved.pattern}"`,
          );
        }
      }

      parsedRoutes.push({ segments, resolved });
    }
  }

  if (problems.length > 0) {
    throw new RouteTableError(problems);
  }

  const routes = Object.freeze(parsedRoutes.map((r) => r.resolved));

  return {
    routes,
    match(path: string, method = "*"): RoutePricingMatch<Req> | null {
      if (typeof path !== "string" || !path.startsWith("/")) return null;
      const cleanPath = path.split("?")[0]!.split("#")[0]!;
      const normalizedMethod = typeof method === "string" ? method.toUpperCase() : "*";
      const pathSegments = cleanPath === "/" ? [] : cleanPath.slice(1).split("/");

      for (const candidate of parsedRoutes) {
        if (
          candidate.resolved.method !== "*" &&
          normalizedMethod !== "*" &&
          candidate.resolved.method !== normalizedMethod
        ) {
          continue;
        }
        if (candidate.segments.length !== pathSegments.length) continue;

        const params: Record<string, string> = {};
        let matched = true;
        for (let i = 0; i < candidate.segments.length; i++) {
          const seg = candidate.segments[i]!;
          const actual = pathSegments[i]!;
          if (seg.kind === "static") {
            if (seg.value !== actual) {
              matched = false;
              break;
            }
          } else {
            params[seg.value] = actual;
          }
        }
        if (matched) {
          return { route: candidate.resolved, params };
        }
      }
      return null;
    },
  };
}
