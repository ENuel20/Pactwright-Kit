# `@pactwright-kit/agent` API

Generated from `packages/agent/src/index.ts` by `pnpm docs:api`. Internal modules are not included.

### `AwaitOptions`

- Kind: interface

_No doc comment._

### `awaitPact`

- Kind: function

_No doc comment._

### `buy`

- Kind: function

_No doc comment._

### `BuyOptions`

- Kind: interface

_No doc comment._

### `CertificateOptions`

- Kind: interface

_No doc comment._

### `createAgentAccount`

- Kind: function

_No doc comment._

### `CreateAgentOptions`

- Kind: interface

_No doc comment._

### `CreateAgentResult`

- Kind: interface

_No doc comment._

### `createPactwright`

- Kind: function

_No doc comment._

### `deriveNonce`

- Kind: function

_No doc comment._

### `dispute`

- Kind: function

_No doc comment._

### `DisputeInput`

- Kind: interface

_No doc comment._

### `DisputeResult`

- Kind: interface

_No doc comment._

### `find`

- Kind: function

Discovery → reputation ranking. ROADMAP K-08.

### `getCertificate`

- Kind: function

_No doc comment._

### `MeterLoop`

- Kind: interface

_No doc comment._

### `MeterLoopOptions`

- Kind: interface

_No doc comment._

### `NONCE_HEADER`

- Kind: value

The u64 nonce in the buyer's `pact_id`, so the seller can derive the same id.

### `OnChainState`

- Kind: type

_No doc comment._

### `Pact`

- Kind: interface

_No doc comment._

### `PactChainReader`

- Kind: interface

_No doc comment._

### `PactClientScheme`

- Kind: class

Client side of the `pact` scheme: a buyer-signed `pact.open`.

### `PactStatus`

- Kind: type

_No doc comment._

### `Pactwright`

- Kind: interface

_No doc comment._

### `PactwrightConfig`

- Kind: interface

_No doc comment._

### `PaymentProvider`

- Kind: interface

Builds the x402 payment headers: a signed USDC transfer (M0) or a signed `pact.open` (M2) that
a facilitator can verify and settle on-chain. The default is `x402Payment` with the agent's wallet.

### `PaymentRequest`

- Kind: interface

What a payment provider is asked to pay.

### `RawPact`

- Kind: interface

The contract's `Pact`, reduced to what a buyer needs. Amounts in stroops.

### `readPact`

- Kind: function

_No doc comment._

### `releaseNow`

- Kind: function

The contract's release rule (ROADMAP XC-18 vectors), judged at `ledger`. Conservative: the deadline
comparisons are strict, as on-chain, against the latest closed ledger, so "not yet" may be one ledger
early but "now" is never wrong.

### `rpcPactReader`

- Kind: function

Reads the configured `pact` contract over Soroban RPC.

### `SignedUsageVoucher`

- Kind: interface

_No doc comment._

### `SmartAccountAgent`

- Kind: class

_No doc comment._

### `SmartAccountPolicy`

- Kind: interface

_No doc comment._

### `SpendAuthorization`

- Kind: interface

_No doc comment._

### `startMeterLoop`

- Kind: function

_No doc comment._

### `topUp`

- Kind: function

_No doc comment._

### `TopUpOptions`

- Kind: interface

_No doc comment._

### `walletSigner`

- Kind: function

A Kit wallet as an x402 Stellar client signer (SEP-43 `signAuthEntry`).

### `x402Payment`

- Kind: function

The built-in payment provider: signs the x402 payment the seller asked for with the agent's
wallet. `exact` for M0, `pact` for M2.
