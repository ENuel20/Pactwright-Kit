import { describe, expect, it } from "vitest";
import { Keypair, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-base";
import { PASSPHRASES } from "@pactwright-kit/core";
import {
  DELIVERY_KEY_DATA_NAME,
  DeliveryKeyPublishError,
  buildPublishDeliveryKeyOperation,
  buildPublishDeliveryKeyTransaction,
  normalizeDeliveryKey,
} from "../src/publish-delivery-key.ts";

const SELLER = Keypair.random().publicKey();
const DELIVERY_KP = Keypair.random();
const DELIVERY_BYTES = DELIVERY_KP.rawPublicKey();
const DELIVERY_HEX = DELIVERY_BYTES.toString("hex");

describe("publish-delivery-key (#250)", () => {
  it("matches the exact data-entry key name read by the verifier", () => {
    expect(DELIVERY_KEY_DATA_NAME).toBe("pactwright.delivery_key");
  });

  it("builds a ManageData operation XDR decodable offline from raw bytes or hex", () => {
    const fromBytes = buildPublishDeliveryKeyOperation({
      sellerAddress: SELLER,
      deliveryKey: DELIVERY_BYTES,
    });
    expect(fromBytes.dataName).toBe("pactwright.delivery_key");
    expect(fromBytes.deliveryKeyHex).toBe(DELIVERY_HEX);
    expect(fromBytes.deliveryKeyBytes.equals(DELIVERY_BYTES)).toBe(true);

    const decoded = xdr.Operation.fromXDR(fromBytes.operationXdr, "base64");
    expect(decoded.body().switch()).toBe(xdr.OperationType.manageData());
    const manageData = decoded.body().manageDataOp();
    expect(manageData.dataName().toString("utf8")).toBe("pactwright.delivery_key");
    const rawValue = manageData.dataValue();
    expect(rawValue).toBeDefined();
    expect(Buffer.from(rawValue!).equals(DELIVERY_BYTES)).toBe(true);
    expect(StrKey.encodeEd25519PublicKey(decoded.sourceAccount()!.ed25519())).toBe(SELLER);

    // 0x-prefixed uppercase hex normalizes to the identical operation XDR
    const fromHex = buildPublishDeliveryKeyOperation({
      sellerAddress: SELLER,
      deliveryKey: `0x${DELIVERY_HEX.toUpperCase()}`,
    });
    expect(fromHex.operationXdr).toBe(fromBytes.operationXdr);
    expect(fromHex.deliveryKeyHex).toBe(DELIVERY_HEX);
  });

  it("builds an unsigned ManageData transaction XDR decodable offline without live RPC", () => {
    const built = buildPublishDeliveryKeyTransaction({
      sellerAddress: SELLER,
      deliveryKey: DELIVERY_HEX,
      sequence: "1000",
      networkPassphrase: PASSPHRASES.testnet,
    });

    expect(built.dataName).toBe("pactwright.delivery_key");
    expect(built.deliveryKeyHex).toBe(DELIVERY_HEX);

    const tx = TransactionBuilder.fromXDR(built.xdr, PASSPHRASES.testnet);
    expect(tx).toBeInstanceOf(Transaction);
    if (!(tx instanceof Transaction)) {
      throw new Error("expected Transaction");
    }
    expect(tx.signatures).toHaveLength(0);
    expect(tx.source).toBe(SELLER);
    expect(tx.sequence).toBe("1001");
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0]!;
    expect(op.type).toBe("manageData");
    if (op.type === "manageData") {
      expect(op.name).toBe("pactwright.delivery_key");
      expect(Buffer.from(op.value!).equals(DELIVERY_BYTES)).toBe(true);
      expect(op.source).toBe(SELLER);
    }
  });

  it("throws typed DeliveryKeyPublishError on invalid seller address", () => {
    const invalidAddresses = [
      "",
      "not-a-key",
      Keypair.random().secret(),
      "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    ];
    for (const badSeller of invalidAddresses) {
      try {
        buildPublishDeliveryKeyOperation({ sellerAddress: badSeller, deliveryKey: DELIVERY_BYTES });
        expect.fail(`Expected invalid_seller_address for ${badSeller}`);
      } catch (err) {
        expect(err).toBeInstanceOf(DeliveryKeyPublishError);
        expect((err as DeliveryKeyPublishError).code).toBe("invalid_seller_address");
      }
    }
  });

  it("throws typed DeliveryKeyPublishError on invalid 32-byte delivery key length or format", () => {
    const invalidKeys: Array<Uint8Array | string> = [
      new Uint8Array(0),
      new Uint8Array(31).fill(1),
      new Uint8Array(33).fill(1),
      new Uint8Array(32).fill(0),
      "",
      "aa".repeat(31),
      "aa".repeat(33),
      "zz".repeat(32),
      "00".repeat(32),
    ];
    for (const badKey of invalidKeys) {
      try {
        normalizeDeliveryKey(badKey);
        expect.fail("Expected invalid_delivery_key");
      } catch (err) {
        expect(err).toBeInstanceOf(DeliveryKeyPublishError);
        expect((err as DeliveryKeyPublishError).code).toBe("invalid_delivery_key");
      }
    }
  });

  it("fails closed on invalid sequence, network passphrase, fee, or timeout", () => {
    expect(() =>
      buildPublishDeliveryKeyTransaction({
        sellerAddress: SELLER,
        deliveryKey: DELIVERY_HEX,
        sequence: "-5",
        networkPassphrase: PASSPHRASES.testnet,
      }),
    ).toThrow(DeliveryKeyPublishError);

    expect(() =>
      buildPublishDeliveryKeyTransaction({
        sellerAddress: SELLER,
        deliveryKey: DELIVERY_HEX,
        sequence: "10",
        networkPassphrase: "   ",
      }),
    ).toThrow(DeliveryKeyPublishError);

    expect(() =>
      buildPublishDeliveryKeyTransaction({
        sellerAddress: SELLER,
        deliveryKey: DELIVERY_HEX,
        sequence: "10",
        networkPassphrase: PASSPHRASES.testnet,
        fee: "0",
      }),
    ).toThrow(DeliveryKeyPublishError);

    expect(() =>
      buildPublishDeliveryKeyTransaction({
        sellerAddress: SELLER,
        deliveryKey: DELIVERY_HEX,
        sequence: "10",
        networkPassphrase: PASSPHRASES.testnet,
        timeoutSeconds: -1,
      }),
    ).toThrow(DeliveryKeyPublishError);
  });
});
