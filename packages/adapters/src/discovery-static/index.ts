/** Static in-memory / JSON-file Discovery adapter for air-gapped and private seller catalogs. */
import { readFileSync } from "node:fs";
import {
  DecimalAmount,
  PactwrightExtraSchema,
  PactwrightSchemaError,
  StellarAddress,
  toStroops,
  type PactwrightExtra,
} from "@pactwright-kit/core";
import type { Discovery, SearchQuery, SellerListing } from "../types.ts";

export interface StaticSellerEntry {
  resourceUrl: string;
  seller: string;
  /** Decimal USDC cap/price for this seller endpoint. */
  price: string;
  /** Validated PactwrightExtra v2 terms advertised by this seller. */
  extra: PactwrightExtra;
  /** Optional M0 RefundVault float in decimal USDC. */
  refundFloat?: string;
  /** Optional human-readable description matched during text search. */
  description?: string;
}

export interface StaticSearchQuery extends SearchQuery {
  /** Filter by `extra.condition.kind` (case-insensitive exact match). */
  conditionKind?: string;
  /** Alias for `maxPrice` (maximum cap in decimal USDC). */
  maxCap?: string;
}

export interface DiscoveryStaticOptions {
  /** Path to a JSON file containing `StaticSellerEntry[]` or `{ listings: StaticSellerEntry[] }`. */
  filePath?: string;
  /** In-memory catalog entries (validated with `PactwrightExtraSchema` at load time). */
  listings?: unknown[];
}

interface IndexedEntry {
  listing: SellerListing;
  priceStroops: bigint;
  conditionKind?: string;
  description?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatZodPath(path: PropertyKey[]): string {
  return path.length === 0 ? "" : `.${path.map(String).join(".")}`;
}

function validateEntry(raw: unknown, prefix: string): IndexedEntry {
  if (!isPlainObject(raw)) {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}: expected an object`,
      {
        details: { path: prefix },
      },
    );
  }

  if (typeof raw.resourceUrl !== "string") {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}.resourceUrl: expected a URL string`,
      {
        details: { path: `${prefix}.resourceUrl` },
      },
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw.resourceUrl);
  } catch (err) {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}.resourceUrl: malformed URL`,
      {
        cause: err,
        details: { path: `${prefix}.resourceUrl` },
      },
    );
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}.resourceUrl: expected an http(s) URL`,
      { details: { path: `${prefix}.resourceUrl` } },
    );
  }

  const sellerRes = StellarAddress.safeParse(raw.seller);
  if (!sellerRes.success) {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}.seller: ${sellerRes.error.issues[0]?.message ?? "invalid Stellar address"}`,
      { details: { path: `${prefix}.seller` } },
    );
  }

  const priceRes = DecimalAmount.safeParse(raw.price);
  if (!priceRes.success) {
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${prefix}.price: ${priceRes.error.issues[0]?.message ?? "invalid decimal amount"}`,
      { details: { path: `${prefix}.price` } },
    );
  }

  let refundFloat: string | undefined;
  if (raw.refundFloat !== undefined) {
    const floatRes = DecimalAmount.safeParse(raw.refundFloat);
    if (!floatRes.success) {
      throw new PactwrightSchemaError(
        `Invalid static catalog entry at ${prefix}.refundFloat: ${floatRes.error.issues[0]?.message ?? "invalid decimal amount"}`,
        { details: { path: `${prefix}.refundFloat` } },
      );
    }
    refundFloat = floatRes.data;
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new PactwrightSchemaError(
        `Invalid static catalog entry at ${prefix}.description: expected a string`,
        { details: { path: `${prefix}.description` } },
      );
    }
    description = raw.description;
  }

  const extraRes = PactwrightExtraSchema.safeParse(raw.extra);
  if (!extraRes.success) {
    const issue = extraRes.error.issues[0];
    const fullPath = `${prefix}.extra${issue ? formatZodPath(issue.path) : ""}`;
    throw new PactwrightSchemaError(
      `Invalid static catalog entry at ${fullPath}: ${issue?.message ?? "invalid PactwrightExtra v2"}`,
      { details: { path: fullPath } },
    );
  }

  const extra = extraRes.data;
  const conditionKind = typeof extra.condition.kind === "string" ? extra.condition.kind : undefined;

  const listing: SellerListing = {
    resourceUrl: raw.resourceUrl,
    seller: sellerRes.data,
    mode: extra.mode,
    price: priceRes.data,
    verifier: extra.verifier,
    ...(extra.silence !== undefined ? { silence: extra.silence } : {}),
    refundWindowLedgers: extra.refundWindowLedgers,
    ...(refundFloat !== undefined ? { refundFloat } : {}),
  };

  return {
    listing,
    priceStroops: toStroops(priceRes.data),
    conditionKind,
    description,
  };
}

