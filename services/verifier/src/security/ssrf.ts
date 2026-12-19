/**
 * SSRF protection guard for seller webhook and non-delivery challenge URLs (ADR-020).
 *
 * - Enforces `https:` by default (production fail-closed; `allowHttp: true` for explicit local testing).
 * - Rejects embedded credentials, local/internal hostnames, and raw private/reserved IPv4/IPv6 literals.
 * - Resolves DNS through an injectable resolver and rejects if ANY resolved IP is private/reserved.
 * - Blocks IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`, `::ffff:169.254.169.254`, hex forms `::ffff:7f00:1`).
 * - Disallows `redirect: "follow"` on outbound fetches and either rejects redirects or re-validates every hop.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export type DnsResolver = (hostname: string) => Promise<string[]>;

export type SsrfErrorCode =
  | "invalid_url"
  | "disallowed_scheme"
  | "credentials_not_allowed"
  | "disallowed_hostname"
  | "private_ip"
  | "dns_resolution_failed"
  | "redirect_blocked"
  | "too_many_redirects";

export class SsrfError extends Error {
  readonly code: SsrfErrorCode;

  constructor(code: SsrfErrorCode, message: string) {
    super(message);
    this.name = "SsrfError";
    this.code = code;
  }
}

export interface SsrfValidationOptions {
  /** Allow `http:` scheme in addition to `https:`. Default `false` (require `https:`). */
  allowHttp?: boolean;
  /** Injectable DNS resolver for testing. Defaults to `dns/promises.lookup(hostname, { all: true })`. */
  resolveDns?: DnsResolver;
}

export interface SsrfValidatedUrl {
  url: URL;
  resolvedIps: string[];
}

export interface SafeFetchOptions extends SsrfValidationOptions {
  /** Injectable fetch implementation. Defaults to `globalThis.fetch`. */
  fetchImpl?: typeof fetch;
  /** Maximum redirect hops to re-validate and follow. Default `0` (redirects blocked). */
  maxRedirects?: number;
}

const DEFAULT_DNS_RESOLVER: DnsResolver = async (hostname: string): Promise<string[]> => {
  const results = await lookup(hostname, { all: true });
  return results.map((entry) => entry.address);
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Parse a canonical dotted-quad IPv4 string into an unsigned 32-bit integer, or null if invalid. */
function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/** Check whether a 32-bit unsigned IPv4 address falls in any private, loopback, link-local, or reserved range. */
function isPrivateOrReservedIpv4Int(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  const c = (addr >>> 8) & 0xff;

  // 0.0.0.0/8 (this network / unspecified)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC 1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && c === 2) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true;

  return false;
}

/** Parse an IPv6 address (including compressed `::` and embedded dotted-quad IPv4) into eight 16-bit groups. */
function parseIpv6Groups(rawIp: string): number[] | null {
  // Strip zone index (e.g. fe80::1%eth0)
  const zoneIdx = rawIp.indexOf("%");
  const ip = zoneIdx === -1 ? rawIp : rawIp.slice(0, zoneIdx);
  if (!ip) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Embedded IPv4 must be the final token
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0]!);
  const tail = parseSegmentList(doubleColonParts[1]!);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;

  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

