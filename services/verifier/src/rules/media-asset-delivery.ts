/** `media-asset-delivery` rules: magic-byte format checks and header dimension/size bounds. */
import { z } from "zod";
import { decide as witnessDecide, type CriterionResult, type ReasonCode } from "@pactwright-kit/witness-core";
import type { RuleDecision, RuleSet } from "./types.ts";

export const MEDIA_ASSET_DELIVERY_POLICY_VERSION = "pactwright/media-asset-delivery@1";
const VERIFIER = "rules:media-asset-delivery@1";

const Format = z.enum(["png", "jpeg", "webp", "wav"]);
export type MediaFormat = z.infer<typeof Format>;

const modelOutput = z.object({
  base64: z.string(),
  notes: z.string().default(""),
});
export type MediaAssetDeliveryReading = z.infer<typeof modelOutput>;

const ConditionSchema = z.object({
  kind: z.literal("media-asset-delivery"),
  allowedFormats: z.array(Format).min(1).default(["png", "jpeg", "webp", "wav"]),
  minWidth: z.number().int().positive().optional(),
  minHeight: z.number().int().positive().optional(),
  minBytes: z.number().int().nonnegative().optional(),
  maxBytes: z.number().int().nonnegative().optional(),
}).refine((c) => c.minBytes === undefined || c.maxBytes === undefined || c.minBytes <= c.maxBytes, {
  message: "minBytes must not exceed maxBytes",
});

function criterion(id: string, pass: boolean, code: ReasonCode, reason: string): CriterionResult {
  return { id, verifier: VERIFIER, result: pass ? "PASS" : "FAIL", code: pass ? "OK" : code, reason, mandatory: true };
}

function u16be(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
}
function u16le(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
}
function ascii(b: Uint8Array, o: number, n: number): string {
  return String.fromCharCode(...b.slice(o, o + n));
}

export function inspectMedia(bytes: Uint8Array): { format: MediaFormat; width: number | null; height: number | null } | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG" && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { format: "png", width: ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0, height: ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let o = 2;
    while (o + 3 < bytes.length) {
      if (bytes[o] !== 0xff) { o++; continue; }
      const marker = bytes[o + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) break;
      const len = u16be(bytes, o + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xc2) {
        if (o + 9 > bytes.length) return null;
        return { format: "jpeg", height: u16be(bytes, o + 5), width: u16be(bytes, o + 7) };
      }
      o += 2 + len;
    }
    return null;
  }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8X" && bytes.length >= 30) {
      const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { format: "webp", width: w, height: h };
    }
    if (chunk === "VP8 " && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { format: "webp", width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      return { format: "webp", width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
    }
    return null;
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") {
    return { format: "wav", width: null, height: null };
  }
  return null;
}

function decodeStrictBase64(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input) || input.length % 4 !== 0) return null;
  const buf = Buffer.from(input, "base64");
  return buf.length > 0 ? buf : null;
}

export function decideMediaAssetDelivery(
  rawOutput: MediaAssetDeliveryReading,
  rawCondition: Record<string, unknown>,
  capStroops: bigint,
): RuleDecision {
  const pc = ConditionSchema.safeParse(rawCondition);
  const po = modelOutput.safeParse(rawOutput);
  if (!pc.success || !po.success || capStroops <= 0n) {
    const criteria = [criterion("condition", false, "CONDITION_MISMATCH", "condition or reading is invalid for media-asset-delivery")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: MEDIA_ASSET_DELIVERY_POLICY_VERSION };
  }
  const c = pc.data;
  const bytes = decodeStrictBase64(po.data.base64);
  if (!bytes) {
    const criteria = [criterion("valid_base64", false, "CONDITION_MISMATCH", "delivered asset is not valid non-empty base64")];
    return { verdict: "DENY", amount: 0n, criteria, reasons: ["CONDITION_MISMATCH"], policyVersion: MEDIA_ASSET_DELIVERY_POLICY_VERSION };
  }
  const criteria: CriterionResult[] = [
    criterion("size_min", c.minBytes === undefined || bytes.length >= c.minBytes, "ITEMS_MISMATCH", `${bytes.length} bytes; minimum ${c.minBytes ?? 0}`),
    criterion("size_max", c.maxBytes === undefined || bytes.length <= c.maxBytes, "ITEMS_MISMATCH", `${bytes.length} bytes; maximum ${c.maxBytes ?? "unbounded"}`),
  ];
  const info = inspectMedia(bytes);
  if (!info) {
    criteria.push(criterion("format", false, "TASK_NOT_VISIBLE", "magic bytes do not match a supported media format"));
  } else {
    criteria.push(criterion("format_allowed", c.allowedFormats.includes(info.format), "CONDITION_MISMATCH", `detected ${info.format}; allowed ${c.allowedFormats.join(", ")}`));
    if (c.minWidth !== undefined) {
      criteria.push(criterion("min_width", info.width !== null && info.width >= c.minWidth, "TASK_NOT_VISIBLE", info.width === null ? `${info.format} has no pixel width` : `width ${info.width}; minimum ${c.minWidth}`));
    }
    if (c.minHeight !== undefined) {
      criteria.push(criterion("min_height", info.height !== null && info.height >= c.minHeight, "TASK_NOT_VISIBLE", info.height === null ? `${info.format} has no pixel height` : `height ${info.height}; minimum ${c.minHeight}`));
    }
  }
  const witness = witnessDecide(criteria, undefined, { semanticThreshold: 0, semanticReviewFloor: 0, policyVersion: MEDIA_ASSET_DELIVERY_POLICY_VERSION });
  if (witness.decision !== "ALLOW") {
    return { verdict: "DENY", amount: 0n, criteria, reasons: witness.reasons, policyVersion: MEDIA_ASSET_DELIVERY_POLICY_VERSION };
  }
  return { verdict: "ALLOW", amount: capStroops, criteria, reasons: witness.reasons, policyVersion: MEDIA_ASSET_DELIVERY_POLICY_VERSION };
}

const instructions = [
  "The first evidence item is the delivered image or audio asset.",
  "Return its exact bytes as base64 in base64 without alteration and one short note.",
  "Do not report format or dimensions; code reads the magic bytes and headers.",
].join("\n");

export const mediaAssetDelivery: RuleSet<typeof modelOutput> = {
  kind: "media-asset-delivery",
  modelOutput,
  instructions,
  decide: decideMediaAssetDelivery,
};
