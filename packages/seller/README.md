# @pactwright-kit/seller

```bash
npm install @pactwright-kit/seller
```

Protect an x402 endpoint with one middleware call. ARCHITECTURE §6.3.

Planned dependency: `@pactwright-kit/accensa-sdk` (`createSettleHook`) — not yet on npm (ROADMAP F-14).

## When the facilitator fails

The paywall answers every facilitator failure itself; your handler never runs and nothing is served:

| What happened | Answer |
|---|---|
| The facilitator judged the payment invalid, or refused the settlement (4xx with a reason) | `402` with that reason |
| The facilitator refused *your* credentials (401/403): check `FACILITATOR_API_KEY` | `502 {"error":"payment_not_processed","charged":false}` |
| The facilitator could not be reached during verify | `502 {"error":"payment_not_processed","charged":false}` |
| The facilitator could not be reached during settle | `502 {"error":"settlement_unconfirmed","charged":"unknown"}`; the buyer can retry with the same payment, which settles at most once |
## Answering non-delivery challenges (ADR-025)

When a buyer asks for a verdict without a delivery receipt, the verifier asks you. `pact()` and
`pactHono()` record each paid request's outcome; mount the handler and publish where it lives:

```ts
import express from "express";
import { pact, challengeHandler } from "@pactwright-kit/seller";

app.get("/translate", pact(route), handler);
app.post("/pactwright/challenge", express.json(), challengeHandler());
```

```sh
stellar tx new manage-data --source seller \
  --data-name pactwright.challenge_url \
  --data-value "$(printf %s https://api.example.com/pactwright/challenge | xxd -p | tr -d '\n')"
```

It answers `200` with your signed receipt for a pact you delivered, `200 {"delivered": false}` for a
paid request you answered with a failure, and `404` for a pact it has no record of. Only the second
lets the verifier sign a DENY; a `404` means no verdict, so a restart that loses the record can never
refund something you delivered.

The default ledger is in memory and forgets on restart. Pass a durable one as `deliveryLedger` in
the seller config (`record` and `lookup`, sync or async). The verifier only calls `https` URLs on a
public host name, follows no redirects, and the URL must fit in a 64-byte account data entry.
