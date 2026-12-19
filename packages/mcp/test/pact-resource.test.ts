import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createPactwright, type PactChainReader, type RawPact } from "@pactwright-kit/agent";
import {
  DiscoveryBazaar,
  GateManual,
  ReputationIdentity,
  VerifierWitness,
  WalletKeypair,
} from "@pactwright-kit/adapters";
import { Keypair } from "@pactwright-kit/core";
import { createServer } from "../src/index.ts";
import {
  PACT_RESOURCE_TEMPLATE,
  listPactResources,
  parsePactResourceUri,
  readPactResource,
} from "../src/resources/pact-resource.ts";

const buyer = Keypair.random();
const seller = Keypair.random();
const validId = "ab".repeat(32);

const sampleOnChain: RawPact = {
  state: 1,
  buyer: buyer.publicKey(),
  seller: seller.publicKey(),
  cap: 20_000_000n,
  allowedAmount: 0n,
  paidToSeller: 0n,
  returnedToBuyer: 0n,
  openedLedger: 1000,
  verdictDeadline: 1120,
  settleDeadline: 1720,
  silence: 1,
  metered: false,
  verdictRecorded: false,
};

async function connectClient(chain?: PactChainReader) {
  const agent = chain
    ? createPactwright({
        network: {
          network: "testnet",
          passphrase: "Test SDF Network ; September 2015",
          rpcUrl: "https://rpc.test",
          usdcSac: "C",
          receiptAnchor: "C",
          facilitatorUrl: "https://facilitator.test",
        },
        wallet: new WalletKeypair(buyer.secret()),
        verifierUrl: "https://verifier.test",
        chainReader: chain,
        adapters: {
          discovery: new DiscoveryBazaar({ listings: [] }),
          reputation: new ReputationIdentity(),
          gate: new GateManual({ maxAutoApproveAmount: "10" }),
          verifier: new VerifierWitness({ verifierUrl: "https://verifier.test" }),
        },
      })
    : undefined;

  const server = createServer({ agent });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "pact-resource-test", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server };
}

