/**
 * `pactwright sellers`: query Bazaar discovery and filter sellers by mode, max amount, or verifier.
 */
import { StrKey } from "@stellar/stellar-base";
import { DiscoveryBazaar, type Discovery, type Mode, type SellerListing } from "@pactwright-kit/adapters";
import { toStroops } from "@pactwright-kit/core";

export interface SellersCommandOptions {
  discovery?: Discovery;
  bazaarUrl?: string;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export type SellerModeFilter = "M0" | "M2" | "exact-refund" | "escrow" | "metered";

export const SELLERS_USAGE = `Usage: pactwright sellers [query] [options]

Queries Bazaar discovery for pact-protected sellers.

Options:
  --mode <M0|M2|exact-refund|escrow|metered>  Filter by payment mode
  --max-amount <usdc>                         Maximum price in decimal USDC (e.g. 0.50)
  --verifier <hex | G…>                       Filter by verifier public key
  --bazaar-url <url>                          Override BAZAAR_URL discovery endpoint
  --json                                      Print a single JSON object to stdout
  --help, -h                                  Show this text

Exit codes: 0 success (including empty results), 1 discovery error, 2 bad usage.`;

const HEX_64 = /^[0-9a-fA-F]{64}$/;

interface ParsedArgs {
  query: string;
  mode?: SellerModeFilter;
  maxAmount?: string;
  verifier?: string;
  bazaarUrl?: string;
  json: boolean;
}

type ParseResult =
  | { ok: true; help: false; value: ParsedArgs }
  | { ok: false; help: true; json: boolean }
  | { ok: false; help: false; json: boolean; reason: string };

const MODE_MAP: Record<string, SellerModeFilter> = {
  m0: "M0",
  "exact-refund": "exact-refund",
  m2: "M2",
  escrow: "escrow",
  metered: "metered",
};

function normalizeVerifierKey(input: string): string[] | null {
  const trimmed = input.trim();
  if (HEX_64.test(trimmed)) {
    const hex = trimmed.toLowerCase();
    try {
      const gAddr = StrKey.encodeEd25519PublicKey(Buffer.from(hex, "hex"));
      return [hex, gAddr.toLowerCase()];
    } catch {
      return [hex];
    }
  }
  if (StrKey.isValidEd25519PublicKey(trimmed)) {
    const rawHex = Buffer.from(StrKey.decodeEd25519PublicKey(trimmed)).toString("hex");
    return [trimmed.toLowerCase(), rawHex];
  }
  return null;
}

function parseArgs(args: string[]): ParseResult {
  const json = args.includes("--json");
  const positional: string[] = [];
  let mode: SellerModeFilter | undefined;
  let maxAmount: string | undefined;
  let verifier: string | undefined;
  let bazaarUrl: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") return { ok: false, help: true, json };
    if (arg === "--json") continue;
    if (arg === "--mode" || arg === "--max-amount" || arg === "--verifier" || arg === "--bazaar-url") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, help: false, json, reason: `${arg} requires a value` };
      }
      if (arg === "--mode") {
        const mapped = MODE_MAP[value.toLowerCase()];
        if (!mapped) {
          return {
            ok: false,
            help: false,
            json,
            reason: `invalid --mode ${JSON.stringify(value)}: expected M0, M2, exact-refund, escrow, or metered`,
          };
        }
        mode = mapped;
      } else if (arg === "--max-amount") {
        try {
          toStroops(value);
        } catch {
          return {
            ok: false,
            help: false,
            json,
            reason: `invalid --max-amount ${JSON.stringify(value)}: expected a non-negative decimal USDC amount`,
          };
        }
        maxAmount = value;
      } else if (arg === "--verifier") {
        if (!normalizeVerifierKey(value)) {
          return {
            ok: false,
            help: false,
            json,
            reason: `invalid --verifier ${JSON.stringify(value)}: expected a 64-hex key or Stellar G… public key`,
          };
        }
        verifier = value;
      } else {
        bazaarUrl = value;
      }
    } else if (arg.startsWith("--")) {
      return { ok: false, help: false, json, reason: `unknown option ${arg}` };
    } else {
      positional.push(arg);
    }
  }

  return {
    ok: true,
    help: false,
    value: {
      query: positional.join(" "),
      ...(mode ? { mode } : {}),
      ...(maxAmount ? { maxAmount } : {}),
      ...(verifier ? { verifier } : {}),
      ...(bazaarUrl ? { bazaarUrl } : {}),
      json,
    },
  };
}

function adapterModesFor(mode?: SellerModeFilter): Mode[] | undefined {
  if (!mode) return undefined;
  if (mode === "M0" || mode === "exact-refund") return ["exact-refund"];
  return ["escrow"];
}

function matchesModeFilter(listing: SellerListing, mode?: SellerModeFilter): boolean {
  if (!mode) return true;
  if (mode === "M0" || mode === "exact-refund") return listing.mode === "exact-refund";
  if (mode === "M2" || mode === "escrow") return listing.mode === "escrow";
  // "metered": escrow listing flagged as metered (runtime metadata or meter terms)
  const meta = listing as SellerListing & { metered?: boolean; meter?: unknown };
  return listing.mode === "escrow" && (meta.metered === true || meta.meter !== undefined);
}

export async function sellers(args: string[], options: SellersCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;

  const parsed = parseArgs(args);
  if (parsed.help) {
    log(SELLERS_USAGE);
    return;
  }

  if (!parsed.ok) {
    if (parsed.json) {
      log(JSON.stringify({ error: parsed.reason }));
    } else {
      errorLog(parsed.reason);
      errorLog(SELLERS_USAGE);
    }
    process.exitCode = 2;
    return;
  }

  const { query, mode, maxAmount, verifier, bazaarUrl, json } = parsed.value;
  const discovery =
    options.discovery ??
    new DiscoveryBazaar({
      ...(bazaarUrl ?? options.bazaarUrl ? { bazaarUrl: bazaarUrl ?? options.bazaarUrl } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  let results: SellerListing[];
  try {
    const modes = adapterModesFor(mode);
    results = await discovery.search({
      query,
      ...(maxAmount ? { maxPrice: maxAmount } : {}),
      ...(modes ? { modes } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (json) {
      log(JSON.stringify({ error: msg }));
    } else {
      errorLog(`Failed to query sellers: ${msg}`);
    }
    process.exitCode = 1;
    return;
  }

  const maxStroops = maxAmount ? toStroops(maxAmount) : undefined;
  const verifierCandidates = verifier ? normalizeVerifierKey(verifier) : null;

  const filtered = results.filter((listing) => {
    if (!matchesModeFilter(listing, mode)) return false;

    if (maxStroops !== undefined) {
      try {
        if (toStroops(listing.price) > maxStroops) return false;
      } catch {
        return false;
      }
    }

    if (verifierCandidates) {
      const listingVerifier = listing.verifier.trim().toLowerCase();
      if (!verifierCandidates.includes(listingVerifier)) return false;
    }

    return true;
  });

  if (json) {
    log(JSON.stringify({ sellers: filtered, count: filtered.length }));
    return;
  }

  if (filtered.length === 0) {
    log("No matching sellers");
    return;
  }

  for (const s of filtered) {
    const modeLabel = s.mode === "exact-refund" ? "M0 (exact-refund)" : "M2 (escrow)";
    log(`${s.resourceUrl}`);
    log(`  Price:    ${s.price} USDC`);
    log(`  Mode:     ${modeLabel}`);
    log(`  Seller:   ${s.seller}`);
    log(`  Verifier: ${s.verifier}`);
  }
}
