import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { DELIVERY_HEADER, signDelivery } from "../src/delivery.ts";
import {
  verifyDeliveryReceipt,
  verifyOutgoingDeliveryReceipt,
} from "../src/verify-delivery.ts";

const SEED_HEX = "05".repeat(32);
const SIGNER = Keypair.fromRawEd25519Seed(Buffer.from(SEED_HEX, "hex"));
const PUBKEY_HEX = SIGNER.rawPublicKey().toString("hex");
const PACT_ID = "01".repeat(32);

describe("verifyOutgoingDeliveryReceipt (#248)", () => {
  it("verifies a valid outgoing header against test-vectors/delivery_receipt.json", () => {
    const vectorPath = resolve(
      import.meta.dirname,
      "../../core/test/vectors/pactwright/delivery_receipt.json",
    );
    const vector = JSON.parse(readFileSync(vectorPath, "utf8")) as {
      cases: Array<{
        input: { pact_id: string; body_utf8: string; body_sha256: string };
        signer_seed: string;
        signer_public_key: string;
        signature: string;
      }>;
    };
    const c = vector.cases[0]!;
    const sigBase64 = Buffer.from(c.signature, "hex").toString("base64");
    const header = `sha256=${c.input.body_sha256}; sig=${sigBase64}`;

    const result = verifyOutgoingDeliveryReceipt({
      header,
      pactId: c.input.pact_id,
      body: Buffer.from(c.input.body_utf8, "utf8"),
      deliveryKey: c.signer_public_key,
    });

    expect(result).toEqual({
      valid: true,
      pactId: c.input.pact_id,
      bodySha256: c.input.body_sha256,
      signature: sigBase64,
    });

    // Ensure signDelivery produces an identical header that also verifies.
    const signed = signDelivery(c.input.pact_id, Buffer.from(c.input.body_utf8, "utf8"), c.signer_seed);
    expect(signed).toBe(header);
    expect(verifyDeliveryReceipt({ header: signed, pactId: c.input.pact_id, body: c.input.body_utf8, deliveryKey: c.signer_public_key })).toEqual(result);
  });

  it("supports Headers object, case-insensitive header maps, raw key bytes, and Stellar G... keys", () => {
    const body = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
    const header = signDelivery(PACT_ID, body, SEED_HEX);

    const webHeaders = new Headers({ [DELIVERY_HEADER.toLowerCase()]: header });
    expect(
      verifyOutgoingDeliveryReceipt({
        headers: webHeaders,
        pactId: PACT_ID,
        body,
        deliveryKey: SIGNER.publicKey(),
      }).valid,
    ).toBe(true);

    expect(
      verifyOutgoingDeliveryReceipt({
        headers: { "x-pactwright-delivery": [header] },
        pactId: `0x${PACT_ID.toUpperCase()}`,
        body,
        deliveryKey: new Uint8Array(SIGNER.rawPublicKey()),
      }).valid,
    ).toBe(true);

    const emptyBody = new Uint8Array(0);
    const emptyHeader = signDelivery(PACT_ID, emptyBody, SEED_HEX);
    expect(
      verifyOutgoingDeliveryReceipt({
        header: emptyHeader,
        pactId: PACT_ID,
        body: emptyBody,
        deliveryKey: `0x${PUBKEY_HEX}`,
      }).valid,
    ).toBe(true);
  });

  it("fails with signature_mismatch on a single-byte modification to response body", () => {
    const body = Buffer.from('{"translated":"ola mundo"}', "utf8");
    const header = signDelivery(PACT_ID, body, SEED_HEX);

    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x01;

    const result = verifyOutgoingDeliveryReceipt({
      header,
      pactId: PACT_ID,
      body: tampered,
      deliveryKey: PUBKEY_HEX,
    });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe("signature_mismatch");
    }
  });

  it("fails with signature_mismatch for wrong deliveryKey, wrong pactId, or altered signature", () => {
    const body = Buffer.from("hello world", "utf8");
    const header = signDelivery(PACT_ID, body, SEED_HEX);
    const otherKey = Keypair.random().rawPublicKey().toString("hex");

    const wrongKeyRes = verifyOutgoingDeliveryReceipt({
      header,
      pactId: PACT_ID,
      body,
      deliveryKey: otherKey,
    });
    expect(wrongKeyRes.valid).toBe(false);
    if (!wrongKeyRes.valid) expect(wrongKeyRes.reason).toBe("signature_mismatch");

    const wrongPactRes = verifyOutgoingDeliveryReceipt({
      header,
      pactId: "02".repeat(32),
      body,
      deliveryKey: PUBKEY_HEX,
    });
    expect(wrongPactRes.valid).toBe(false);
    if (!wrongPactRes.valid) expect(wrongPactRes.reason).toBe("signature_mismatch");

    // Flip one byte in the signature while keeping bodySha256 intact.
    const [hashPart, sigPart] = header.split("; ");
    const sigBytes = Buffer.from(sigPart!.replace(/^sig=/, ""), "base64");
    sigBytes[0] = sigBytes[0]! ^ 0xff;
    const tamperedHeader = `${hashPart}; sig=${sigBytes.toString("base64")}`;

    const badSigRes = verifyOutgoingDeliveryReceipt({
      header: tamperedHeader,
      pactId: PACT_ID,
      body,
      deliveryKey: PUBKEY_HEX,
    });
    expect(badSigRes.valid).toBe(false);
    if (!badSigRes.valid) expect(badSigRes.reason).toBe("signature_mismatch");
  });

  it("fails closed with missing_header when header is absent or blank", () => {
    const body = Buffer.from("payload", "utf8");
    for (const input of [
      { pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { header: "", pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { header: "   ", pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { headers: new Headers(), pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { headers: { "content-type": "application/json" }, pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { headers: { [DELIVERY_HEADER]: "   " }, pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
    ]) {
      const res = verifyOutgoingDeliveryReceipt(input);
      expect(res.valid).toBe(false);
      if (!res.valid) expect(res.reason).toBe("missing_header");
    }
  });

  it("fails closed with bad_format for malformed headers, signatures, pactIds, or deliveryKeys", () => {
    const body = Buffer.from("payload", "utf8");
    const validHeader = signDelivery(PACT_ID, body, SEED_HEX);

    const malformedCases = [
      { header: "not-a-receipt", pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { header: "sha256=deadbeef; sig=AAAA", pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      { header: `${validHeader}; extra=1`, pactId: PACT_ID, body, deliveryKey: PUBKEY_HEX },
      {
        header: `sha256=${"aa".repeat(32)}; sig=${Buffer.from("short").toString("base64")}`,
        pactId: PACT_ID,
        body,
        deliveryKey: PUBKEY_HEX,
      },
      { header: validHeader, pactId: "not-hex", body, deliveryKey: PUBKEY_HEX },
      { header: validHeader, pactId: PACT_ID, body, deliveryKey: "not-a-key" },
      { header: validHeader, pactId: PACT_ID, body, deliveryKey: "" },
      { header: validHeader, pactId: PACT_ID, body, deliveryKey: new Uint8Array(16) },
    ];

    for (const input of malformedCases) {
      const res = verifyOutgoingDeliveryReceipt(input);
      expect(res.valid).toBe(false);
      if (!res.valid) expect(res.reason).toBe("bad_format");
    }
  });
});
