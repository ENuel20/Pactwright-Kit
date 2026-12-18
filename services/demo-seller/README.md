# Demo seller

A seller anyone can buy from on testnet, so you can watch one pact happen end to end without writing
code. It sells a one-line fortune for 0.01 testnet USDC in exact-refund mode (ROADMAP K-24).

```bash
pactwright demo --dry-run          # show the terms, pay nothing
pactwright demo --secret S…        # buy once with a testnet account that holds USDC
```

Everything it uses is the real thing:

- `POST /fortune` is behind the `pact` paywall. It answers `402` with the x402 terms, and serves only
  after the facilitator has verified and settled the payment.
- The answer carries an `X-Pactwright-Delivery` receipt, signed over the exact body.
- The condition is `json.schema`, which the verifier judges without a model (V-16).
- `POST /pactwright/challenge` answers non-delivery challenges (ADR-025).
- `GET /` describes the seller and the command to try it. `GET /health` answers `503` with the missing
  settings until it is configured.

## The hosted one

`https://pactwright-demo-seller.vercel.app` (Vercel project `pactwright-demo-seller`), paying testnet
account `GCS4R5R7SM33WXB34MUIVTVQB2ABDPZR4E7W64MTR7MFSY4GJNV26ZVS`, which publishes
`pactwright.challenge_url` so the verifier can challenge it. A facilitator refusal answers `502
{"error":"payment_not_processed"}`; nothing is settled before the facilitator verifies, so nobody is
charged.

## Running it

Locally: set the variables below, then `PORT=4100 pnpm --filter @pactwright-kit/demo-seller start`.

On Vercel, from this directory: `vercel link`, `pnpm run build:vercel`, `vercel deploy --prebuilt --prod`.

| Variable | What |
|---|---|
| `SELLER_ADDRESS` | The testnet account paid. It needs a USDC trustline. |
| `SELLER_DELIVERY_KEY` | 32-byte hex ed25519 seed that signs delivery receipts. |
| `VERIFIER_PUBLIC_KEY`, `VERIFIER_URL` | The verifier named in the terms. |
| `USDC_SAC_ID` | Testnet USDC's contract. |
| `FACILITATOR_URL` | The x402 facilitator that verifies and settles. |
| `FACILITATOR_API_KEY` | Sent to a facilitator that requires one (the hosted one does). |

The delivery ledger is in memory, so a cold start forgets which pacts it served. A challenge about a
forgotten pact answers `404`, which is no verdict, never a refund of something delivered.
