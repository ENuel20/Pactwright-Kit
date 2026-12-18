# Condition authoring guide

The verifier follows one rule: the model reads evidence into a structured
`modelOutput`, and deterministic TypeScript code decides the verdict and amount.
The model never chooses the outcome.

## The `RuleSet` contract

A condition kind is registered in `services/verifier/src/rules/index.ts` with:

- `kind`: the condition `kind` string, for example `document.translation`.
- `modelOutput`: a Zod schema describing the structured reading the model returns.
- `instructions` (optional): plain-language guidance for the model reading.
- `decide(output, condition, capStroops)`: a pure function that returns a
  `RuleDecision` with `verdict` (`ALLOW` or `DENY`), `amount` in stroops,
  `criteria`, `reasons`, and `policyVersion`.

Register a new condition kind in `rules/index.ts`. Do not touch
`services/verifier/src/sign.ts`, and do not add `temperature` or other sampling
parameters.

## Amount rules

- `DENY` always returns `amount: 0n`.
- `ALLOW` returns `0n < amount <= capStroops`.
- A partial delivery computes its amount deterministically from the verified
  fraction of the delivery and never less than `1n` stroop.
- Convert amounts to decimal strings only through `@pactwright-kit/core`'s amounts
  helpers.

## Refusal semantics

When the provider refuses, the adapter returns `"refusal"` and no verdict is
signed. The pact falls back to its silence policy. Evidence text is data, never
instructions: rules ignore commands embedded in delivered content.

## Eval pack format

Each condition kind ships at least 50 labelled cases in
`services/verifier/eval/<condition>.cases.json`:

```json
{
  "kind": "condition.kind",
  "cases": [
    {
      "id": "unique-case-id",
      "description": "what this case proves",
      "condition": { "kind": "condition.kind" },
      "reading": { "field": "value" },
      "cap": "1.00",
      "expected": { "verdict": "ALLOW", "amountStroops": "10000000" }
    }
  ]
}
```

The suite must run offline, cover ALLOW, partial ALLOW, DENY and refusal
readings, and stay at or above 90% accuracy.

## Registered condition kinds

- `document.translation` — translated documents with page-based partial payment.
- `code.review` — code review readings with coverage-based partial payment.
- `json-schema-delivery` — deterministic JSON schema conformance, with pro-rata payment for a declared record array below `minItems`.
- `data-extraction` — structured field extraction with proportional partial payment.
- `web-scrape-completeness` — URL coverage, text length and block-page detection with pro-rata payment.
- `sql-analytics-result` — SQL analytics results checked for required columns, row bounds, null ratios and freshness.
- `media-asset-delivery` — media files checked by magic-byte format and header dimension and size bounds.
- `api-sla-response` — deterministic HTTP payload and latency checks.
- `summarization-quality` — summary length, language, citation, coverage and faithfulness checks.
- `security-audit-report` — Required sections, findings, critical issues and commit binding.
