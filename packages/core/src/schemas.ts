/**
 * Shared data model. Mirrors the Rust types in pactwright-contracts/contracts/pact/src/types.rs
 * and ARCHITECTURE.md §7.2. Change both together.
 *
 * TypeScript ↔ Rust field map (on-chain types only):
 *
 * | TypeScript                      | Rust (`types.rs`)                 | Notes                          |
 * |---------------------------------|-----------------------------------|--------------------------------|
 * | VerdictAttestation.pactId       | VerdictAttestation.pact_id        | BytesN<32> ↔ lowercase hex     |
 * | VerdictAttestation.conditionHash| VerdictAttestation.condition_hash | BytesN<32> ↔ hex               |
 * | VerdictAttestation.envelopeHash | VerdictAttestation.envelope_hash  | BytesN<32> ↔ hex               |
 * | VerdictAttestation.verdict      | VerdictAttestation.verdict        | "ALLOW"/"DENY" ↔ Allow=1/Deny=2|
 * | VerdictAttestation.amount       | VerdictAttestation.amount         | i128 stroops ↔ decimal string  |
 * | VerdictAttestation.issuedLedger | VerdictAttestation.issued_ledger  | u32                            |
 * | UsageVoucher.pactId             | UsageVoucher.pact_id              | BytesN<32> ↔ hex               |
 * | UsageVoucher.units              | UsageVoucher.units                | u32 (cumulative)               |
 * | PactTerms.cap                   | Pact.cap / OpenParams.cap         | i128 stroops ↔ decimal USDC    |
 * | PactTerms.nonce                 | OpenParams.nonce                  | u64 ↔ decimal string           |
 * | PactTerms.metered               | Pact.meter                        | Metering::Units(_) ↔ true      |
 * | PactTerms.silence               | Pact.silence                      | "refund"/"pay" ↔ Refund=1/Pay=2|
 * | PactTerms.verdictDeadline       | Pact.verdict_deadline             | u32 ledger                     |
 * | PactTerms.settleDeadline        | Pact.settle_deadline              | u32 ledger                     |
 * | PactTerms.verifier              | Pact.verifier                     | ed25519 public key, hex        |
 */
import { z } from "zod";

// ---------- primitives ----------
export const Hex64 = z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase sha256 hex digest");
/** G… account or C… contract address. */
export const StellarAddress = z.string().regex(/^[GC][A-Z2-7]{55}$/, "expected a Stellar address");
/** Decimal token amount as a string, up to 7 decimals (USDC SAC). */
export const DecimalAmount = z.string().regex(/^\d+(\.\d{1,7})?$/, "expected a decimal amount");
/** Stroops (i128 on-chain) as a base-10 string. */
export const Stroops = z.string().regex(/^-?\d+$/, "expected an integer amount in stroops");
/** Ledger sequence (u32 on-chain). */
export const LedgerSeq = z.number().int().nonnegative().max(4_294_967_295);

// ---------- enums ----------
export const ModeSchema = z.enum(["exact-refund", "escrow"]);
export const PactStateSchema = z.enum([
  "funded", "paid", "allowed", "denied", "settled", "released", "refunded",
]);
export const TransitionSchema = z.enum(["paid", "settled", "released", "refunded"]);
export const VerdictSchema = z.enum(["ALLOW", "DENY"]);
export const SilenceSchema = z.enum(["refund", "pay"]);

/** Numeric codes used on-chain and in receipt leaves. */
export const TRANSITION_CODE = { paid: 1, settled: 2, released: 3, refunded: 4 } as const;

// ---------- 402 extension: accepts[i].extra.pactwright ----------
export const PactwrightExtraSchema = z.object({
  version: z.literal(2),
  mode: ModeSchema,
  condition: z.record(z.string(), z.unknown()),
  deliveryKey: Hex64,
  verifier: Hex64,
  verifierUrl: z.string().url(),
  verify: z.object({ minAmount: DecimalAmount }).optional(),
  pactContract: StellarAddress.optional(),
  silence: SilenceSchema.optional(),
  deadlines: z
    .object({ verdictLedgers: z.number().int().positive(), settleLedgers: z.number().int().positive() })
    .optional(),
  refundVault: StellarAddress.optional(),
  refundWindowLedgers: z.number().int().nonnegative(),
  meter: z.object({ unit: z.string(), unitPrice: DecimalAmount }).optional(),
});

