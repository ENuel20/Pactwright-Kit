/**
 * Issue #257: `pactwright meter-inspect <file>`.
 * Verifies UsageVoucher signatures, monotonicity, cap compliance, and exact stroops/USDC math.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { usageMessage } from "@pactwright-kit/core";
import { startMeterLoop } from "@pactwright-kit/agent";
import { inspectVouchers, meterInspect, parseVoucherStream } from "../src/index.ts";

const PACT_ID = "12".repeat(32);

function makeSignedVoucher(keypair: Keypair, pactId: string, units: number) {
  const digest = usageMessage({ pactId, units });
  const signature = keypair.sign(Buffer.from(digest)).toString("base64");
  return { voucher: { pactId, units }, signature, digestHex: Buffer.from(digest).toString("hex") };
}

async function run(args: string[], over: Parameters<typeof meterInspect>[1] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = undefined;
  await meterInspect(args, { log: (m) => out.push(m), error: (m) => err.push(m), ...over });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return { out: out.join("\n"), err: err.join("\n"), code };
}

const tempDirs: string[] = [];
function writeTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pw-meter-inspect-"));
  tempDirs.push(dir);
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pactwright meter-inspect (#257)", () => {
  const meterKey = Keypair.random();
  const meterKeyHex = meterKey.rawPublicKey().toString("hex");

  it("verifies a valid JSON array of vouchers from startMeterLoop and computes exact BigInt totals", async () => {
    const loop = startMeterLoop(PACT_ID, "0.15", "1.00", { signerKeypair: meterKey });
    const v1 = await loop.tick(1);
    const v2 = await loop.tick(2); // cumulative 3 units -> 0.45 USDC -> 4500000 stroops
    loop.stop();

    const file = writeTempFile("vouchers.json", JSON.stringify([v1, v2]));
    const res = await run([file, "--unit-price", "0.15", "--cap", "1.00", "--meter-key", meterKey.publicKey()]);

    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("2 valid / 2 total");
    expect(res.out).toContain("3 units");
    expect(res.out).toContain("0.45 USDC (4500000 stroops)");
    expect(res.out).toContain("0.55 USDC (5500000 stroops)");
  });

  it("reads NDJSON streams and flat voucher entries with 64-hex meter key and --json output", async () => {
    const v1 = makeSignedVoucher(meterKey, PACT_ID, 2);
    const v2 = makeSignedVoucher(meterKey, PACT_ID, 5);
    const flatV2 = { pactId: v2.voucher.pactId, units: v2.voucher.units, signature: v2.signature };
    const ndjson = `${JSON.stringify(v1)}\n\n${JSON.stringify(flatV2)}\n`;

    const res = await run(
      ["stream.ndjson", "--unit-price", "0.0000001", "--cap", "0.000001", "--meter-key", meterKeyHex, "--json"],
      { readFileImpl: () => ndjson },
    );

    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    const parsed = JSON.parse(res.out);
    expect(parsed).toMatchObject({
      ok: true,
      capExceeded: false,
      totalEntries: 2,
      validCount: 2,
      invalidCount: 0,
      totalOwedStroops: "5",
      totalOwedUsdc: "0.0000005",
      capStroops: "10",
      refundDueStroops: "5",
      refundDueUsdc: "0.0000005",
      issues: [],
    });
    expect(parsed.highestValid).toMatchObject({ index: 1, units: 5, pactId: PACT_ID });
  });

  it("flags a voucher exceeding --cap explicitly with exit code 2", async () => {
    const v1 = makeSignedVoucher(meterKey, PACT_ID, 2); // 0.50 USDC (within 0.75 cap)
    const v2 = makeSignedVoucher(meterKey, PACT_ID, 4); // 1.00 USDC (exceeds 0.75 cap)

    const res = await run(
      ["overcap.json", "--unit-price", "0.25", "--cap", "0.75", "--meter-key", meterKeyHex, "--json"],
      { readFileImpl: () => JSON.stringify([v1, v2]) },
    );

    expect(res.code).toBe(2);
    const parsed = JSON.parse(res.out);
    expect(parsed.ok).toBe(false);
    expect(parsed.capExceeded).toBe(true);
    expect(parsed.highestValid.units).toBe(2);
    expect(parsed.totalOwedUsdc).toBe("0.5");
    expect(parsed.refundDueUsdc).toBe("0.25");
    expect(parsed.issues).toEqual([
      expect.objectContaining({ index: 1, code: "cap_exceeded", units: 4 }),
    ]);
  });

  it("flags non-monotonic / out-of-order entries with exit code 1", async () => {
    const v1 = makeSignedVoucher(meterKey, PACT_ID, 3);
    const v2 = makeSignedVoucher(meterKey, PACT_ID, 2);
    const v3 = makeSignedVoucher(meterKey, PACT_ID, 3);

    const res = await run(
      ["nonmono.json", "--unit-price", "0.10", "--cap", "1.00", "--meter-key", meterKeyHex],
      { readFileImpl: () => JSON.stringify([v1, v2, v3]) },
    );

    expect(res.code).toBe(1);
    expect(res.err).toContain("non_monotonic");
    expect(res.out).toContain("1 valid / 3 total (2 invalid)");
  });

  it("flags invalid signatures, wrong meter key, mismatched pact IDs, and malformed entries with exit 1", async () => {
    const otherKey = Keypair.random();
    const good = makeSignedVoucher(meterKey, PACT_ID, 1);
    const wrongSig = makeSignedVoucher(otherKey, PACT_ID, 2);
    const wrongPact = makeSignedVoucher(meterKey, "34".repeat(32), 3);
    const malformed = { voucher: { pactId: "short", units: -1 }, signature: "" };

    const res = await run(
      ["bad.json", "--unit-price", "0.10", "--cap", "1.00", "--meter-key", meterKeyHex, "--json"],
      { readFileImpl: () => JSON.stringify([good, wrongSig, wrongPact, malformed]) },
    );

    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.out);
    expect(parsed.ok).toBe(false);
    expect(parsed.validCount).toBe(1);
    expect(parsed.issues.map((i: { code: string }) => i.code)).toEqual([
      "invalid_signature",
      "pact_id_mismatch",
      "malformed_entry",
    ]);
  });

  it("fails closed (exit 1) on missing file, empty file, or malformed JSON/NDJSON", async () => {
    const missing = await run([
      "/does/not/exist/vouchers.json",
      "--unit-price", "0.10",
      "--cap", "1.00",
      "--meter-key", meterKeyHex,
    ]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("Could not read voucher file");

    const empty = await run(
      ["empty.json", "--unit-price", "0.10", "--cap", "1.00", "--meter-key", meterKeyHex],
      { readFileImpl: () => "   " },
    );
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("empty");

    const badJson = await run(
      ["bad.json", "--unit-price", "0.10", "--cap", "1.00", "--meter-key", meterKeyHex, "--json"],
      { readFileImpl: () => "[{broken" },
    );
    expect(badJson.code).toBe(1);
    expect(JSON.parse(badJson.out).ok).toBe(false);

    const badNdjson = await run(
      ["bad.ndjson", "--unit-price", "0.10", "--cap", "1.00", "--meter-key", meterKeyHex],
      { readFileImpl: () => '{"ok":1}\n{not json}' },
    );
    expect(badNdjson.code).toBe(1);
    expect(badNdjson.err).toContain("line 2");
  });

  it("fails closed (exit 2) on bad CLI arguments and prints help with exit 0", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["a.json", "b.json", "--unit-price", "0.1", "--cap", "1", "--meter-key", meterKeyHex])).code).toBe(2);
    expect((await run(["a.json"])).code).toBe(2);
    expect((await run(["a.json", "--unit-price", "0", "--cap", "1", "--meter-key", meterKeyHex])).code).toBe(2);
    expect((await run(["a.json", "--unit-price", "-1", "--cap", "1", "--meter-key", meterKeyHex])).code).toBe(2);
    expect((await run(["a.json", "--unit-price", "0.1", "--cap", "bad", "--meter-key", meterKeyHex])).code).toBe(2);
    expect((await run(["a.json", "--unit-price", "0.1", "--cap", "1", "--meter-key", "invalid"])).code).toBe(2);
    expect((await run(["a.json", "--unknown", "--json"])).code).toBe(2);
    expect((await run(["a.json", "--unit-price"])).code).toBe(2);

    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("pactwright meter-inspect");

    expect(parseVoucherStream("[]").ok).toBe(false);
    expect(() => inspectVouchers([], { unitPrice: "0.1", cap: "1", meterKey: "bad" })).toThrow();
  });
});