function parseCatalogPayload(raw: unknown): IndexedEntry[] {
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => validateEntry(item, `[${idx}]`));
  }
  if (isPlainObject(raw) && Array.isArray(raw.listings)) {
    return raw.listings.map((item, idx) => validateEntry(item, `listings[${idx}]`));
  }
  throw new PactwrightSchemaError(
    "Invalid static catalog: expected a JSON array or an object with a `listings` array",
    { details: { path: "listings" } },
  );
}

export class DiscoveryStatic implements Discovery {
  private readonly entries: readonly IndexedEntry[];

  constructor(options: DiscoveryStaticOptions) {
    if (!options || typeof options !== "object") {
      throw new PactwrightSchemaError("DiscoveryStatic requires either `filePath` or `listings`");
    }
    const hasFile = options.filePath !== undefined;
    const hasListings = options.listings !== undefined;
    if (hasFile === hasListings) {
      throw new PactwrightSchemaError(
        "DiscoveryStatic requires exactly one of `filePath` or `listings`",
      );
    }

    if (options.filePath !== undefined) {
      if (typeof options.filePath !== "string" || options.filePath.trim().length === 0) {
        throw new PactwrightSchemaError("DiscoveryStatic `filePath` must be a non-empty string");
      }
      let content: string;
      try {
        content = readFileSync(options.filePath, "utf8");
      } catch (err) {
        throw new PactwrightSchemaError(
          `Failed to read static catalog file "${options.filePath}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err, details: { filePath: options.filePath } },
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch (err) {
        throw new PactwrightSchemaError(
          `Failed to parse static catalog JSON "${options.filePath}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err, details: { filePath: options.filePath } },
        );
      }
      this.entries = parseCatalogPayload(parsed);
    } else {
      this.entries = parseCatalogPayload(options.listings);
    }
  }

  static fromFile(filePath: string): DiscoveryStatic {
    return new DiscoveryStatic({ filePath });
  }

  async search(query: StaticSearchQuery): Promise<SellerListing[]> {
    const q = query.query.trim().toLowerCase();
    const maxCapRaw = query.maxPrice ?? query.maxCap;
    const maxPriceStroops = maxCapRaw !== undefined ? toStroops(maxCapRaw) : undefined;
    const allowedModes = query.modes;
    const conditionKind = query.conditionKind?.trim().toLowerCase();

    return this.entries
      .filter((entry) => {
        if (q.length > 0) {
          const matchesUrl = entry.listing.resourceUrl.toLowerCase().includes(q);
          const matchesSeller = entry.listing.seller.toLowerCase().includes(q);
          const matchesDesc = entry.description?.toLowerCase().includes(q) ?? false;
          const matchesKind = entry.conditionKind?.toLowerCase().includes(q) ?? false;
          if (!matchesUrl && !matchesSeller && !matchesDesc && !matchesKind) {
            return false;
          }
        }

        if (maxPriceStroops !== undefined && entry.priceStroops > maxPriceStroops) {
          return false;
        }

        if (allowedModes && allowedModes.length > 0 && !allowedModes.includes(entry.listing.mode)) {
          return false;
        }

        if (conditionKind && conditionKind.length > 0) {
          if (!entry.conditionKind || entry.conditionKind.toLowerCase() !== conditionKind) {
            return false;
          }
        }

        return true;
      })
      .map((entry) => ({ ...entry.listing }));
  }
}
