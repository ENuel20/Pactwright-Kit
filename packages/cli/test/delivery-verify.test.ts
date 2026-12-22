/**
 * Issue #262: `pactwright delivery-verify`.
 * Verifies X-Pactwright-Delivery ed25519 signatures over exact raw file bytes.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { deliveryMessage } from "@pactwright-kit/core";
import { deliveryVerify, verifyDeliveryBytes } from "../src/index.ts";

const PACT_ID = "ab".repeat(32);

function signBody(keypair: Keypair, pactId: string, body: Uint8Array) {
  const bodyBuf = Buffer.from(body);
  const bodySha256 = createHash("sha256").update(bodyBuf).digest("hex");
  const digest = deliveryMessage(pactId, bodySha256);
  const sigBase64 = keypair.sign(Buffer.from(digest)).toString("base64");
  const sigHex = keypair.sign(Buffer.from(digest)).toString("hex");
  const header = `sha256=${bodySha256}; sig=${sigBase64}`;
  return { bodySha256, sigBase64, sigHex, header };
}

async function run(args: string[], over: Parameters<typeof deliveryVerify>[1] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = undefined;
  await deliveryVerify(args, { log: (m) => out.push(m), error: (m) => err.push(m), ...over });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return { out: out.join("\n"), err: err.join("\n"), code };
}

const tempDirs: string[] = [];
function writeTempFile(name: string, bytes: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), "pw-delivery-verify-"));
  tempDirs.push(dir);
  const filePath = join(dir, name);
  writeFileSync(filePath, bytes);
  return filePath;
}

afterEach(() => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("pactwright delivery-verify (#262)", () => {
  const sellerKey = Keypair.random();
  const sellerKeyHex = sellerKey.rawPublicKey().toString("hex");

  it("verifies a valid signature on a saved response file", async () => {
    const body = Buffer.from('{"translation":"Hola mundo"}', "utf8");
    const file = writeTempFile("response.json", body);
    const { sigBase64, bodySha256 } = signBody(sellerKey, PACT_ID, body);

    const res = await run([
      "--pact-id", PACT_ID,
      "--delivery-key", sellerKeyHex,
      "--signature", sigBase64,
      "--body", file,
    ]);

    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(res.out).toContain("Delivery signature verified");
    expect(res.out).toContain(bodySha256);
    expect(res.out).toContain(`Bytes:       ${body.length}`);
  });

  it("verifies an empty (0-byte) file cleanly", async () => {
    const empty = new Uint8Array(0);
    const file = writeTempFile("empty.bin", empty);
    const { sigBase64, bodySha256 } = signBody(sellerKey, PACT_ID, empty);

    const res = await run([
      "--pact-id", PACT_ID,
      "--delivery-key", sellerKeyHex,
      "--signature", sigBase64,
      "--body", file,
      "--json",
    ]);

    expect(res.code).toBe(0);
    expect(res.err).toBe("");
    expect(JSON.parse(res.out)).toEqual({
      valid: true,
      pactId: PACT_ID,
      bodySha256,
      bytes: 0,
    });
  });

  it("preserves exact binary fidelity for non-UTF-8 payloads", async () => {
    // Bytes that would be corrupted with U+FFFD if decoded as UTF-8
    const binary = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0x81, 0xc0, 0xc1, 0xf5, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const file = writeTempFile("payload.bin", binary);
    const { sigHex, bodySha256 } = signBody(sellerKey, PACT_ID, binary);

    const res = await run([
      "--pact-id", PACT_ID,
      "--delivery-key", sellerKey.publicKey(),
      "--signature", sigHex,
      "--body", file,
      "--json",
    ]);

    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.out);
    expect(parsed.valid).toBe(true);
    expect(parsed.bodySha256).toBe(bodySha256);
    expect(parsed.bytes).toBe(binary.length);
  });

  it("accepts a full X-Pactwright-Delivery header and rejects a mismatched header sha256", async () => {
    const body = Buffer.from("hello delivery", "utf8");
    const { header, sigBase64 } = signBody(sellerKey, PACT_ID, body);

    const ok = await run(
      ["--pact-id", PACT_ID, "--delivery-key", sellerKeyHex, "--signature", header, "--body", "body.bin"],
      { readFileImpl: () => body },
    );
    expect(ok.code).toBe(0);

    const badHeader = `sha256=${"0".repeat(64)}; sig=${sigBase64}`;
    const bad = await run(
      ["--pact-id", PACT_ID, "--delivery-key", sellerKeyHex, "--signature", badHeader, "--body", "body.bin"],
      { readFileImpl: () => body },
    );
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("does not match body sha256");
  });

  it("fails closed (exit 1) when body bytes are tampered with", async () => {
    const original = Buffer.from("pay me 10 USDC", "utf8");
    const tampered = Buffer.from("pay me 99 USDC", "utf8");
    const { sigBase64 } = signBody(sellerKey, PACT_ID, original);

    const res = await run(
      ["--pact-id", PACT_ID, "--delivery-key", sellerKeyHex, "--signature", sigBase64, "--body", "resp.txt"],
      { readFileImpl: () => tampered },
    );

    expect(res.code).toBe(1);
    expect(res.err).toContain("Delivery verification failed");
  });

  it("fails closed (exit 1) on wrong delivery key or wrong pact ID", async () => {
    const body = Buffer.from("exact payload", "utf8");
    const { sigBase64 } = signBody(sellerKey, PACT_ID, body);
    const otherKey = Keypair.random().rawPublicKey().toString("hex");

    const wrongKey = await run(
      ["--pact-id", PACT_ID, "--delivery-key", otherKey, "--signature", sigBase64, "--body", "resp.txt", "--json"],
      { readFileImpl: () => body },
    );
    expect(wrongKey.code).toBe(1);
    expect(JSON.parse(wrongKey.out).valid).toBe(false);

    const wrongPact = await run(
      ["--pact-id", "cd".repeat(32), "--delivery-key", sellerKeyHex, "--signature", sigBase64, "--body", "resp.txt"],
      { readFileImpl: () => body },
    );
    expect(wrongPact.code).toBe(1);
    expect(wrongPact.err).toContain("verification failed");
  });

  it("fails closed (exit 1) when body file cannot be read", async () => {
    const body = Buffer.from("x", "utf8");
    const { sigBase64 } = signBody(sellerKey, PACT_ID, body);

    const res = await run([
      "--pact-id", PACT_ID,
      "--delivery-key", sellerKeyHex,
      "--signature", sigBase64,
      "--body", "/does/not/exist/response.bin",
    ]);

    expect(res.code).toBe(1);
    expect(res.err).toContain("Could not read body file");
  });

  it("fails closed (exit 2) on invalid flags, missing arguments, bad pact-id, bad key, or bad signature", async () => {
    const body = Buffer.from("abc", "utf8");
    const { sigBase64 } = signBody(sellerKey, PACT_ID, body);

    expect((await run([])).code).toBe(2);
    expect((await run(["--pact-id", PACT_ID, "--json"])).code).toBe(2);
    expect((await run(["--pact-id", "not-hex", "--delivery-key", sellerKeyHex, "--signature", sigBase64, "--body", "b"])).code).toBe(2);
    expect((await run(["--pact-id", PACT_ID, "--delivery-key", "bad-key", "--signature", sigBase64, "--body", "b"])).code).toBe(2);
    expect((await run(["--pact-id", PACT_ID, "--delivery-key", sellerKeyHex, "--signature", "short-sig", "--body", "b"])).code).toBe(2);
    expect((await run(["--pact-id", PACT_ID, "--delivery-key", sellerKeyHex, "--signature", "sha256=" + "a".repeat(64), "--body", "b"])).code).toBe(2);
    expect((await run(["--unknown-flag"])).code).toBe(2);
    expect((await run(["--pact-id"])).code).toBe(2);

    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("pactwright delivery-verify");
  });

  it("verifyDeliveryBytes rejects invalid inputs directly", () => {
    const body = Buffer.from("direct", "utf8");
    expect(verifyDeliveryBytes({ pactId: "bad", deliveryKey: sellerKeyHex, signature: "AA==", body }).valid).toBe(false);
    expect(verifyDeliveryBytes({ pactId: PACT_ID, deliveryKey: "bad", signature: "AA==", body }).valid).toBe(false);
    expect(verifyDeliveryBytes({ pactId: PACT_ID, deliveryKey: sellerKeyHex, signature: "not-valid-base64!", body }).valid).toBe(false);
  });
});