// ---------- pact terms (off-chain view of a pact, both modes) ----------
export const PactTermsSchema = z.object({
  pactId: Hex64,
  mode: ModeSchema,
  buyer: StellarAddress,
  seller: StellarAddress,
  resourceUrl: z.string().url(),
  cap: DecimalAmount,
  nonce: z.string().regex(/^\d+$/),
  conditionHash: Hex64,
  condition: z.record(z.string(), z.unknown()),
  verifier: Hex64,
  /** Seller's ed25519 delivery key from the 402 terms; verifies `X-Pactwright-Delivery`. */
  deliveryKey: Hex64.optional(),
  metered: z.boolean(),
  verify: z.object({ minAmount: DecimalAmount }).optional(),
  silence: SilenceSchema.optional(),
  verdictDeadline: LedgerSeq.optional(),
  settleDeadline: LedgerSeq.optional(),
  refundWindowLedgers: z.number().int().nonnegative(),
});

// ---------- signed messages (match the Rust structs) ----------
export const VerdictAttestationSchema = z.object({
  pactId: Hex64,
  conditionHash: Hex64,
  envelopeHash: Hex64,
  verdict: VerdictSchema,
  amount: Stroops,
  issuedLedger: LedgerSeq,
});

export const UsageVoucherSchema = z.object({
  pactId: Hex64,
  units: z.number().int().nonnegative().max(4_294_967_295),
});

/** Parsed `X-Pactwright-Delivery` header: `sha256=<body hash>; sig=<ed25519 base64>`. */
export const DeliveryReceiptSchema = z.object({
  pactId: Hex64,
  bodySha256: Hex64,
  signature: z.string().min(1),
});

// ---------- certificate ----------
export const LeafInputSchema = z.object({
  transition: z.string(),
  toSellerStroops: z.string(),
  toBuyerStroops: z.string(),
  envelopeHash: Hex64.nullable(),
  ledger: z.number().int().nullable(),
});

export const CertificateSchema = z.object({
  pactId: Hex64,
  transition: TransitionSchema,
  toSeller: DecimalAmount,
  toBuyer: DecimalAmount,
  envelopeHash: Hex64.optional(),
  leaf: Hex64,
  leafInput: LeafInputSchema.optional(),
  status: z.enum(["pending", "anchored"]),
  proof: z.array(Hex64).optional(),
  batchId: z.number().int().optional(),
  root: Hex64.optional(),
  receiptAnchor: StellarAddress,
  txs: z.array(z.object({ stage: z.string(), hash: z.string() })),
});

// ---------- verifier condition schemas ----------
const JsonSchemaType = z.enum(["object", "array", "string", "number", "integer", "boolean", "null"]);
const HARD_MAX_CONDITION_BYTES = 10 * 1024 * 1024;

