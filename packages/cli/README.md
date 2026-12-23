# @pactwright-kit/cli

Command-line client for Pactwright. Every command works offline unless it explicitly reads the chain or a URL.

## Commands

### `pactwright verify <envelope-ref | path-to-envelope.json>`

Verify a signed verdict envelope offline.

Flags:

- `--help`, `-h` — show help.

Exit codes: `0` verified, `1` verification failed, `2` usage error.

### `pactwright envelope <reference | sha256 | https-url | file>`

Load a verdict envelope from a 64-hex hash (`GET <VERIFIER_URL>/v1/envelopes/:sha256`), anchor reference, URL, or file and print the result of every check.

Flags:

- `--verifier-url <url>` — override `VERIFIER_URL` when fetching by `<sha256>`.
- `--expect-verifier <G… | hex>` — fail unless this key signed the envelope.
- `--expect-pact <pact id>` — fail unless the envelope is about this pact.
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` every check passed, `1` a check failed or the envelope could not be loaded, `2` bad usage or hash mismatch on `<sha256>`.

### `pactwright delivery-verify --pact-id <id> --delivery-key <key> --signature <sig> --body <file>`

Verify an `X-Pactwright-Delivery` ed25519 signature against the exact raw bytes of a saved response body.

Flags:

- `--pact-id <64-hex>` — pact identifier.
- `--delivery-key <64-hex | G…>` — seller ed25519 delivery public key.
- `--signature <base64 | hex | header>` — ed25519 signature or full `X-Pactwright-Delivery` header.
- `--body <file>` — path to saved response body (read as raw bytes).
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` valid signature, `1` verification failed or unreadable file, `2` bad usage.

### `pactwright sellers [query]`

Query Bazaar discovery and filter sellers by payment mode, maximum price, or verifier.

Flags:

- `--mode <M0|M2|exact-refund|escrow|metered>` — filter by payment mode.
- `--max-amount <usdc>` — maximum price in decimal USDC.
- `--verifier <64-hex | G…>` — filter by verifier public key.
- `--bazaar-url <url>` — override `BAZAAR_URL`.
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` success (including empty results), `1` discovery endpoint error, `2` bad usage.

### `pactwright meter-inspect <file>`

Inspect a JSON array or NDJSON stream of cumulative `UsageVoucher` entries for signatures, monotonicity, and cap compliance.

Flags:

- `--unit-price <usdc>` — price per unit in decimal USDC.
- `--cap <usdc>` — maximum escrow cap in decimal USDC.
- `--meter-key <64-hex | G…>` — meter signer ed25519 public key.
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` all vouchers valid and within cap, `1` invalid/non-monotonic vouchers or unreadable file, `2` voucher exceeds cap or bad usage.

### `pactwright pact <pact-id>`

Display terms, receipt, or certificate for a pact. A failed read reports `State: unknown` and exits `1`.

### `pactwright agent-create`

Create and fund an agent keypair with testnet USDC.

### `pactwright agent-topup`

Top up an existing agent keypair from a sponsor account.

### `pactwright budget-check <agent-address>`

Show an agent account's XLM fee reserve and USDC balance. Warns when the USDC balance is below `--warn-usdc`.

Flags:

