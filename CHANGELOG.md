# Changelog — pactwright-kit

All notable changes to this project are documented here. Versioning follows SemVer;
pre-1.0 minor versions may contain breaking changes.

## [Unreleased]
- **Breaking (`@pactwright-kit/core`):** `pactId(contract, buyer, seller, nonce, conditionHash)` commits to the contract address: the `pact` contract for escrow, the USDC SAC for exact-refund (`pactBindingContract`). Fixes audit finding H-02 (ADR-027). Agent, seller paywall, verifier and `@pactwright-kit/testing` updated; vectors re-pinned.

## [0.2.0] - 2026-12-04
Installable from the GitHub release tarballs (K-22); not on npm (K-17). Thirteen packages: the eleven `@pactwright-kit/*` (now including `ai-tools`, `testing` and the verifier library) and the two vendored ones.

- Every Kit package, the CLI's `--version`, the MCP server's reported version and `create-pactwright-seller`'s tarball URLs move to 0.2.0 together; a test fails if one is left behind.
- Agent: `certificate()` read from `facilitatorUrl`, or from `https://studio.pactwright.dev` (which does not resolve) when it was unset, so it never reached Studio. It now reads from the new `studioUrl` option, then `STUDIO_URL`, then the hosted testnet Studio (K-08, kit#140).
- CLI: `pactwright pact` defaults to the hosted testnet Studio and documents `STUDIO_URL` in `--help` (K-12, kit#140, by @Purv-Kabaria).
- Seller: an exact-refund settlement names its pact (`pactId`, `nonce`, `conditionHash` in `extra.pactwright` sent to `settle`), so the facilitator can record it and Studio can show it (ADR-026, K-30).
- `@pactwright-kit/ai-tools`: the buyer tools for the Vercel AI SDK, LangChain.js and the OpenAI Agents SDK, with an `approveSpend` hook (K-29).
- `@pactwright-kit/testing`: an in-memory network (balances, a checking facilitator, a model of the escrow contract, the real verifier) for testing sellers and agents; the verifier now ships as a library (`@pactwright-kit/verifier`) (K-28).
- Seller: a facilitator that throws is answered with a 402 (payment rejected) or a 502 that says whether the buyer was charged, instead of a 500 (K-25).
- `pactwright canary`: one complete testnet pact (buy, receipt, evidence, verdict, sweep) reported to Studio. Fixed on the way: `buy()` left the seller's delivery key out of the pact terms, so the verifier denied every verdict, and `pactwright demo` sent an empty verifier key (K-27).
- `pactwright demo` and a hosted demo seller (`services/demo-seller`): one real testnet purchase, with the receipt checked (K-24).
- Seller: a delivery ledger and a non-delivery challenge endpoint (`challengeHandler`, `challengeHandlerHono`); the verifier reads it from the seller's `pactwright.challenge_url` account entry and denies only on an explicit `delivered: false` (ADR-025, K-23).
- Agent and MCP: `agent.pact()` / `pactwright_get_pact` read a pact from the chain, and `agent.dispute()` / `pactwright_dispute` file a dispute milestone; the verifier client now speaks the verifier's real protocol (evidence fields, milestone, stroops, 202/409/422 as stated errors) (K-26).
- Verifier: three conditions decided without a model, `file.sha256`, `json.schema` and `http.ok` (V-16).
- `pnpm pack:release` packs every package as an installable tarball, and `create-pactwright-seller` depends on the release tarballs by URL, so a scaffolded project installs without npm or a Kit checkout (K-22).
- `create-pactwright-seller`: scaffolds an Express seller with one pact-protected route (K-21). `@pactwright-kit/accensa-sdk`'s vendored wrapper now builds JavaScript, so a seller starts under plain Node.
- `pactwright envelope <reference | url | file>`: loads a verdict envelope and reports every check on its own line, with `--expect-verifier` and `--expect-pact` (K-20, kit#158).
- OpenSSF Scorecard workflow and badge; CODEOWNERS uses org teams; branch-protection and Dependabot policy documented (F-06, F-07).
- Project scaffold (structure, data models, stubs). See `ROADMAP.md`.
