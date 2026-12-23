/**
 * Builds and validates Stellar ManageData operations / unsigned transactions
 * publishing a seller's `deliveryKey` on-chain (ADR-019 / V-14).
 */
import type { xdr } from "@stellar/stellar-base";
import {
  Account,
  BASE_FEE,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
} from "@stellar/stellar-base";

/**
 * Exact Stellar account data-entry key name read by `services/verifier/src/chain-terms.ts`.
 */
export const DELIVERY_KEY_DATA_NAME = "pactwright.delivery_key";

export type DeliveryKeyValidationCode =
  | "invalid_seller_address"
  | "invalid_delivery_key"
  | "invalid_sequence"
  | "invalid_network_passphrase"
  | "invalid_fee"
  | "invalid_timeout";

export class DeliveryKeyPublishError extends Error {
  readonly code: DeliveryKeyValidationCode;

  constructor(code: DeliveryKeyValidationCode, message: string) {
    super(message);
    this.name = "DeliveryKeyPublishError";
    this.code = code;
  }
}

export interface PublishDeliveryKeyOperationOptions {
  /** Seller's Stellar account public key (`G...`). */
  sellerAddress: string;
  /** Seller's 32-byte ed25519 delivery public key (raw 32-byte Uint8Array/Buffer or 64-char hex string). */
  deliveryKey: Uint8Array | string;
}

export interface PublishDeliveryKeyOperationResult {
  operation: xdr.Operation;
  /** Base64-encoded ManageData operation XDR. */
  operationXdr: string;
  dataName: typeof DELIVERY_KEY_DATA_NAME;
  deliveryKeyHex: string;
  deliveryKeyBytes: Buffer;
  sellerAddress: string;
}

export interface PublishDeliveryKeyTransactionOptions extends PublishDeliveryKeyOperationOptions {
  /** Current account sequence number (unsigned decimal integer). */
  sequence: string | number | bigint;
  /** Stellar network passphrase (e.g. `PASSPHRASES.testnet`). */
  networkPassphrase: string;
  /** Base fee in stroops. Default: `BASE_FEE` ("100"). */
  fee?: string;
  /** Transaction timeout in seconds. Default: 300. */
  timeoutSeconds?: number;
}

export interface PublishDeliveryKeyTransactionResult {
  transaction: Transaction;
  /** Unsigned transaction envelope XDR (base64). */
  xdr: string;
  /** Base64-encoded ManageData operation XDR. */
  operationXdr: string;
  dataName: typeof DELIVERY_KEY_DATA_NAME;
  deliveryKeyHex: string;
  deliveryKeyBytes: Buffer;
  sellerAddress: string;
  networkPassphrase: string;
}

const HEX_64 = /^[0-9a-fA-F]{64}$/;
const UINT_DECIMAL = /^\d+$/;

/** Validates the seller's Stellar `G...` account address. */
export function validateSellerAccountAddress(sellerAddress: string): string {
  if (typeof sellerAddress !== "string" || !StrKey.isValidEd25519PublicKey(sellerAddress)) {
    throw new DeliveryKeyPublishError(
      "invalid_seller_address",
      "sellerAddress must be a valid Stellar Ed25519 public key (G...)",
    );
  }
  return sellerAddress;
}

/** Validates and normalizes a 32-byte delivery public key (raw bytes or 64-char hex). */
export function normalizeDeliveryKey(deliveryKey: Uint8Array | string): { bytes: Buffer; hex: string } {
  let bytes: Buffer;
  if (deliveryKey instanceof Uint8Array) {
    if (deliveryKey.length !== 32) {
      throw new DeliveryKeyPublishError(
        "invalid_delivery_key",
        `deliveryKey must be exactly 32 bytes, got ${deliveryKey.length}`,
      );
    }
    bytes = Buffer.from(deliveryKey);
  } else if (typeof deliveryKey === "string") {
    const stripped = deliveryKey.startsWith("0x") || deliveryKey.startsWith("0X")
      ? deliveryKey.slice(2)
      : deliveryKey;
    if (!HEX_64.test(stripped)) {
      throw new DeliveryKeyPublishError(
        "invalid_delivery_key",
        "deliveryKey hex string must be exactly 64 hexadecimal characters (32 bytes)",
      );
    }
    bytes = Buffer.from(stripped, "hex");
  } else {
    throw new DeliveryKeyPublishError(
      "invalid_delivery_key",
      "deliveryKey must be a 32-byte Uint8Array or 64-character hex string",
    );
  }

  if (bytes.every((b) => b === 0)) {
    throw new DeliveryKeyPublishError(
      "invalid_delivery_key",
      "deliveryKey must not be all-zero bytes",
    );
  }

  return { bytes, hex: bytes.toString("hex") };
}

