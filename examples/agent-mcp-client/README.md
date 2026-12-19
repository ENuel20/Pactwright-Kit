# agent-mcp-client example

Runnable MCP client example demonstrating how an agent connects to `@pactwright-kit/mcp`, discovers buyer tools, enforces a client-side budget guard, executes a safe purchase, and handles refused `get_pact` / `dispute` responses without crashing.

## What This Example Demonstrates

1. **In-memory MCP transport**: Connects `@modelcontextprotocol/sdk`'s `Client` directly to `createServer()` from `@pactwright-kit/mcp` via `InMemoryTransport.createLinkedPair()` with deterministic shutdown in `finally`.
2. **Automated tool discovery**: Lists tools via `client.listTools()` and verifies all five Pactwright buyer tools (`pactwright_find_sellers`, `pactwright_buy`, `pactwright_get_pact`, `pactwright_dispute`, `pactwright_get_certificate`) are available before proceeding.
3. **Fail-closed budget check**: Validates `maxBudget` and the selected seller's `price` before calling `pactwright_buy`. Invalid or over-budget listings are rejected without invoking `pactwright_buy`.
4. **Graceful error handling**: `safeGetPact` and `safeDisputePact` parse structured MCP `isError: true` responses and return `{ ok: false, error }` instead of throwing unhandled exceptions.

## Running the Offline Test Suite

Zero external network calls are made:

```bash
pnpm --filter @pactwright-kit/example-agent-mcp-client test
```

## Using in Your Own Agent Runtime

```ts
import { runMcpClientFlow } from "@pactwright-kit/example-agent-mcp-client";

const result = await runMcpClientFlow({
  agent, // Pactwright instance created with createPactwright(...)
  query: "translate",
  maxBudget: "1.00",
  condition: { kind: "document.translation", lang: "es", minPages: 1 },
  idempotencyKey: "order-001",
});
```
