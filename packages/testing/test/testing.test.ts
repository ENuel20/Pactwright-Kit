/**
 * K-28: @pactwright-kit/testing, used the way a developer would use it. Every test is a whole purchase with
 * real middleware, a real agent and the real verifier; only the network is in memory.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import express from "express";
import { pact, pactHono, clearTerminalPacts, type PactRouteOptions } from "@pactwright-kit/seller";
import { createTestNetwork, ESCROW_ACCOUNT, type TestNetwork } from "../src/index.ts";

const schema = { kind: "json.schema", schema: { type: "object", required: ["answer"], properties: { answer: { type: "integer" } } } };
const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => schema, refundWindowLedgers: 100 };
const escrow = (silence: "refund" | "pay" = "refund"): PactRouteOptions<unknown> => ({
  mode: "escrow",
  price: "1.00",
  asset: "USDC",
  condition: () => schema,
  refundWindowLedgers: 100,
  silence,
  deadlines: { verdictLedgers: 20, settleLedgers: 60 },
});

async function shop(net: TestNetwork, route: PactRouteOptions<unknown>, body: unknown = { answer: 42 }) {
  const seller = net.seller();
  const app = new Hono();
  app.use("/answer", pactHono(route, seller.config, seller.facilitator));
  app.post("/answer", (c) => c.json(body as object));
  await net.mount("https://shop.test", app);
  return seller;
}

let net: TestNetwork;
afterEach(async () => {
  await net?.close();
  clearTerminalPacts();
});

describe("exact-refund", () => {
  it("a buyer pays, the seller is paid, and the verifier signs an ALLOW", async () => {
    net = createTestNetwork();
    const seller = await shop(net, exact);
    const { agent, address } = net.agent({ balance: "5" });

    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "one" });

    expect(JSON.parse(new TextDecoder().decode(bought.body))).toEqual({ answer: 42 });
    expect(net.balance(address)).toBe("4.75");
    expect(net.balance(seller.address)).toBe("0.25");
    expect(net.settlements).toHaveLength(1);
    expect(await net.verdict(bought)).toMatchObject({ verdict: "ALLOW", amount: "0.25" });
  });

  it("a delivery that misses its condition gets a signed DENY", async () => {
    net = createTestNetwork();
    await shop(net, exact, { answer: "forty-two" });
    const { agent } = net.agent();
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "two" });
    expect(await net.verdict(bought)).toMatchObject({ verdict: "DENY", amount: "0" });
  });

  it("works with an Express seller too", async () => {
    net = createTestNetwork();
    const seller = net.seller();
    const app = express();
    app.post("/answer", pact(exact, seller.config, seller.facilitator), (_req, res) => {
      res.json({ answer: 7 });
    });
    await net.mount("https://express.test", app);
    const { agent } = net.agent();
    const offer = await net.offer("https://express.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "three" });
    expect(await net.verdict(bought)).toMatchObject({ verdict: "ALLOW" });
  });
});

describe("escrow, against a model of the pact contract", () => {
  it("holds the cap, then settles to the seller after an ALLOW", async () => {
    net = createTestNetwork();
    const seller = await shop(net, escrow());
    const { agent, address } = net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "four" });

    expect(net.balance(ESCROW_ACCOUNT)).toBe("1");
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ found: true, state: "funded", cap: "1", release: { now: false } });

    await net.verdict(bought);
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ state: "allowed" });
    net.chain.settle(bought.terms.pactId);
    expect(net.balance(seller.address)).toBe("1");
    expect(net.balance(address)).toBe("2");
  });

  it("with no verdict by the deadline, anyone can release the cap back to the buyer", async () => {
    net = createTestNetwork();
    await shop(net, escrow("refund"));
    const { agent, address } = net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "five" });

    net.chain.advance(20);
    expect(() => net.chain.release(bought.terms.pactId)).toThrow(/not open/);
    net.chain.advance(1);
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ release: { now: true } });
    net.chain.release(bought.terms.pactId);
    expect(net.balance(address)).toBe("3");
  });

  it("refuses a verdict after the verdict deadline, as the contract does", async () => {
    net = createTestNetwork();
    await shop(net, escrow());
    const { agent } = net.agent();
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "six" });
    net.chain.advance(25);
    await expect(net.verdict(bought)).rejects.toThrow(/past its verdict deadline|no longer waiting/);
  });
});

describe("failures a developer needs to test", () => {
  it("not enough money: the purchase is refused and nothing moves", async () => {
    net = createTestNetwork();
    await shop(net, exact);
    const { agent, address } = net.agent({ balance: "0.10" });
    const offer = await net.offer("https://shop.test/answer");
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "seven" })).rejects.toThrow(/HTTP 402/);
    expect(net.balance(address)).toBe("0.1");
  });

  it("a facilitator outage during settle answers 502, and moves nothing", async () => {
    net = createTestNetwork();
    const seller = await shop(net, exact);
    const { agent, address } = net.agent({ balance: "1" });
    const offer = await net.offer("https://shop.test/answer");
    net.failNext({ kind: "settle-outage" });
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "eight" })).rejects.toThrow(/HTTP 502/);
    expect(net.balance(address)).toBe("1");
    expect(net.balance(seller.address)).toBe("0");
  });

  it("a rejected payment answers 402 with the reason", async () => {
    net = createTestNetwork();
    await shop(net, exact);
    const { agent } = net.agent();
    const offer = await net.offer("https://shop.test/answer");
    net.failNext({ kind: "reject", reason: "invalid_signature" });
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "nine" })).rejects.toThrow(/HTTP 402/);
  });

  it("keeps everything in the process: an unmounted origin is an error, not a network call", async () => {
    net = createTestNetwork();
    await expect(net.fetch("https://example.com/")).rejects.toThrow(/nothing is mounted at https:\/\/example.com/);
  });
});