/**
 * Returns `true` if `ip` is a private, loopback, link-local, metadata, multicast, ULA,
 * IPv4-mapped private IPv6, or unparseable address (fail closed).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!ip) return true;

  const v4 = parseIpv4(ip);
  if (v4 !== null) {
    return isPrivateOrReservedIpv4Int(v4);
  }

  const groups = parseIpv6Groups(ip);
  if (!groups) {
    // Fail closed on unparseable IP strings
    return true;
  }

  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    (g7 === 0 || g7 === 1)
  ) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1, ::ffff:169.254.169.254, ::ffff:7f00:1)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const mappedV4 = ((g6 << 16) | g7) >>> 0;
    return isPrivateOrReservedIpv4Int(mappedV4);
  }

  // ::/96 (deprecated IPv4-compatible IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }

  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 well-known / local-use prefixes)
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      const embeddedV4 = ((g6 << 16) | g7) >>> 0;
      return isPrivateOrReservedIpv4Int(embeddedV4);
    }
    if (g2 === 0x0001) return true;
  }

  // 100::/64 (discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;

  // 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  // fc00::/7 (Unique Local Address: fc00:: - fdff::)
  if ((g0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

function isDisallowedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates an outbound seller webhook or challenge URL against SSRF rules.
 * Throws `SsrfError` on any violation (fail closed).
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<SsrfValidatedUrl> {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new SsrfError("invalid_url", "Outbound URL must be a non-empty string");
  }

  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new SsrfError("invalid_url", `Invalid outbound URL: ${rawUrl}`);
  }

  const allowHttp = options.allowHttp ?? false;
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new SsrfError(
      "disallowed_scheme",
      `Disallowed URL scheme "${url.protocol}" (expected https:)`,
    );
  }

  if (url.username || url.password) {
    throw new SsrfError(
      "credentials_not_allowed",
      "Outbound URL must not contain embedded credentials",
    );
  }

  const rawHost = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (isDisallowedHostname(rawHost)) {
    throw new SsrfError("disallowed_hostname", `Disallowed outbound hostname "${rawHost}"`);
  }

  // Raw IPv4 or IPv6 literal
  if (isIP(rawHost) !== 0 || rawHost.includes(":")) {
    if (isPrivateOrReservedIp(rawHost)) {
      throw new SsrfError("private_ip", `Outbound IP literal "${rawHost}" is private or reserved`);
    }
    return { url, resolvedIps: [rawHost] };
  }

  // Require a dotted domain name (rejects bare intranet hostnames like "metadata" or "redis")
  if (!rawHost.includes(".")) {
    throw new SsrfError(
      "disallowed_hostname",
      `Outbound hostname "${rawHost}" must be a fully qualified domain`,
    );
  }

  const resolveDns = options.resolveDns ?? DEFAULT_DNS_RESOLVER;
  let ips: string[];
  try {
    ips = await resolveDns(rawHost);
  } catch (err) {
    throw new SsrfError(
      "dns_resolution_failed",
      `DNS resolution failed for "${rawHost}": ${String(err)}`,
    );
  }

  if (!Array.isArray(ips) || ips.length === 0) {
    throw new SsrfError(
      "dns_resolution_failed",
      `DNS resolution returned no addresses for "${rawHost}"`,
    );
  }

  for (const ip of ips) {
    if (typeof ip !== "string" || isPrivateOrReservedIp(ip)) {
      throw new SsrfError(
        "private_ip",
        `Hostname "${rawHost}" resolved to private or reserved IP "${String(ip)}"`,
      );
    }
  }

  return { url, resolvedIps: ips };
}

/**
 * Performs an SSRF-guarded fetch.
 * Always forces `redirect: "manual"` on the underlying fetch call.
 * By default (`maxRedirects = 0`), any 3xx redirect is rejected; when `maxRedirects > 0`,
 * each redirect target is re-validated via `validateOutboundUrl` before following.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  if (init.redirect === "follow") {
    throw new SsrfError("redirect_blocked", 'safeFetch does not allow redirect: "follow"');
  }

  const maxRedirects = options.maxRedirects ?? 0;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new RangeError("maxRedirects must be a non-negative integer");
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await validateOutboundUrl(currentUrl, options);
    const res = await fetchImpl(validated.url.toString(), {
      ...init,
      redirect: "manual",
    });

    if (!REDIRECT_STATUSES.has(res.status)) {
      return res;
    }

    if (hop >= maxRedirects) {
      throw new SsrfError(
        maxRedirects === 0 ? "redirect_blocked" : "too_many_redirects",
        maxRedirects === 0
          ? `Outbound redirect (HTTP ${res.status}) is blocked by SSRF guard`
          : `Exceeded maximum of ${maxRedirects} redirects`,
      );
    }

    const location = res.headers.get("location");
    if (!location) {
      throw new SsrfError(
        "redirect_blocked",
        `Redirect HTTP ${res.status} missing Location header`,
      );
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, validated.url);
    } catch {
      throw new SsrfError("invalid_url", `Invalid redirect Location "${location}"`);
    }
    currentUrl = nextUrl.toString();
  }

  throw new SsrfError("too_many_redirects", `Exceeded maximum of ${maxRedirects} redirects`);
}
