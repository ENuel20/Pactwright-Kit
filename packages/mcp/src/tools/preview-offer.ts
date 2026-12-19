import { z } from "zod";
import {
  PactwrightError,
  PactwrightExtraSchema,
  PactwrightSchemaError,
  Stroops,
  fromStroops,
  type PactwrightExtra,
} from "@pactwright-kit/core";
import type { ToolDefinition } from "../tool.ts";

const DEFAULT_TIMEOUT_MS = 10_000;

function isPrivateIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function isPrivateOrReservedHost(rawHostname: string): boolean {
  const host = rawHostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    return isPrivateIpv4(a, b);
  }

  if (host.includes(":")) {
    if (
      host === "::1" ||
      host === "::" ||
      host === "0:0:0:0:0:0:0:1" ||
      host === "0:0:0:0:0:0:0:0"
    ) {
      return true;
    }
    if (host.startsWith("fc") || host.startsWith("fd")) {
      return true;
    }
    if (
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb")
    ) {
      return true;
    }
    if (host.startsWith("::ffff:")) {
      const mapped = host.slice("::ffff:".length);
      const mappedDotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(mapped);
      if (mappedDotted) {
        return isPrivateIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]));
      }
      const mappedHex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (mappedHex) {
        const hi = parseInt(mappedHex[1]!, 16);
        return isPrivateIpv4((hi >> 8) & 0xff, hi & 0xff);
      }
      return true;
    }
  }

  return false;
}

/**
 * Validates that an offer URL is HTTP(S), carries no embedded credentials, and does not target
 * localhost or private/link-local IP ranges unless `allowPrivateHosts` is explicitly enabled.
 */
export function assertSafeOfferUrl(rawUrl: string, options?: { allowPrivateHosts?: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new PactwrightError(`Invalid seller URL: "${rawUrl}"`, {
      code: "VALIDATION_ERROR",
      cause: err,
    });
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PactwrightError(
      `Unsupported URL scheme "${parsed.protocol}": only http: and https: are allowed`,
      { code: "SSRF_BLOCKED", details: { protocol: parsed.protocol } },
    );
  }

  if (parsed.username || parsed.password) {
    throw new PactwrightError("Seller URL must not contain embedded credentials", {
      code: "SSRF_BLOCKED",
    });
  }

  if (!options?.allowPrivateHosts && isPrivateOrReservedHost(parsed.hostname)) {
    throw new PactwrightError(
      `Refused private or loopback host "${parsed.hostname}" (SSRF guard)`,
      { code: "SSRF_BLOCKED", details: { hostname: parsed.hostname } },
    );
  }

  return parsed;
}

export interface PreviewedOffer {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amountStroops: string;
  price: string;
  pactwright: PactwrightExtra;
}