describe("MCP resource pactwright://pact/{id} (issue #282)", () => {
  it("advertises the pactwright://pact/{id} resource template", async () => {
    const { client } = await connectClient({
      getPact: async () => sampleOnChain,
      latestLedger: async () => 1100,
    });

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates).toContainEqual(PACT_RESOURCE_TEMPLATE);

    const listed = await client.listResources();
    expect(listed.resources).toEqual([]);
  });

  it("reads an existing on-chain pact via pactwright://pact/{id} and normalizes uppercase hex", async () => {
    const { client } = await connectClient({
      getPact: async () => sampleOnChain,
      latestLedger: async () => 1100,
    });

    const upperUri = `pactwright://pact/${validId.toUpperCase()}`;
    const res = await client.readResource({ uri: upperUri });

    expect(res.contents).toHaveLength(1);
    const item = res.contents[0] as { uri: string; mimeType?: string; text: string };
    expect(item.uri).toBe(`pactwright://pact/${validId}`);
    expect(item.mimeType).toBe("application/json");

    const parsed = JSON.parse(item.text);
    expect(parsed).toMatchObject({
      found: true,
      pactId: validId,
      state: "funded",
      cap: "2",
      silence: "refund",
      verdictDeadline: 1120,
      ledger: 1100,
      release: { now: false },
    });
  });

  it("returns found: false honestly without fabricating state when pact does not exist on-chain", async () => {
    const { client } = await connectClient({
      getPact: async () => null,
      latestLedger: async () => 1100,
    });

    const res = await client.readResource({ uri: `pactwright://pact/${validId}` });
    const item = res.contents[0] as { uri: string; text: string };
    const parsed = JSON.parse(item.text);
    expect(parsed).toMatchObject({ found: false, pactId: validId });
    expect(parsed.state).toBeUndefined();
    expect(parsed.timeline).toBeUndefined();
  });

  it("lists known pacts and returns honest exact-refund metadata without fabricating contract state", async () => {
    const knownPacts = new Map([
      [
        validId,
        {
          terms: {
            pactId: validId,
            mode: "exact-refund" as const,
            buyer: buyer.publicKey(),
            seller: seller.publicKey(),
            resourceUrl: "https://seller.test/translate",
            cap: "1.00",
            nonce: "1",
            conditionHash: "cd".repeat(32),
            condition: {},
            verifier: "ef".repeat(32),
            metered: false,
            refundWindowLedgers: 17280,
          },
          deliveryReceipt: "sha256=abc; sig=def",
          paymentTx: "tx_exact_1",
        },
      ],
      [
        "not-hex-ignored",
        {
          terms: {
            pactId: "not-hex-ignored",
            mode: "escrow" as const,
            buyer: buyer.publicKey(),
            seller: seller.publicKey(),
            resourceUrl: "https://seller.test/other",
            cap: "1.00",
            nonce: "2",
            conditionHash: "cd".repeat(32),
            condition: {},
            verifier: "ef".repeat(32),
            metered: false,
            refundWindowLedgers: 17280,
          },
        },
      ],
    ]);

    const listed = listPactResources({ pacts: knownPacts });
    expect(listed).toEqual([
      {
        uri: `pactwright://pact/${validId}`,
        name: `Pact ${validId.slice(0, 12)}`,
        description: "exact-refund pact for https://seller.test/translate",
        mimeType: "application/json",
      },
    ]);

    const agent = createPactwright({
      network: {
        network: "testnet",
        passphrase: "Test SDF Network ; September 2015",
        rpcUrl: "https://rpc.test",
        usdcSac: "C",
        receiptAnchor: "C",
        facilitatorUrl: "https://facilitator.test",
      },
      wallet: new WalletKeypair(buyer.secret()),
      verifierUrl: "https://verifier.test",
      chainReader: { getPact: async () => null, latestLedger: async () => 1100 },
      adapters: {
        discovery: new DiscoveryBazaar({ listings: [] }),
        reputation: new ReputationIdentity(),
        gate: new GateManual({ maxAutoApproveAmount: "10" }),
        verifier: new VerifierWitness({ verifierUrl: "https://verifier.test" }),
      },
    });

    const res = await readPactResource(`pactwright://pact/${validId}`, {
      agent,
      pacts: knownPacts,
    });
    const parsed = JSON.parse(res.contents[0]!.text);
    expect(parsed).toMatchObject({
      found: false,
      pactId: validId,
      mode: "exact-refund",
      paymentTx: "tx_exact_1",
      deliveryReceipt: "sha256=abc; sig=def",
      delivered: true,
    });
    expect(parsed.state).toBeUndefined();
  });

  describe("negative / fail-closed error handling", () => {
    it("returns a structured MCP InvalidParams error for non-64-hex or malformed URIs", async () => {
      const { client } = await connectClient({
        getPact: vi.fn(async () => sampleOnChain),
        latestLedger: async () => 1100,
      });

      const badUris = [
        "pactwright://pact/not-hex",
        "pactwright://pact/1234",
        `pactwright://pact/${validId}ff`,
        `pactwright://pact/${validId}/extra`,
        `pactwright://pact/${validId}?foo=bar`,
        "https://example.com/pact/" + validId,
        "pactwright://other/" + validId,
      ];

      for (const uri of badUris) {
        expect(() => parsePactResourceUri(uri)).toThrow(McpError);
        await expect(client.readResource({ uri })).rejects.toMatchObject({
          code: ErrorCode.InvalidParams,
        });
      }
    });

    it("fails closed with a structured MCP InternalError when the backend RPC is unreachable", async () => {
      const { client } = await connectClient({
        getPact: async () => {
          throw new Error("Soroban RPC unreachable: ECONNREFUSED");
        },
        latestLedger: async () => 1100,
      });

      await expect(
        client.readResource({ uri: `pactwright://pact/${validId}` }),
      ).rejects.toMatchObject({
        code: ErrorCode.InternalError,
        message: expect.stringContaining("Soroban RPC unreachable: ECONNREFUSED"),
      });
    });

    it("fails closed with InternalError when the agent runtime is not initialized", async () => {
      await expect(
        readPactResource(`pactwright://pact/${validId}`, undefined),
      ).rejects.toMatchObject({
        code: ErrorCode.InternalError,
        message: expect.stringContaining("not initialized"),
      });

      const { client } = await connectClient(undefined);
      await expect(
        client.readResource({ uri: `pactwright://pact/${validId}` }),
      ).rejects.toMatchObject({
        code: ErrorCode.InternalError,
      });
    });
  });
});
