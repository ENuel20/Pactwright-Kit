import { describe, expect, it } from "vitest";
import { decideMediaAssetDelivery, inspectMedia } from "../../src/rules/media-asset-delivery.ts";

function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write("IHDR", 12); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
function jpeg(width: number, height: number): Buffer {
  const b = Buffer.alloc(20);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xc0; b.writeUInt16BE(17, 4); b[6] = 8;
  b.writeUInt16BE(height, 7); b.writeUInt16BE(width, 9);
  return b;
}
function webpVp8x(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0); b.write("WEBP", 8); b.write("VP8X", 12); b.writeUInt32LE(10, 16);
  const w = width - 1, h = height - 1;
  b[24] = w & 0xff; b[25] = (w >> 8) & 0xff; b[26] = (w >> 16) & 0xff;
  b[27] = h & 0xff; b[28] = (h >> 8) & 0xff; b[29] = (h >> 16) & 0xff;
  return b;
}
function webpVp8l(width: number, height: number): Buffer {
  const b = Buffer.alloc(25);
  b.write("RIFF", 0); b.write("WEBP", 8); b.write("VP8L", 12); b.writeUInt32LE(5, 16);
  b[20] = 0x2f;
  const bits = (width - 1) | ((height - 1) << 14);
  b.writeUInt32LE(bits >>> 0, 21);
  return b;
}
function wav(): Buffer {
  const b = Buffer.alloc(20);
  b.write("RIFF", 0); b.write("WAVE", 8);
  return b;
}
const b64 = (b: Buffer) => b.toString("base64");
const cap = 10_000_000n;

describe("media-asset-delivery", () => {
  it("inspects PNG, JPEG, WebP and WAV magic bytes and dimensions", () => {
    expect(inspectMedia(png(640, 480))).toEqual({ format: "png", width: 640, height: 480 });
    expect(inspectMedia(jpeg(800, 600))).toEqual({ format: "jpeg", width: 800, height: 600 });
    expect(inspectMedia(webpVp8x(1024, 768))).toEqual({ format: "webp", width: 1024, height: 768 });
    expect(inspectMedia(webpVp8l(320, 240))).toEqual({ format: "webp", width: 320, height: 240 });
    expect(inspectMedia(wav())).toEqual({ format: "wav", width: null, height: null });
  });

  it("allows assets that satisfy format, dimension and byte bounds", () => {
    const d = decideMediaAssetDelivery({ base64: b64(png(640, 480)) }, { kind: "media-asset-delivery", allowedFormats: ["png"], minWidth: 640, minHeight: 480, minBytes: 30, maxBytes: 100 }, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("denies disallowed formats, small dimensions, size bounds and WAV without dimensions", () => {
    const cond = { kind: "media-asset-delivery", allowedFormats: ["png"], minWidth: 640, minHeight: 480, minBytes: 30, maxBytes: 100 };
    expect(decideMediaAssetDelivery({ base64: b64(jpeg(800, 600)) }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(320, 240)) }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(640, 480)) }, { ...cond, minBytes: 50 }, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(640, 480)) }, { ...cond, maxBytes: 10 }, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(wav()) }, { kind: "media-asset-delivery", allowedFormats: ["wav"], minWidth: 1 }, cap).verdict).toBe("DENY");
  });

  it("fails closed on invalid base64, unknown magic, truncated headers and invalid conditions", () => {
    const cond = { kind: "media-asset-delivery", allowedFormats: ["png"] };
    expect(decideMediaAssetDelivery({ base64: "not base64!" }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: "" }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(Buffer.from("hello world")) }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(640, 480).subarray(0, 12)) }, cond, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(640, 480)) }, { ...cond, allowedFormats: [] }, cap).verdict).toBe("DENY");
    expect(decideMediaAssetDelivery({ base64: b64(png(640, 480)) }, cond, 0n).verdict).toBe("DENY");
  });
});
