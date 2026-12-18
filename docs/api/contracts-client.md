# `@pactwright-kit/contracts-client` API

Generated from `packages/contracts-client/src/index.ts` by `pnpm docs:api`. Internal modules are not included.

### `Client`

- Kind: class
- Signature: `export interface Client`

_No doc comment._

### `Config`

- Kind: interface
- Signature: `export interface Config`

_No doc comment._

### `contract`

- Kind: value

_No doc comment._

### `Errors`

- Kind: value
- Signature: `{ 1: { message: string; }; 2: { message: string; }; 3: { message: string; }; 4: { message: string; }; 5: { message: string; }; 6: { message: string; }; 7: { message: string; }; 8: { message: string; }; 9: { message: string; }; ... 5 more ...; 15: { ...; }; }`

_No doc comment._

### `Metering`

- Kind: type
- Signature: `export type Metering = {tag: "None", values: void} \| {tag: "Units", values: readonly [MeterTerms]};`

Whether a pact is metered. A contract enum rather than `Option<MeterTerms>`, which the
SDK cannot convert inside a `#[contracttype]` struct.

### `MeterTerms`

- Kind: interface
- Signature: `export interface MeterTerms`

Present only on metered pacts. Metered pacts never take a verdict (invariant 8).

### `OpenParams`

- Kind: interface
- Signature: `export interface OpenParams`

Arguments of `open`, bundled in one struct.

### `Pact`

- Kind: interface
- Signature: `export interface Pact`

_No doc comment._

### `PactState`

- Kind: enum
- Signature: `export enum PactState`

Lifecycle state. Terminal states are `Settled` and `Released` (invariant 1).

### `ReleaseReason`

- Kind: enum
- Signature: `export enum ReleaseReason`

_No doc comment._

### `rpc`

- Kind: value

_No doc comment._

### `Silence`

- Kind: enum
- Signature: `export enum Silence`

What happens if no verdict arrives by `verdict_deadline`. Agreed at open (ADR-011).

### `Verdict`

- Kind: enum
- Signature: `export enum Verdict`

_No doc comment._

### `VerdictAttestation`

- Kind: interface
- Signature: `export interface VerdictAttestation`

Compact, Soroban-verifiable form of a Witness verdict-v1 envelope (ADR-003).
