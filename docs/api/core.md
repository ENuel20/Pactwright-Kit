# `@pactwright-kit/core` API

Generated from `packages/core/src/index.ts` by `pnpm docs:api`. Internal modules are not included.

### `BazaarPactwrightField`

- Kind: type
- Signature: `export type BazaarPactwrightField = z.infer<typeof BazaarPactwrightSchema>;`

_No doc comment._

### `BazaarPactwrightSchema`

- Kind: value
- Signature: `ZodObject<{ mode: ZodEnum<{ "exact-refund": "exact-refund"; escrow: "escrow"; }>; verifier: ZodString; silence: ZodOptional<ZodEnum<{ refund: "refund"; pay: "pay"; }>>; refundWindowLedgers: ZodNumber; float: ZodOptional<...>; }, $strip>`

_No doc comment._

### `buildTree`

- Kind: function
- Signature: `export function buildTree(leaves: string[]): MerkleTree`

Builds the tree and a proof for every leaf. Leaf order is significant.

### `canonicalize`

- Kind: function
- Signature: `export function canonicalize(value: unknown): string`

JSON Canonicalization Scheme (RFC 8785).

### `Certificate`

- Kind: type
- Signature: `export type Certificate = z.infer<typeof CertificateSchema>;`

_No doc comment._

### `CertificateSchema`

- Kind: value
- Signature: `ZodObject<{ pactId: ZodString; transition: ZodEnum<{ paid: "paid"; settled: "settled"; released: "released"; refunded: "refunded"; }>; toSeller: ZodString; toBuyer: ZodString; ... 8 more ...; txs: ZodArray<...>; }, $strip>`

_No doc comment._

### `conditionHash`

- Kind: function
- Signature: `export function conditionHash(condition: Record<string, unknown>): string`

Witness `conditionHash()`: sha256 of canonical JSON.

### `createBazaarPactwrightField`

- Kind: function
- Signature: `export function createBazaarPactwrightField(input: BazaarPactwrightField): BazaarPactwrightField`

_No doc comment._

### `DecimalAmount`

- Kind: value
- Signature: `ZodString`

Decimal token amount as a string, up to 7 decimals (USDC SAC).

### `DELIVERY_DOMAIN`

- Kind: value
- Signature: `"pactwright-delivery-v1:"`

_No doc comment._

### `deliveryMessage`

- Kind: function
- Signature: `export function deliveryMessage(pactIdHex: string, bodySha256: string): Uint8Array`

_No doc comment._

### `DeliveryReceipt`

- Kind: type
- Signature: `export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;`

_No doc comment._

### `DeliveryReceiptSchema`

- Kind: value
- Signature: `ZodObject<{ pactId: ZodString; bodySha256: ZodString; signature: ZodString; }, $strip>`

Parsed `X-Pactwright-Delivery` header: `sha256=<body hash>; sig=<ed25519 base64>`.

### `fromStroops`

- Kind: function
- Signature: `export function fromStroops(stroops: bigint): string`

`12500000n` → `"1.25"`; trailing zeros trimmed, no exponent notation.

### `hashPair`

- Kind: function
- Signature: `export function hashPair(a: Buffer, b: Buffer): Buffer`

_No doc comment._

### `Hex64`

- Kind: value
- Signature: `ZodString`

_No doc comment._

### `Keypair`

- Kind: class

_No doc comment._

### `LeafInput`

- Kind: type
- Signature: `export type LeafInput = z.infer<typeof LeafInputSchema>;`

_No doc comment._

### `LeafInputSchema`

- Kind: value
- Signature: `ZodObject<{ transition: ZodString; toSellerStroops: ZodString; toBuyerStroops: ZodString; envelopeHash: ZodNullable<ZodString>; ledger: ZodNullable<...>; }, $strip>`

_No doc comment._

### `LedgerSeq`

- Kind: value
- Signature: `ZodNumber`

Ledger sequence (u32 on-chain).

### `loadNetworkConfig`

- Kind: function
- Signature: `export function loadNetworkConfig(env: NodeJS.ProcessEnv): NetworkConfig`

