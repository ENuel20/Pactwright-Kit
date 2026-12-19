/**
 * Generates and Zod-validates Accensa Bazaar discovery listing metadata from a seller's
 * route configuration so Bazaar listings cannot drift from 402 responses (X-06, FR-D1, FR-D2).
 */
import { StrKey } from "@stellar/stellar-base";
import {
  BazaarPactwrightSchema,
  DecimalAmount,
  Hex64,
  PactwrightExtraSchema,
  StellarAddress,
  toStroops,
  type BazaarPactwrightField,
  type PactwrightExtra,
} from "@pactwright-kit/core";
import { type PactRouteOptions, type ResolvedSellerConfig, resolveDeadlines } from "./pact.ts";

export interface BazaarListingOptions<Req = unknown> {
  /** Absolute HTTP(S) URL of the protected resource. */
  resourceUrl: string;
  /** Route configuration (same object passed to `pact()` / `pactHono()`). */
  route: PactRouteOptions<Req>;
  /** Resolved seller configuration. */
  config: ResolvedSellerConfig;
  /** Optional sample request passed to `route.condition(req)` (defaults to `{}`). */
  sampleRequest?: Req;
  /** Optional catalog description. */
  description?: string;
  /** Optional response MIME type. */
  mimeType?: string;
  /** Optional decimal USDC RefundVault float advertised in Bazaar metadata (M0 or dual-mode). */
  float?: string;
  /**
   * When true on an M2 (`escrow`) route, retains `refundVault` from config for dual-mode sellers.
   * Defaults to `false` (M2 routes omit `refundVault` unless dual-mode).
   */
  dualMode?: boolean;
}

export interface BazaarListingEntry {
  resourceUrl: string;
  seller: string;
  network: string;
  scheme: "exact" | "pact";
  asset: string;
  price: string;
  amount: string;
  description: string;
  mimeType: string;
  /** Validated `PactwrightExtra` v2 metadata matching `accepts[].extra.pactwright`. */
  pactwright: PactwrightExtra;
  /** Validated Accensa Bazaar `pactwright` summary metadata (`X-06`). */
  bazaar: BazaarPactwrightField;
}

function assertHttpUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (err) {
    throw new Error(`invalid resourceUrl ${JSON.stringify(value)}`, { cause: err });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`resourceUrl must use http or https protocol: ${value}`);
  }
  return value;
}

function verifierAddressFromHex(verifierPublicKey: string): string {
  const hex = Hex64.parse(verifierPublicKey);
  return StrKey.encodeEd25519PublicKey(Buffer.from(hex, "hex"));
}

/**
 * Builds and Zod-validates a Bazaar discovery listing directly from a seller's route config.
 *
 * - Validates `pactwright` against `PactwrightExtraSchema` (v2) from `@pactwright-kit/core`.
 * - Validates `bazaar` against `BazaarPactwrightSchema` from `@pactwright-kit/core`.
 * - Enforces mode separation: M0 omits M2-only `pactContract`; M2 omits `refundVault` unless `dualMode` is true.
 */
export function buildBazaarListing<Req = unknown>(
  options: BazaarListingOptions<Req>,
): BazaarListingEntry {
  const resourceUrl = assertHttpUrl(options.resourceUrl);
  const { route, config } = options;

  const seller = StellarAddress.parse(config.sellerAddress);
  const asset = StellarAddress.parse(config.usdcSac);
  const price = DecimalAmount.parse(route.price);
  const amountStroops = toStroops(price);
  if (amountStroops <= 0n) {
    throw new Error(`route price must be greater than zero: ${route.price}`);
  }

  const condition = route.condition((options.sampleRequest ?? {}) as Req);
  const escrow = route.mode === "escrow";

  if (escrow && !config.pactContractId) {
    throw new Error("escrow Bazaar listings require pactContractId (PACT_CONTRACT_ID)");
  }

  const pactwright = PactwrightExtraSchema.parse({
    version: 2,
    mode: route.mode,
    condition,
    deliveryKey: config.deliveryPublicKey,
    verifier: config.verifierPublicKey,
    verifierUrl: config.verifierUrl,
    refundWindowLedgers: route.refundWindowLedgers,
    ...(route.verify ? { verify: route.verify } : {}),
    ...(escrow
      ? {
          pactContract: config.pactContractId,
          silence: route.silence ?? "refund",
          deadlines:
            route.deadlines ??
            resolveDeadlines(undefined, typeof condition.kind === "string" ? condition.kind : undefined),
          ...(route.meter ? { meter: route.meter } : {}),
          ...(options.dualMode && config.refundVaultId ? { refundVault: config.refundVaultId } : {}),
        }
      : {
          ...(config.refundVaultId ? { refundVault: config.refundVaultId } : {}),
        }),
  });

  const bazaar = BazaarPactwrightSchema.parse({
    mode: pactwright.mode,
    verifier: verifierAddressFromHex(config.verifierPublicKey),
    ...(escrow ? { silence: pactwright.silence } : {}),
    refundWindowLedgers: pactwright.refundWindowLedgers,
    ...(options.float !== undefined ? { float: options.float } : {}),
  });

  return {
    resourceUrl,
    seller,
    network: config.network,
    scheme: escrow ? "pact" : "exact",
    asset,
    price,
    amount: amountStroops.toString(),
    description:
      options.description ??
      `Pactwright ${escrow ? "escrow" : "exact-refund"} purchase`,
    mimeType: options.mimeType ?? "",
    pactwright,
    bazaar,
  };
}
