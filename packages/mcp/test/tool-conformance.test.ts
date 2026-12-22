/**
 * Conformance guard for every tool the MCP server registers (ROADMAP K-19). It reads the tool list the way
 * a host does, over `tools/list`, and checks each tool it finds: no tool name is written here, so a tool
 * added later is held to the same rules without anyone editing this file.
 *
 * Hosts warn users from the four behaviour hints and the OpenAI and Anthropic directories reject a tool
 * where any is missing, so a hint left out, or given as anything but a boolean, fails here.
 */
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { Pactwright } from "@pactwright-kit/agent";
import { createServer, tools } from "../src/index.ts";

/** What a host reads for one tool. */
interface WireTool {
  name: unknown;
  description?: unknown;
  annotations?: Record<string, unknown>;
  inputSchema?: { type?: unknown; properties?: unknown; required?: unknown };
}

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
const NAME = /^pactwright(_[a-z0-9]+)+$/;

/** Every way `tool` breaks the rules; empty when it conforms. */
function problems(tool: WireTool): string[] {
  const out: string[] = [];
  const name = typeof tool.name === "string" ? tool.name : "";
  if (!NAME.test(name)) out.push(`name ${JSON.stringify(tool.name)} is not pactwright_* lower-case snake_case`);
  if (typeof tool.description !== "string" || tool.description.trim() === "") out.push("description is empty");

  const annotations = tool.annotations;
  if (!annotations || typeof annotations !== "object") {
    out.push("annotations are missing");
  } else {
    for (const hint of HINTS) {
      if (typeof annotations[hint] !== "boolean") out.push(`${hint} is not an explicit boolean`);
    }
    const unknown = Object.keys(annotations).filter((key) => !(HINTS as readonly string[]).includes(key));
    if (unknown.length > 0) out.push(`unknown annotations: ${unknown.join(", ")}`);
    if (annotations.readOnlyHint === true && annotations.destructiveHint === true) {
      out.push("claims to be read-only and destructive");
    }
  }

  const schema = tool.inputSchema;
  if (!schema || schema.type !== "object") {
    out.push("inputSchema is not a JSON object schema");
  } else {
    const properties = schema.properties;
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
      out.push("inputSchema.properties is not an object");
    } else if (schema.required !== undefined) {
      if (!Array.isArray(schema.required) || schema.required.some((key) => !(key in properties))) {
        out.push("inputSchema.required names a property that is not declared");
      }
    }
  }
  return out;
}

const mockAgent = (): Pactwright => ({
  find: vi.fn(async () => []),
  buy: vi.fn(async () => {
    throw new Error("buy must not run");
  }),
  await: vi.fn(async () => "settled" as const),
  pact: vi.fn(async (pactId: string) => ({ found: false as const, pactId, reason: "none" })),
  dispute: vi.fn(async () => {
    throw new Error("dispute must not run");
  }),
  certificate: vi.fn(async () => {
    throw new Error("certificate must not run");
  }),
});

async function connect(agent?: Pactwright) {
  const server = createServer({ agent });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "conformance", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function without<T extends object>(value: T, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
}

/** A conforming tool to break one rule at a time. */
const good: WireTool = {
  name: "pactwright_example_tool",
  description: "Does one thing.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
};

const listed = (await (await connect(mockAgent())).listTools()).tools as WireTool[];

describe("every registered tool, as a host sees it on tools/list", () => {
  it("lists every tool the server registers, once each, and at least one", () => {
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort());
    expect(new Set(listed.map((t) => t.name)).size).toBe(listed.length);
  });

  it.each(listed.map((tool) => [String(tool.name), tool] as const))("%s conforms", (_name, tool) => {
    expect(problems(tool)).toEqual([]);
  });

  it.each(listed.map((tool) => [String(tool.name), tool] as const))("%s publishes exactly the hints its source states", (_name, tool) => {
    const source = tools.find((t) => t.name === tool.name)!;
    expect(tool.annotations).toEqual(source.annotations);
  });

  it.each(tools.map((tool) => [tool.name, tool] as const))("%s: its published input schema agrees with its zod schema", (_name, tool) => {
    expect(tool.input).toBeInstanceOf(z.ZodObject);
    const shape = (tool.input as unknown as z.ZodObject).shape;
    const published = tool.inputSchema!;
    expect(Object.keys(published.properties).sort()).toEqual(Object.keys(shape).sort());
    // What the host is told is required is what the server refuses to run without.
    const requiredByZod = Object.keys(shape).filter((key) => !shape[key]!.safeParse(undefined).success);
    expect([...(published.required ?? [])].sort()).toEqual(requiredByZod.sort());
  });
});