/**
 * Builds the Stellar `ManageData` operation binding `pactwright.delivery_key` to the
 * seller's 32-byte delivery public key.
 */
export function buildPublishDeliveryKeyOperation(
  options: PublishDeliveryKeyOperationOptions,
): PublishDeliveryKeyOperationResult {
  if (!options) {
    throw new DeliveryKeyPublishError("invalid_seller_address", "options are required");
  }
  const sellerAddress = validateSellerAccountAddress(options.sellerAddress);
  const { bytes, hex } = normalizeDeliveryKey(options.deliveryKey);

  const operation = Operation.manageData({
    name: DELIVERY_KEY_DATA_NAME,
    value: bytes,
    source: sellerAddress,
  });

  return {
    operation,
    operationXdr: operation.toXDR("base64"),
    dataName: DELIVERY_KEY_DATA_NAME,
    deliveryKeyHex: hex,
    deliveryKeyBytes: bytes,
    sellerAddress,
  };
}

/**
 * Builds an unsigned Stellar transaction containing the `ManageData` operation for
 * `pactwright.delivery_key`. The seller signs and submits the returned XDR.
 */
export function buildPublishDeliveryKeyTransaction(
  options: PublishDeliveryKeyTransactionOptions,
): PublishDeliveryKeyTransactionResult {
  const opResult = buildPublishDeliveryKeyOperation(options);

  const seqStr =
    typeof options.sequence === "bigint"
      ? options.sequence.toString()
      : typeof options.sequence === "number"
        ? Number.isSafeInteger(options.sequence) && options.sequence >= 0
          ? String(options.sequence)
          : ""
        : typeof options.sequence === "string"
          ? options.sequence.trim()
          : "";

  if (!seqStr || !UINT_DECIMAL.test(seqStr)) {
    throw new DeliveryKeyPublishError(
      "invalid_sequence",
      "sequence must be a non-negative integer string, number, or bigint",
    );
  }

  if (typeof options.networkPassphrase !== "string" || options.networkPassphrase.trim().length === 0) {
    throw new DeliveryKeyPublishError(
      "invalid_network_passphrase",
      "networkPassphrase must be a non-empty string",
    );
  }

  const fee = options.fee ?? BASE_FEE;
  if (typeof fee !== "string" || !UINT_DECIMAL.test(fee) || BigInt(fee) <= 0n) {
    throw new DeliveryKeyPublishError("invalid_fee", "fee must be a positive integer string in stroops");
  }

  const timeoutSeconds = options.timeoutSeconds ?? 300;
  if (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 0) {
    throw new DeliveryKeyPublishError("invalid_timeout", "timeoutSeconds must be a non-negative integer");
  }

  const account = new Account(opResult.sellerAddress, seqStr);
  const transaction = new TransactionBuilder(account, {
    fee,
    networkPassphrase: options.networkPassphrase,
  })
    .addOperation(opResult.operation)
    .setTimeout(timeoutSeconds)
    .build();

  return {
    transaction,
    xdr: transaction.toXDR(),
    operationXdr: opResult.operationXdr,
    dataName: DELIVERY_KEY_DATA_NAME,
    deliveryKeyHex: opResult.deliveryKeyHex,
    deliveryKeyBytes: opResult.deliveryKeyBytes,
    sellerAddress: opResult.sellerAddress,
    networkPassphrase: options.networkPassphrase,
  };
}