Reads `STELLAR_NETWORK`, `STELLAR_NETWORK_PASSPHRASE`, `STELLAR_RPC_URL`, `USDC_SAC_ID`,
`RECEIPT_ANCHOR_ID`, `FACILITATOR_URL` and optional `PACT_CONTRACT_ID`. Reports every
problem at once.

### `MerkleTree`

- Kind: interface
- Signature: `export interface MerkleTree`

_No doc comment._

### `Mode`

- Kind: type
- Signature: `export type Mode = z.infer<typeof ModeSchema>;`

_No doc comment._

### `ModeSchema`

- Kind: value
- Signature: `ZodEnum<{ "exact-refund": "exact-refund"; escrow: "escrow"; }>`

_No doc comment._

### `NetworkConfig`

- Kind: interface
- Signature: `export interface NetworkConfig`

_No doc comment._

### `NetworkConfigError`

- Kind: class
- Signature: `export class NetworkConfigError extends Error`

_No doc comment._

### `NetworkName`

- Kind: type
- Signature: `export type NetworkName = "testnet" \| "pubnet";`

_No doc comment._

### `nonceFromIdempotencyKey`

- Kind: function
- Signature: `export function nonceFromIdempotencyKey(idempotencyKey: string): bigint`

`u64_be(sha256(idempotencyKey)[0..8])`

### `notImplemented`

- Kind: function
- Signature: `export function notImplemented(task: string): never`

_No doc comment._

### `NotImplementedError`

- Kind: class
- Signature: `export class NotImplementedError extends Error`

Thrown by every scaffold stub. The message names the ROADMAP task that implements it.

### `pactBindingContract`

- Kind: function
- Signature: `export function pactBindingContract(mode: "escrow" \| "exact-refund", contracts: { pactContract?: string; token: string }): string`

The contract a pact's id commits to (ADR-027): the `pact` contract for escrow, the token for exact-refund.

### `pactId`

- Kind: function
- Signature: `export function pactId(contract: string, buyer: string, seller: string, nonce: bigint, conditionHash: string): string`

`sha256(xdr(contract) ‖ xdr(buyer) ‖ xdr(seller) ‖ nonce_u64_be ‖ conditionHash)`

`contract` binds the id to one deployment on one network (ADR-027, audit finding H-02): the
`pact` contract for escrow (M2), the USDC SAC the payment moves through for exact-refund (M0).
Use {@link pactBindingContract} to pick it.

### `PactState`

- Kind: type
- Signature: `export type PactState = z.infer<typeof PactStateSchema>;`

_No doc comment._

### `PactStateSchema`

- Kind: value
- Signature: `ZodEnum<{ paid: "paid"; settled: "settled"; released: "released"; refunded: "refunded"; funded: "funded"; allowed: "allowed"; denied: "denied"; }>`

_No doc comment._

### `PactTerms`

- Kind: type
- Signature: `export type PactTerms = z.infer<typeof PactTermsSchema>;`

_No doc comment._

### `PactTermsSchema`

- Kind: value
- Signature: `ZodObject<{ pactId: ZodString; mode: ZodEnum<{ "exact-refund": "exact-refund"; escrow: "escrow"; }>; buyer: ZodString; seller: ZodString; resourceUrl: ZodString; ... 11 more ...; refundWindowLedgers: ZodNumber; }, $strip>`

_No doc comment._

### `PactwrightExtra`

- Kind: type
- Signature: `export type PactwrightExtra = z.infer<typeof PactwrightExtraSchema>;`

_No doc comment._

### `PactwrightExtraSchema`

- Kind: value
- Signature: `ZodObject<{ version: ZodLiteral<2>; mode: ZodEnum<{ "exact-refund": "exact-refund"; escrow: "escrow"; }>; condition: ZodRecord<ZodString, ZodUnknown>; ... 9 more ...; meter: ZodOptional<...>; }, $strip>`

_No doc comment._

### `PASSPHRASES`

- Kind: value
- Signature: `Record<NetworkName, string>`

_No doc comment._

### `RECEIPT_DOMAIN`

