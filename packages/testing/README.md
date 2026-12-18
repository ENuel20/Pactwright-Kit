# @pactwright-kit/testing

```bash
npm install @pactwright-kit/testing
```

Test your seller or your agent against a whole Pactwright network that lives in memory. There are no keys,
no testnet and no waiting; each test gets its own network.

```ts
import { Hono } from "hono";
import { pactHono } from "@pactwright-kit/seller";
import { createTestNetwork } from "@pactwright-kit/testing";

const net = createTestNetwork();

// Your seller, with config and keys from the network.
const seller = net.seller();
const app = new Hono();
app.use("/answer", pactHono(myRoute, seller.config, seller.facilitator));
app.post("/answer", (c) => c.json({ answer: 42 }));
await net.mount("https://shop.test", app);

// A funded agent buys from it.
const { agent, address } = net.agent({ balance: "5" });
const offer = await net.offer("https://shop.test/answer");
const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "t1" });

net.balance(address);         // "4.75"
await net.verdict(bought);    // { verdict: "ALLOW", amount: "0.25", envelopeRef: "verdict-v1 sha256=…" }
```

## What is real and what is modelled

| Part | In the test network |
|---|---|
| Seller middleware, agent, verifier client | The real packages. |
| Verifier | The real one (`@pactwright-kit/verifier`): same app, same checks of the terms against the chain, same signer. Model-free conditions (`json.schema`, `file.sha256`, `http.ok`) are judged exactly as in production. |
| Facilitator | Checks every payment against the seller's own terms and the payer's balance before it settles. |
| USDC | Balances in memory. `net.balance(address)` returns them as decimal strings. |
| `pact` contract (escrow) | A model of its rules: open, `recordVerdict`, `settle`, `release`, strict deadlines, and a ledger clock you advance. The contract's own tests remain the authority. |
| Payments | A test-only payload the test facilitator accepts and no real facilitator does. |

A request to an origin nothing is mounted at throws, so a test never reaches the internet by accident.

## API

- `createTestNetwork({ model? })`: a new network. Pass a `model` (the verifier's `ModelAdapter`) to judge
  conditions that need one; without it, those get no verdict.
- `net.seller({ challengeUrl? })` returns `{ config, facilitator, address, deliveryKey }`. Pass `config` and
  `facilitator` to `pact()` or `pactHono()`. The delivery key is published to the network, as a real seller
  publishes it on its account.
- `net.agent({ balance?, maxSpend? })` returns `{ agent, address, keypair }`: a funded agent wired to the
  network. `agent.pact(id)` reads the modelled chain.
- `net.mount(origin, app)` serves a Hono app, an Express app (given a real local socket) or a fetch handler.
- `net.offer(url)` reads a paid route's 402 and returns `{ listing, condition, requirement }` for `buy`.
- `net.verdict(pact, { milestone? })` publishes the delivered body as evidence and asks the verifier. For
  escrow, the verdict is recorded on the modelled contract.
- `net.chain`: `advance(ledgers)`, `get(id)`, `settle(id, amount?)`, `release(id)`, `ledger`.
- `net.failNext({ kind })`: make the next facilitator call `reject`, refuse the seller (`unauthorized`), or
  be down during `verify-outage` or `settle-outage`.
- `net.settlements`, `net.evidence`, `net.fetch`, `net.close()` (closes Express sockets).

## Escrow in a test

```ts
const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "t2" });
await agent.pact(bought.terms.pactId);   // { state: "funded", release: { now: false, why: "…" } }

net.chain.advance(21);                   // past the verdict deadline, no verdict
net.chain.release(bought.terms.pactId);  // the cap goes back to the buyer
```