export type PreviewOfferResult =
  | {
      url: string;
      paywalled: false;
      status: number;
    }
  | {
      url: string;
      paywalled: true;
      status: 402;
      offers: PreviewedOffer[];
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function extract402Payload(res: Response): Promise<unknown> {
  const headerVal = res.headers.get("payment-required");
  if (headerVal && headerVal.trim().length > 0) {
    try {
      const decoded = Buffer.from(headerVal.trim(), "base64").toString("utf8");
      return JSON.parse(decoded);
    } catch (err) {
      throw new PactwrightSchemaError("Malformed base64 JSON in PAYMENT-REQUIRED header", {
        cause: err,
      });
    }
  }

  try {
    return await res.json();
  } catch (err) {
    throw new PactwrightSchemaError(
      "402 response did not contain valid JSON payment requirements",
      {
        cause: err,
      },
    );
  }
}

function parse402Offers(payload: unknown): PreviewedOffer[] {
  if (!isPlainObject(payload) || !Array.isArray(payload.accepts) || payload.accepts.length === 0) {
    throw new PactwrightSchemaError(
      "402 payment requirements must include a non-empty `accepts` array",
    );
  }

  const offers: PreviewedOffer[] = [];
  for (let i = 0; i < payload.accepts.length; i++) {
    const req = payload.accepts[i];
    if (!isPlainObject(req)) {
      throw new PactwrightSchemaError(
        `Invalid payment requirement at accepts[${i}]: expected object`,
      );
    }
    const extra = req.extra;
    if (!isPlainObject(extra) || extra.pactwright === undefined) {
      continue;
    }

    const parsedExtra = PactwrightExtraSchema.safeParse(extra.pactwright);
    if (!parsedExtra.success) {
      const issue = parsedExtra.error.issues[0];
      const fieldPath =
        issue && issue.path.length > 0 ? `.${issue.path.map(String).join(".")}` : "";
      throw new PactwrightSchemaError(
        `Invalid PactwrightExtra v2 at accepts[${i}].extra.pactwright${fieldPath}: ${issue?.message ?? "invalid terms"}`,
      );
    }

    const scheme = typeof req.scheme === "string" && req.scheme.length > 0 ? req.scheme : undefined;
    const network =
      typeof req.network === "string" && req.network.length > 0 ? req.network : undefined;
    const asset = typeof req.asset === "string" && req.asset.length > 0 ? req.asset : undefined;
    const payTo = typeof req.payTo === "string" && req.payTo.length > 0 ? req.payTo : undefined;
    const amountCheck = Stroops.safeParse(req.amount);

    if (!scheme || !network || !asset || !payTo || !amountCheck.success) {
      throw new PactwrightSchemaError(
        `Incomplete payment requirement fields at accepts[${i}] (scheme, network, asset, payTo, amount required)`,
      );
    }

    offers.push({
      scheme,
      network,
      asset,
      payTo,
      amountStroops: amountCheck.data,
      price: fromStroops(BigInt(amountCheck.data)),
      pactwright: parsedExtra.data,
    });
  }

  if (offers.length === 0) {
    throw new PactwrightSchemaError(
      "402 response contains no PactwrightExtra v2 terms in accepts[].extra.pactwright",
    );
  }

  return offers;
}

const input = z.object({
  url: z.string().min(1, "url is required"),
  method: z.enum(["GET", "POST", "HEAD"]).optional(),
});

export const previewOfferTool: ToolDefinition<typeof input> = {
  name: "pactwright_preview_offer",
  description:
    "Read-only preview of a seller URL's HTTP 402 Pactwright v2 terms (price, mode, verifier, deadlines, and condition) before committing funds.",
  // Purely inspects the seller's unauthenticated 402 advertisement: no payment, no state change.
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  input,
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Seller endpoint URL (http or https)" },
      method: {
        type: "string",
        enum: ["GET", "POST", "HEAD"],
        description: "HTTP method used to probe the seller URL (default: GET)",
      },
    },
    required: ["url"],
  },
  handler: async (args, context): Promise<PreviewOfferResult> => {
    const safeUrl = assertSafeOfferUrl(args.url, {
      allowPrivateHosts: context?.allowPrivateHosts,
    });

    const fetchImpl = context?.fetchImpl ?? globalThis.fetch;
    const res = await fetchImpl(safeUrl.toString(), {
      method: args.method ?? "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      throw new PactwrightError(
        `Seller URL returned redirect HTTP ${res.status}; redirects are not followed during offer preview`,
        { code: "SSRF_BLOCKED", details: { status: res.status } },
      );
    }

    if (res.status >= 200 && res.status < 300) {
      return {
        url: safeUrl.toString(),
        paywalled: false,
        status: res.status,
      };
    }

    if (res.status !== 402) {
      throw new PactwrightError(
        `Seller URL returned HTTP ${res.status} (expected 402 Payment Required or 200 OK)`,
        { code: "NETWORK_ERROR", details: { status: res.status } },
      );
    }

    const payload = await extract402Payload(res);
    const offers = parse402Offers(payload);

    return {
      url: safeUrl.toString(),
      paywalled: true,
      status: 402,
      offers,
    };
  },
};