- Kind: value
- Signature: `"pactwright-receipt-v1"`

_No doc comment._

### `receiptLeaf`

- Kind: function
- Signature: `export function receiptLeaf(input: ReceiptLeafInput): string`

_No doc comment._

### `ReceiptLeafInput`

- Kind: interface
- Signature: `export interface ReceiptLeafInput`

_No doc comment._

### `Silence`

- Kind: type
- Signature: `export type Silence = z.infer<typeof SilenceSchema>;`

_No doc comment._

### `SilenceSchema`

- Kind: value
- Signature: `ZodEnum<{ refund: "refund"; pay: "pay"; }>`

_No doc comment._

### `StellarAddress`

- Kind: value
- Signature: `ZodString`

G… account or C… contract address.

### `Stroops`

- Kind: value
- Signature: `ZodString`

Stroops (i128 on-chain) as a base-10 string.

### `toStroops`

- Kind: function
- Signature: `export function toStroops(decimal: string): bigint`

`"1.25"` → `12500000n`. Rejects negatives, more than 7 decimals and anything non-decimal.

### `Transition`

- Kind: type
- Signature: `export type Transition = z.infer<typeof TransitionSchema>;`

_No doc comment._

### `TRANSITION_CODE`

- Kind: value
- Signature: `{ readonly paid: 1; readonly settled: 2; readonly released: 3; readonly refunded: 4; }`

Numeric codes used on-chain and in receipt leaves.

### `TransitionSchema`

- Kind: value
- Signature: `ZodEnum<{ paid: "paid"; settled: "settled"; released: "released"; refunded: "refunded"; }>`

_No doc comment._

### `USAGE_DOMAIN`

- Kind: value
- Signature: `"pactwright-usage-v1:"`

_No doc comment._

### `usageMessage`

- Kind: function
- Signature: `export function usageMessage(voucher: UsageVoucher): Uint8Array`

_No doc comment._

### `UsageVoucher`

- Kind: type
- Signature: `export type UsageVoucher = z.infer<typeof UsageVoucherSchema>;`

_No doc comment._

### `UsageVoucherSchema`

- Kind: value
- Signature: `ZodObject<{ pactId: ZodString; units: ZodNumber; }, $strip>`

_No doc comment._

### `USDC_DECIMALS`

- Kind: value
- Signature: `7`

The only place decimal amounts and stroops are converted (ARCHITECTURE §7).
String-based and exact: no floating point anywhere.

### `Verdict`

- Kind: type
- Signature: `export type Verdict = z.infer<typeof VerdictSchema>;`

_No doc comment._

### `VERDICT_DOMAIN`

- Kind: value
- Signature: `"pactwright-verdict-v1:"`

_No doc comment._

### `VerdictAttestation`

- Kind: type
- Signature: `export type VerdictAttestation = z.infer<typeof VerdictAttestationSchema>;`

_No doc comment._

### `VerdictAttestationSchema`

- Kind: value
- Signature: `ZodObject<{ pactId: ZodString; conditionHash: ZodString; envelopeHash: ZodString; verdict: ZodEnum<{ ALLOW: "ALLOW"; DENY: "DENY"; }>; amount: ZodString; issuedLedger: ZodNumber; }, $strip>`

_No doc comment._

### `verdictAttestationScVal`

- Kind: function
- Signature: `export function verdictAttestationScVal(attestation: VerdictAttestation): xdr.ScVal`

A `VerdictAttestation` as the contract's `#[contracttype]` struct (a map with sorted keys).

### `verdictMessage`

- Kind: function
- Signature: `export function verdictMessage(attestation: VerdictAttestation): Uint8Array`

_No doc comment._

### `VerdictSchema`

- Kind: value
- Signature: `ZodEnum<{ ALLOW: "ALLOW"; DENY: "DENY"; }>`

_No doc comment._

### `verifyProof`

- Kind: function
- Signature: `export function verifyProof(leaf: string, proof: string[], root: string): boolean`

Offline equivalent of `ReceiptAnchor.verify_receipt`. Malformed input returns false.
