# @pactwright-kit/ai-tools

```bash
npm install @pactwright-kit/ai-tools
```

Pactwright's six buyer tools for the agent framework you already use. They are the tools the MCP
server (`@pactwright-kit/mcp`) serves, apart from its `pactwright_check_budget`, so they behave the same everywhere:

| Tool | Does |
|---|---|
| `pactwright_find_sellers` | Finds sellers for a query. |
| `pactwright_preview_offer` | Reads a seller's `402` offer without paying. |
| `pactwright_buy` | Buys under a frozen condition. **The only tool that spends money.** |
| `pactwright_get_pact` | Reads a pact: state, amounts, deadlines, and whether `release` would return money now. |
| `pactwright_dispute` | Asks the verifier for a fresh verdict inside the refund window. |
| `pactwright_get_certificate` | Fetches and checks a finished pact's certificate. |

Install the package and the framework you use; the frameworks are optional peer dependencies.

## Vercel AI SDK

```ts
import { generateText } from "ai";
import { pactwrightTools } from "@pactwright-kit/ai-tools/vercel-ai";

const result = await generateText({ model, tools: pactwrightTools(agent), prompt: "Buy a Spanish translation of …" });
```

## LangChain.js

```ts
import { pactwrightTools } from "@pactwright-kit/ai-tools/langchain";

const tools = pactwrightTools(agent); // StructuredTool[]; each answers JSON text
```

## OpenAI Agents SDK

```ts
import { Agent } from "@openai/agents";
import { pactwrightTools } from "@pactwright-kit/ai-tools/openai-agents";

const shopper = new Agent({ name: "shopper", instructions: "…", tools: pactwrightTools(agent) });
```

`agent` is a `Pactwright` from `@pactwright-kit/agent` (`createPactwright(...)`).

## Controlling spend

```ts
pactwrightTools(agent, {
  approveSpend: async ({ resourceUrl, price }) => price !== undefined && Number(price) <= 0.5,
  only: ["pactwright_buy", "pactwright_get_pact"],
});
```

`approveSpend` runs before every purchase. When it returns false, the tool answers
`{ "refused": true, … }` to the model and nothing is paid. The agent's own spending gate still applies
after it. `only` limits which tools the model sees.

One call to `pactwrightTools` shares one memory across its tools, so a pact bought in one tool call can
be read or disputed by id in the next. Errors reach the model as text (`{ "error": … }`, or an AI SDK tool
error), never as an invented result.

## Testing

`@pactwright-kit/testing` gives you a seller, a funded agent and the real verifier in memory. This package's
own tests drive each framework through it.