- `--warn-usdc <amount>` — warn when the USDC balance is below this amount.
- `--network <testnet|pubnet>` — network to read (default: `STELLAR_NETWORK`, then `testnet`).
- `--horizon-url <url>` — Horizon URL (default: `HORIZON_URL`, then the network's Horizon).
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` balances read, `1` the account could not be read, `2` usage error.

### `pactwright demo`

Buy once from a pact-protected seller on testnet and check the receipt.

### `pactwright keygen`

Generate Stellar Ed25519 keypairs in StrKey (`G…`/`S…`) and raw 32-byte hex formats.

Flags:

- `--format <env|json>` — output format (default `env`).
- `--count <n>` — number of keypairs to generate, `1..10` (default `1`).
- `--out <path>` — write output to a file with mode `0600` instead of stdout.
- `--help`, `-h` — show help.

### `pactwright condition-validate <file>`

Validate a condition JSON file against verifier schemas and print its canonical JSON and 64-hex `condition_hash`.

### `pactwright receipt-verify <file | ->`

Verify a certificate JSON file (or `-` for stdin) offline against `CertificateSchema`, recompute the receipt leaf hash, and verify the sorted-pair Merkle proof when `status` is `anchored`. Enforces a 256 KiB input cap.

Flags:

- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

### `pactwright verifier-health [url]`

Probe a verifier deployment's `GET /health` endpoint, display uptime, verdict counters and error rate, and exit `2` if error rate strictly exceeds `--max-error-rate`.

Flags:

- `--max-error-rate <n>` — maximum allowed failure rate between `0` and `1` (default `0.05`).
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

### `pactwright doctor`

Check network config completeness, Soroban RPC `getHealth`, Verifier `GET /health`, and optional account USDC trustline readiness.

Flags:

- `--account <G...>` — optional Stellar public key to check for a USDC trustline.
- `--verifier-url <url>` — override `VERIFIER_URL`.
- `--horizon-url <url>` — override `STELLAR_HORIZON_URL`.
- `--json` — print a single JSON report to stdout.
- `--help`, `-h` — show help.

Exit codes: `0` all required checks passed, `1` one or more checks failed, `2` usage error.

Exit codes: `0` valid, `1` bad input, `2` invalid leaf or Merkle proof.

### `pactwright simulate-402 <url>`

Send a read-only unpaid HTTP request to `<url>`, verify HTTP `402`, validate `accepts[].extra.pactwright` against the v2 schema, and report mode (M0/M2/Metered), cap, deadlines, silence policy, verifier URL, and schema errors. Never signs or sends payments.

Flags:

- `--method`, `-X <METHOD>` — HTTP method (default: `GET`).
- `--header`, `-H <Name: Value>` — request header (repeatable).
- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

### `pactwright hash <nonce|pact-id|condition|delivery>`

Compute canonical Pactwright digests using `@pactwright-kit/core`.

Flags:

- `--json` — print a single JSON object to stdout.
- `--help`, `-h` — show help.

### `pactwright completions <bash|zsh|fish>`

Print a shell tab-completion script for `bash`, `zsh`, or `fish`, derived dynamically from the registered CLI commands.

### `pactwright amounts <to-stroops <decimal> | from-stroops <int>>`

Convert USDC amounts exactly through `core/amounts.ts`: `to-stroops 1.25` prints `12500000`. More than 7 decimals, scientific notation and non-integers exit `1`.

### `pactwright dispute --pact-id <id> --milestone dispute-<n> --evidence-file <file>`

Submit a post-delivery dispute to the verifier (`POST /v1/verdicts`). Options: `--delivery-receipt <receipt>`, `--verifier-url <url>` (or `VERIFIER_URL`), `--json`. The evidence file is JSON `{ "terms": ..., "evidence": [...] }`. An invalid milestone or any 4xx/5xx answer exits `1`.

### `pactwright pact-watch <pact-id>`

Poll the pact in Studio every `--interval-ms` (default 2000) for up to `--timeout-ms` (default 60000) and log each state change (`--json` prints NDJSON). Exits `0` on `Settled` or `Released`, `1` on timeout or after `--max-errors` (default 3) consecutive failed reads.

### `pactwright config-check <file> --profile seller|verifier|agent`

Validate a `.env` file offline: required keys, Stellar key formats, URLs and network consistency (a testnet RPC with `STELLAR_NETWORK=pubnet` is an error). Values are never printed. Exits `1` when any problem is found.

### `pactwright canary`

Buy, publish evidence, get a verdict and report it to Studio.

### `pactwright deadlines`

Convert human durations (for example `5m`, `1h`) into Stellar ledger deadline numbers (about 5 seconds per ledger) and check them against `max_pact_ledgers`.

Flags:

- `--current-ledger <n>` — current ledger number (required).
- `--verdict-window <duration>` — duration until `verdict_deadline`; positive integer with `s`, `m`, `h` or `d` suffix (required).
- `--settle-window <duration>` — duration until `settle_deadline`; must be longer than the verdict window (required).
- `--max-pact-ledgers <n>` — maximum allowed ledger span for the pact (optional).
- `--json` — print a single JSON object.
- `--help`, `-h` — show help.

Exit codes: `0` success, `2` invalid or missing input.

## Global options

- `--help`, `-h` — show help.
- `--version`, `-v` — print the version.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Command completed successfully |
| `1` | Command failed |
| `2` | Usage error or unknown command |

## Environment variables

- `VERIFIER_URL` — verifier base URL used by `verify` when no local file is given.
- `STUDIO_URL` — Studio base URL used by `pact` and `canary`.
- `STELLAR_RPC_URL` — Soroban RPC endpoint for on-chain reads.
- `PACT_CONTRACT_ID` — pact contract used for on-chain reads.
- `STELLAR_NETWORK` — `testnet` or `pubnet`.
- `HORIZON_URL` — Horizon endpoint used by `budget-check`.

## Examples

```sh
pactwright envelope "verdict-v1 sha256=<64 hex> uri=https://verifier.example/v1/envelopes/<64 hex>"
pactwright verify envelope.json
pactwright pact <pact-id>
pactwright deadlines --current-ledger 1000 --verdict-window 5m --settle-window 1h --json
pactwright --version
```
