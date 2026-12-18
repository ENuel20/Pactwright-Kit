# Multi-Mode Seller Example (`M0 + M2 + Metered`)

Reference Express server demonstrating all three Pactwright payment modes side by side in one application:

| Route | Mode | Trust Model | Price | Verification Policy |
|---|---|---|---|---|
| `GET /m0/ping` | **M0 (`exact-refund`)** | **Seller-cooperative** (direct payment; seller refunds via `RefundVault` on DENY) | `0.05 USDC` | Below `verify.minAmount` (`0.10 USDC`) -> **receipt-only**, no verifier call |
| `POST /m2/translate` | **M2 (`escrow`)** | **Escrowed** (funds locked in `pact` contract until verdict or deadline) | `0.50 USDC` | At/above `verify.minAmount` (`0.10 USDC`) -> **verifier-eligible** |
| `POST /metered/stream` | **Metered (`escrow` + `meter`)** | **Escrowed** (capped escrow closed against highest buyer-signed usage voucher) | `2.00 USDC` cap (`0.10 USDC / minute`) | Buyer streams signed usage vouchers to `/metered/stream/voucher`, seller closes at `/metered/stream/close` |

> **Important (ARCHITECTURE_ESSENTIALS §3):**
> - **M0 (`exact-refund`) is seller-cooperative**: payment settles directly to the seller, and buyer recourse relies on the seller's `RefundVault` / reputation.
> - **M2 (`escrow`) and Metered (`escrow` + `meter`) are escrowed**: funds are held in the on-chain `pact` contract until the verifier issues a verdict or deadlines elapse.

## Running offline tests

```bash
pnpm --filter @pactwright-kit/example-seller-multi-mode test
```

## Running locally

Configure `.env` (including `SELLER_ADDRESS`, `SELLER_DELIVERY_KEY`, `VERIFIER_PUBLIC_KEY`, `VERIFIER_URL`, `USDC_SAC_ID`, `PACT_CONTRACT_ID`, and `FACILITATOR_URL`), then run:

```bash
pnpm --filter @pactwright-kit/example-seller-multi-mode start
```
