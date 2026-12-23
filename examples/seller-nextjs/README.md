# seller-nextjs example

Runnable Next.js-style Route Handler example using `@pactwright-kit/seller` (ROADMAP K-15 / issue #232).
It shows 402 negotiation (`accepts[].extra.pactwright`), verifies the payment through the facilitator,
serves a translated payload, and attaches an `X-Pactwright-Delivery` receipt signed over the exact
response body bytes.

## Prerequisites

1. Stellar testnet account for the seller with a funded USDC trustline.
2. Seller delivery key (32-byte hex ed25519 seed).

## Configuration

Set the environment variables (for example in `.env.local`):

```bash
STELLAR_NETWORK=testnet
SELLER_ADDRESS=G...                      # Seller Stellar public address
SELLER_DELIVERY_KEY=<64-hex-seed>        # Ed25519 seed for delivery receipts
VERIFIER_PUBLIC_KEY=<64-hex>             # Verifier key named in terms
VERIFIER_URL=https://verifier.pactwright.dev
USDC_SAC_ID=CBIELTK6...
FACILITATOR_URL=https://facilitator.pactwright.dev
```

## Usage

`createRoute` returns a Fetch-style `(request: Request) => Promise<Response>` handler that can be
re-exported as `GET` from a Next.js App Router `route.ts`.

## Endpoints

- `GET /api/translate?to=es&text=Hello`: protected endpoint.
  - `402 Payment Required` with `accepts[].extra.pactwright` when unpaid.
  - `200 OK` with the translated JSON and `X-Pactwright-Delivery` after settlement.

## Tests

```bash
pnpm --filter @pactwright-kit/example-seller-nextjs test
```