interface ModelFreeSchemaNode {
  type?: z.infer<typeof JsonSchemaType> | z.infer<typeof JsonSchemaType>[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, ModelFreeSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: ModelFreeSchemaNode;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  title?: string;
  description?: string;
}

const ModelFreeSchemaNodeSchema: z.ZodType<ModelFreeSchemaNode> = z.lazy(() =>
  z.strictObject({
    type: z.union([JsonSchemaType, z.array(JsonSchemaType).min(1)]).optional(),
    enum: z.array(z.unknown()).min(1).optional(),
    const: z.unknown().optional(),
    properties: z.record(z.string(), ModelFreeSchemaNodeSchema).optional(),
    required: z.array(z.string()).optional(),
    additionalProperties: z.boolean().optional(),
    items: ModelFreeSchemaNodeSchema.optional(),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    title: z.string().optional(),
    description: z.string().optional(),
  }),
);

interface DeliverySchemaNode {
  type?: z.infer<typeof JsonSchemaType> | z.infer<typeof JsonSchemaType>[];
  required?: string[];
  properties?: Record<string, DeliverySchemaNode>;
  items?: DeliverySchemaNode;
  additionalProperties?: boolean;
}

const DeliverySchemaNodeSchema: z.ZodType<DeliverySchemaNode> = z.lazy(() =>
  z.object({
    type: z.union([JsonSchemaType, z.array(JsonSchemaType)]).optional(),
    required: z.array(z.string()).optional(),
    properties: z.record(z.string(), DeliverySchemaNodeSchema).optional(),
    items: DeliverySchemaNodeSchema.optional(),
    additionalProperties: z.boolean().optional(),
  }),
);

const MediaFormatSchema = z.enum(["png", "jpeg", "webp", "wav"]);

export const VerifierConditionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file.sha256"),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i, "expected a 64-character hex sha256 digest"),
  }),
  z
    .object({
      kind: z.literal("http.ok"),
      minBytes: z.number().int().nonnegative().max(HARD_MAX_CONDITION_BYTES).optional(),
      maxBytes: z.number().int().nonnegative().max(HARD_MAX_CONDITION_BYTES).optional(),
    })
    .refine((c) => c.maxBytes === undefined || c.maxBytes >= (c.minBytes ?? 1), {
      path: ["maxBytes"],
      message: "maxBytes must be greater than or equal to minBytes",
    }),
  z.object({
    kind: z.literal("json.schema"),
    schema: ModelFreeSchemaNodeSchema,
    maxBytes: z.number().int().nonnegative().max(HARD_MAX_CONDITION_BYTES).optional(),
  }),
  z.object({
    kind: z.literal("document.translation"),
    lang: z.string().regex(/^[a-z]{2}$/i, "expected a two-letter ISO 639-1 language code"),
    minPages: z.number().int().min(1),
    maxUntranslatedSegments: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("code.review"),
    minCoveragePct: z.number().int().min(1).max(100).optional(),
    maxCriticalIssues: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("data-extraction"),
    requiredFields: z.array(z.string().min(1)).min(1),
    minPartialRatio: z.number().min(0).max(1).optional(),
  }),
  z.object({
    kind: z.literal("json-schema-delivery"),
    schema: DeliverySchemaNodeSchema,
    recordArray: z.string().min(1).optional(),
    minItems: z.number().int().min(1).optional(),
    strict: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("security-audit-report"),
    requiredSections: z.array(z.string().min(1)).min(1).optional(),
    minFindings: z.number().int().nonnegative().optional(),
    maxCriticalIssues: z.number().int().nonnegative().optional(),
    expectedCommit: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
    requireVerifiedCommit: z.boolean().optional(),
  }),
  z
    .object({
      kind: z.literal("sql-analytics-result"),
      requiredColumns: z.array(z.string().min(1)).min(1),
      minRows: z.number().int().nonnegative().optional(),
      maxRows: z.number().int().nonnegative().optional(),
      keyColumns: z.array(z.string().min(1)).optional(),
      maxNullRatio: z.number().min(0).max(1).optional(),
      minTimestamp: z.string().datetime().optional(),
      maxTimestamp: z.string().datetime().optional(),
    })
    .refine((c) => c.maxRows === undefined || (c.minRows ?? 0) <= c.maxRows, {
      path: ["maxRows"],
      message: "minRows must not exceed maxRows",
    }),
  z.object({
    kind: z.literal("web-scrape-completeness"),
    requestedUrls: z.array(z.string().min(1)).min(1),
    minTextLength: z.number().int().nonnegative().optional(),
    detectBlockPages: z.boolean().optional(),
  }),
  z
    .object({
      kind: z.literal("media-asset-delivery"),
      allowedFormats: z.array(MediaFormatSchema).min(1).optional(),
      minWidth: z.number().int().positive().optional(),
      minHeight: z.number().int().positive().optional(),
      minBytes: z.number().int().nonnegative().optional(),
      maxBytes: z.number().int().nonnegative().optional(),
    })
    .refine((c) => c.minBytes === undefined || c.maxBytes === undefined || c.minBytes <= c.maxBytes, {
      path: ["maxBytes"],
      message: "minBytes must not exceed maxBytes",
    }),
  z.object({
    kind: z.literal("api-sla-response"),
    contentType: z.string().min(1).optional(),
    mustBeNonEmpty: z.boolean().optional(),
    forbiddenPatterns: z.array(z.string().min(1)).optional(),
    requiredJsonPaths: z.array(z.string().min(1)).optional(),
    maxLatencyMs: z.number().nonnegative().optional(),
  }),
  z
    .object({
      kind: z.literal("summarization-quality"),
      minWords: z.number().int().min(1).optional(),
      maxWords: z.number().int().min(1),
      targetLanguage: z.string().regex(/^[a-z]{2}$/i, "expected a two-letter ISO 639-1 language code"),
      requireCitations: z.boolean().optional(),
      minCoverageScore: z.number().min(0).max(1).optional(),
    })
    .refine((c) => (c.minWords ?? 1) <= c.maxWords, {
      path: ["maxWords"],
      message: "minWords must not exceed maxWords",
    }),
]);

export type Mode = z.infer<typeof ModeSchema>;
export type PactState = z.infer<typeof PactStateSchema>;
export type Transition = z.infer<typeof TransitionSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type Silence = z.infer<typeof SilenceSchema>;
export type PactwrightExtra = z.infer<typeof PactwrightExtraSchema>;
export type PactTerms = z.infer<typeof PactTermsSchema>;
export type VerdictAttestation = z.infer<typeof VerdictAttestationSchema>;
export type UsageVoucher = z.infer<typeof UsageVoucherSchema>;
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;
export type LeafInput = z.infer<typeof LeafInputSchema>;
export type Certificate = z.infer<typeof CertificateSchema>;
export type VerifierCondition = z.infer<typeof VerifierConditionSchema>;