describe("the guard catches a tool that does not conform", () => {
  it("passes the reference tool", () => {
    expect(problems(good)).toEqual([]);
  });

  it.each(HINTS)("fails when %s is omitted", (hint) => {
    expect(problems({ ...good, annotations: without(good.annotations!, hint) })).toEqual([`${hint} is not an explicit boolean`]);
  });

  it.each(HINTS)("accepts false for %s: false is an answer, omission is not", (hint) => {
    expect(problems({ ...good, annotations: { ...good.annotations, [hint]: false } })).toEqual([]);
  });

  it.each([["string", "true"], ["number", 1], ["null", null], ["undefined", undefined], ["object", {}]])(
    "fails when idempotentHint is a %s, not a boolean",
    (_type, value) => {
      expect(problems({ ...good, annotations: { ...good.annotations, idempotentHint: value } })).toEqual(["idempotentHint is not an explicit boolean"]);
    },
  );

  it("fails when openWorldHint is missing", () => {
    expect(problems({ ...good, annotations: without(good.annotations!, "openWorldHint") })).toContain("openWorldHint is not an explicit boolean");
  });

  it("fails when there are no annotations at all", () => {
    expect(problems(without(good, "annotations") as unknown as WireTool)).toEqual(["annotations are missing"]);
    expect(problems({ ...good, annotations: null as never })).toEqual(["annotations are missing"]);
  });

  it("fails on an annotation that is not one of the four", () => {
    expect(problems({ ...good, annotations: { ...good.annotations, titleHint: true } })).toEqual(["unknown annotations: titleHint"]);
  });

  it("fails on a tool that is both read-only and destructive", () => {
    expect(problems({ ...good, annotations: { ...good.annotations, destructiveHint: true } })).toEqual(["claims to be read-only and destructive"]);
  });

  it.each([undefined, null, "", "   ", "\n\t", 42])("fails on the description %j", (description) => {
    expect(problems({ ...good, description })).toEqual(["description is empty"]);
  });

  it.each([
    "buy",
    "get_pact",
    "pactwright",
    "pactwright_",
    "pactwright__buy",
    "pactwright_buy_",
    "pactwright-buy",
    "pactwright.buy",
    "pactwright buy",
    "pactwright_Buy",
    "Pactwright_buy",
    "PACTWRIGHT_BUY",
    "pactwrightbuy",
    "xpactwright_buy",
    "pactwright_buy\n",
    "pactwright_büy",
    "",
  ])("fails on the name %j", (name) => {
    expect(problems({ ...good, name })).toHaveLength(1);
  });

  it.each(["pactwright_buy", "pactwright_get_pact", "pactwright_check_budget", "pactwright_v2_buy"])("accepts the name %j", (name) => {
    expect(problems({ ...good, name })).toEqual([]);
  });

  it("fails on a name that is not a string", () => {
    expect(problems({ ...good, name: undefined })).toHaveLength(1);
    expect(problems({ ...good, name: 7 })).toHaveLength(1);
  });

  it.each([
    ["missing", undefined],
    ["not an object schema", { type: "string" }],
    ["without properties", { type: "object" }],
    ["with array properties", { type: "object", properties: [] }],
    ["requiring an undeclared property", { type: "object", properties: {}, required: ["ghost"] }],
    ["with a required that is not a list", { type: "object", properties: {}, required: "ghost" }],
  ])("fails on an input schema that is %s", (_what, inputSchema) => {
    expect(problems({ ...good, inputSchema: inputSchema as never })).toHaveLength(1);
  });

  it("reports every problem at once", () => {
    expect(problems({ name: "Buy", description: "", annotations: {}, inputSchema: undefined })).toHaveLength(7);
  });
});

describe("the guard sees a tool registered later, over the wire", () => {
  /** Registers `tool` for the duration of `run`, the way a new file in `tools/` would. */
  async function withRegistered<T>(tool: unknown, run: () => Promise<T>): Promise<T> {
    tools.push(tool as (typeof tools)[number]);
    try {
      return await run();
    } finally {
      tools.pop();
    }
  }

  const unreviewed = {
    name: "pactwright_unreviewed",
    description: "A tool added without the hints.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    input: z.object({}),
    inputSchema: { type: "object", properties: {} },
    handler: async () => ({}),
  };

  it("flags a tool that omits idempotentHint and openWorldHint", async () => {
    const found = await withRegistered(unreviewed, async () => {
      const wire = (await (await connect()).listTools()).tools as WireTool[];
      return wire.filter((t) => problems(t).length > 0).map((t) => [t.name, problems(t)]);
    });
    expect(found).toEqual([["pactwright_unreviewed", ["idempotentHint is not an explicit boolean", "openWorldHint is not an explicit boolean"]]]);
  });

  it("does not flag a tool that states all four", async () => {
    const complete = { ...unreviewed, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
    const found = await withRegistered(complete, async () => {
      const wire = (await (await connect()).listTools()).tools as WireTool[];
      return wire.filter((t) => problems(t).length > 0);
    });
    expect(found).toEqual([]);
  });

  it("flags a registered tool whose name is off-convention", async () => {
    const found = await withRegistered({ ...unreviewed, name: "get-balance", annotations: good.annotations }, async () => {
      const wire = (await (await connect()).listTools()).tools as WireTool[];
      return wire.filter((t) => problems(t).length > 0).map((t) => t.name);
    });
    expect(found).toEqual(["get-balance"]);
  });
});

describe("input that does not satisfy a tool's schema fails closed", () => {
  const required = tools.filter((t) => (t.inputSchema?.required ?? []).length > 0);

  it("has tools with required input to check", () => {
    expect(required.length).toBeGreaterThan(0);
  });

  it.each(required.map((t) => [t.name, t] as const))("%s refuses empty arguments without running", async (name) => {
    const agent = mockAgent();
    const res = await (await connect(agent)).callTool({ name, arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.parse((res.content as Array<{ text: string }>)[0]!.text).error).toEqual(expect.any(String));
    for (const method of Object.values(agent)) expect(method).not.toHaveBeenCalled();
  });

  it.each(required.map((t) => [t.name, t] as const))("%s refuses arguments of the wrong type without running", async (name, tool) => {
    const agent = mockAgent();
    const wrong = Object.fromEntries((tool.inputSchema!.required ?? []).map((key) => [key, 12345]));
    const res = await (await connect(agent)).callTool({ name, arguments: wrong });
    expect(res.isError).toBe(true);
    for (const method of Object.values(agent)) expect(method).not.toHaveBeenCalled();
  });

  it("refuses a tool that is not registered", async () => {
    const res = await (await connect(mockAgent())).callTool({ name: "pactwright_not_a_tool", arguments: {} });
    expect(res.isError).toBe(true);
  });
});
