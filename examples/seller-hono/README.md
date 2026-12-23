# seller-hono example

Runnable Hono seller example using `@pactwright-kit/seller` (issue #238). It shows the 402 payment
negotiation, payment settling before content is served, signed `X-Pactwright-Delivery` receipts,
the verifier non-delivery challenge webhook, and settlement hook wiring with `createSettleHook()`.

## Prerequisites

1. Stellar testnet account for the seller with a funded USDC trustline.
2. Seller delivery key (32-byte hex ed25519 seed).

## Configuration

```bash
STELLAR_NETWORK=testnet
SELLER_ADDRESS=G...
SELLER_DELIVERY_KEY=<64-hex-seed>
VERIFIER_PUBLIC_KEY=<64-hex>
VERIFIER_URL=https://verifier.pactwright.dev
USDC_SAC_ID=CBIELTK6...
FACILITATOR_URL=https://facilitator.pactwright.dev
```

## Endpoints

- `GET /health`: returns the seller identity.
- `GET /translate?to=es&text=Hello`: 402 with `accepts[].extra.pactwright` when unpaid, or 200 with
  translated JSON and `X-Pactwright-Delivery` after settlement.
- `POST /webhooks/verifier/challenge`: answers non-delivery challenges from the stored delivery ledger.
- `POST /webhooks/settle`: auto-settle hook wiring through `createSettleHook()` and `handleAutoSettle()`.

## Tests

```bash
pnpm --filter @pactwright-kit/example-seller-hono test
```

Set `ACCENSA_INDEXER_URL` and `ACCENSA_PRIVATE_KEY_HEX` to report settlements to Accensa; without them the `/webhooks/settle` route still settles but reports nothing.
