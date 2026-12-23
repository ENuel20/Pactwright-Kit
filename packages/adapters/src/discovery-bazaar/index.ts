/** Accensa Bazaar search (MVP). ROADMAP K-13. */
import { toStroops } from "@pactwright-kit/core";
import type { Discovery, SearchQuery, SellerListing } from "../types.ts";

export interface DiscoveryBazaarOptions {
  bazaarUrl?: string;
  fetchImpl?: typeof fetch;
  /** In-memory listings or mock data. */
  listings?: SellerListing[];
  /** Per-page request timeout in milliseconds. Default 10_000. */
  timeoutMs?: number;
  /** Maximum pages to follow when paginating. Default 20. */
  maxPages?: number;
  /** Warning callback invoked when a malformed catalog entry is skipped. */
  onWarn?: (message: string, entry: unknown) => void;
}

const VALID_MODES = new Set(["exact-refund", "escrow"]);
const VALID_SILENCE = new Set(["refund", "pay"]);

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function isValidSellerListing(entry: unknown): entry is SellerListing {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return false;
  }
  const obj = entry as Record<string, unknown>;
  if (typeof obj.resourceUrl !== "string" || !isValidHttpUrl(obj.resourceUrl)) {
    return false;
  }
  if (typeof obj.seller !== "string" || obj.seller.trim().length === 0) {
    return false;
  }
  if (typeof obj.mode !== "string" || !VALID_MODES.has(obj.mode)) {
    return false;
  }
  if (typeof obj.price !== "string" || obj.price.trim().length === 0) {
    return false;
  }
  try {
    if (toStroops(obj.price) < 0n) return false;
  } catch {
    return false;
  }
  if (typeof obj.verifier !== "string" || obj.verifier.trim().length === 0) {
    return false;
  }
  if (
    typeof obj.refundWindowLedgers !== "number" ||
    !Number.isInteger(obj.refundWindowLedgers) ||
    obj.refundWindowLedgers < 0
  ) {
    return false;
  }
  if (
    obj.silence !== undefined &&
    (typeof obj.silence !== "string" || !VALID_SILENCE.has(obj.silence))
  ) {
    return false;
  }
  if (obj.refundFloat !== undefined) {
    if (typeof obj.refundFloat !== "string" || obj.refundFloat.trim().length === 0) {
      return false;
    }
    try {
      if (toStroops(obj.refundFloat) < 0n) return false;
    } catch {
      return false;
    }
  }
  return true;
}

interface CatalogPageResponse {
  listings?: unknown;
  items?: unknown;
  nextCursor?: unknown;
  next_cursor?: unknown;
}

export class DiscoveryBazaar implements Discovery {
  private readonly bazaarUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly staticListings?: SellerListing[];
  private readonly timeoutMs: number;
  private readonly maxPages: number;
  private readonly onWarn: (message: string, entry: unknown) => void;

  constructor(options?: DiscoveryBazaarOptions) {
    this.bazaarUrl = options?.bazaarUrl ?? process.env.BAZAAR_URL ?? "https://bazaar.accensa.io";
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.staticListings = options?.listings;
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const maxPages = options?.maxPages ?? 20;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive finite number");
    }
    if (!Number.isInteger(maxPages) || maxPages <= 0) {
      throw new RangeError("maxPages must be a positive integer");
    }
    this.timeoutMs = timeoutMs;
    this.maxPages = maxPages;
    this.onWarn = options?.onWarn ?? ((msg: string) => console.warn(msg));
  }

  private async fetchPage(url: string): Promise<{ entries: unknown[]; nextCursor: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(new Error(`Bazaar catalog request timed out after ${this.timeoutMs}ms`)),
      this.timeoutMs,
    );

    try {
      const res = await this.fetchImpl(url, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Bazaar catalog returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as CatalogPageResponse | unknown[];
      if (Array.isArray(data)) {
        return { entries: data, nextCursor: null };
      }
      if (typeof data !== "object" || data === null) {
        throw new Error("Bazaar catalog returned an invalid payload");
      }

      const rawEntries = data.listings !== undefined ? data.listings : data.items;
      if (rawEntries !== undefined && !Array.isArray(rawEntries)) {
        throw new Error("Bazaar catalog entries field must be an array");
      }

      const cursorCandidate = data.nextCursor ?? data.next_cursor;
      let nextCursor: string | null = null;
      if (cursorCandidate !== undefined && cursorCandidate !== null) {
        if (typeof cursorCandidate !== "string") {
          throw new Error("Bazaar catalog pagination cursor must be a string");
        }
        const trimmed = cursorCandidate.trim();
        nextCursor = trimmed.length > 0 ? trimmed : null;
      }

      return { entries: rawEntries ?? [], nextCursor };
    } catch (err) {
      throw new Error(`Failed to query Bazaar catalog at ${url}: ${String(err)}`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  async search(query: SearchQuery): Promise<SellerListing[]> {
    const rawListings: unknown[] = [];

    if (this.staticListings) {
      rawListings.push(...this.staticListings);
    } else {
      const baseUrl = `${this.bazaarUrl.replace(/\/$/, "")}/api/catalog`;
      let cursor: string | null = null;
      const seenCursors = new Set<string>();

      for (let page = 0; page < this.maxPages; page++) {
        const url = cursor ? `${baseUrl}?cursor=${encodeURIComponent(cursor)}` : baseUrl;
        const { entries, nextCursor } = await this.fetchPage(url);
        rawListings.push(...entries);

        if (!nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    const validListings: SellerListing[] = [];
    for (let i = 0; i < rawListings.length; i++) {
      const entry = rawListings[i];
      if (isValidSellerListing(entry)) {
        validListings.push(entry);
      } else {
        this.onWarn(`Skipping malformed Bazaar listing at index ${i}`, entry);
      }
    }

    const q = query.query.trim().toLowerCase();
    const maxPriceStroops = query.maxPrice ? toStroops(query.maxPrice) : undefined;
    const allowedModes = query.modes;

    return validListings.filter((listing) => {
      // Filter by text query
      if (q.length > 0) {
        const matchesUrl = listing.resourceUrl.toLowerCase().includes(q);
        const matchesSeller = listing.seller.toLowerCase().includes(q);
        if (!matchesUrl && !matchesSeller) return false;
      }

      // Filter by max price
      if (maxPriceStroops !== undefined) {
        try {
          const listingStroops = toStroops(listing.price);
          if (listingStroops > maxPriceStroops) return false;
        } catch {
          return false;
        }
      }

      // Filter by allowed modes
      if (allowedModes && allowedModes.length > 0) {
        if (!allowedModes.includes(listing.mode)) return false;
      }

      return true;
    });
  }
}
