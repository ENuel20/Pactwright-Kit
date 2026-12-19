import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import { runStartupChecks } from "../src/index.ts";

const CONTRACT = "CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGTV3";
const OTHER_CONTRACT = "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6";
const SELLER_ADDR = Keypair.fromRawEd25519Seed(Buffer.from("05".repeat(32), "hex")).publicKey();

const PASSPHRASES = {
  testnet: "Test SDF Network ; September 2015",
  pubnet: "Public Global Stellar Network ; September 2015",
} as const;

function baseEnv(network: "testnet" | "pubnet"): NodeJS.ProcessEnv {
  return {
    STELLAR_NETWORK: network,
    STELLAR_NETWORK_PASSPHRASE: PASSPHRASES[network],
    STELLAR_RPC_URL:
      network === "pubnet" ? "https://soroban.stellar.org" : "https://soroban-testnet.stellar.org",
    USDC_SAC_ID: CONTRACT,
    RECEIPT_ANCHOR_ID: OTHER_CONTRACT,
    FACILITATOR_URL: "https://facilitator.example",
    PACT_CONTRACT_ID: CONTRACT,
    SELLER_DELIVERY_KEY: "05".repeat(32),
    SELLER_ADDRESS: SELLER_ADDR,
    ...(network === "pubnet" ? { PUBNET_CONFIRM_REAL_FUNDS: "true" } : {}),
  };
}

function okFetch(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async () =>
    new Response(JSON.stringify({ balances: [{ asset_type: "credit_alphanum4", asset_code: "USDC" }] }), {
      status: 200,
    }),
  );
}

const REQUIRED_FIELDS = [
  "STELLAR_NETWORK",
  "STELLAR_NETWORK_PASSPHRASE",
  "STELLAR_RPC_URL",
  "USDC_SAC_ID",
  "RECEIPT_ANCHOR_ID",
  "FACILITATOR_URL",
] as const;

describe("seller startup checks failure matrix", () => {
  describe.each(["testnet", "pubnet"] as const)("%s required config fields", (network) => {
    for (const field of REQUIRED_FIELDS) {
      it(`${field}: missing, empty and whitespace-only are rejected`, async () => {
        for (const value of [undefined, "", "   "]) {
          const env = baseEnv(network);
          if (value === undefined) delete env[field];
          else env[field] = value;
          await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
            `${field} is not set`,
          );
        }
      });
    }

    it("rejects malformed network config fields while naming each field", async () => {
      const invalid: Array<[string, string, RegExp]> = [
        ["STELLAR_NETWORK", "mainnet", /STELLAR_NETWORK must be "testnet" or "pubnet"/],
        ["STELLAR_NETWORK_PASSPHRASE", "not the right passphrase", /STELLAR_NETWORK_PASSPHRASE does not match STELLAR_NETWORK/],
        ["STELLAR_RPC_URL", "not-a-url", /STELLAR_RPC_URL is not an http\(s\) URL/],
        ["STELLAR_RPC_URL", "ftp://rpc.example", /STELLAR_RPC_URL is not an http\(s\) URL/],
        ["USDC_SAC_ID", "not-an-address", /USDC_SAC_ID is not a Stellar address/],
        ["RECEIPT_ANCHOR_ID", "C123", /RECEIPT_ANCHOR_ID is not a Stellar address/],
        ["FACILITATOR_URL", "ftp://facilitator.example", /FACILITATOR_URL is not an http\(s\) URL/],
        ["PACT_CONTRACT_ID", "testnet-contract", /PACT_CONTRACT_ID is not a Stellar address/],
      ];
      for (const [field, value, pattern] of invalid) {
        const env = { ...baseEnv(network), [field]: value };
        await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(pattern);
      }
    });

    it("rejects missing, empty, whitespace and malformed SELLER_DELIVERY_KEY", async () => {
      for (const value of [undefined, "", "   ", "abcd", "z".repeat(64), "05".repeat(31)]) {
        const env = baseEnv(network);
        if (value === undefined) delete env.SELLER_DELIVERY_KEY;
        else env.SELLER_DELIVERY_KEY = value;
        await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
          /SELLER_DELIVERY_KEY is missing or invalid/,
        );
      }
    });

    it("rejects missing, whitespace and malformed SELLER_ADDRESS", async () => {
      for (const value of [undefined, "", "   "]) {
        const env = baseEnv(network);
        if (value === undefined) delete env.SELLER_ADDRESS;
        else env.SELLER_ADDRESS = value;
        await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
          "SELLER_ADDRESS (or SELLER_SIGNING_KEY_REF) is not set",
        );
      }
      for (const value of ["not-an-address", "G123", SELLER_ADDR.slice(0, -1)]) {
        const env = { ...baseEnv(network), SELLER_ADDRESS: value };
        await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
          /SELLER_ADDRESS is invalid/,
        );
      }
    });

    it("passes with a complete config and a USDC trustline", async () => {
      const fetchImpl = okFetch();
      await expect(runStartupChecks({ env: baseEnv(network), fetchImpl })).resolves.toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledOnce();
      const requested = String((fetchImpl.mock.calls[0] as unknown[])[0]);
      expect(requested).toContain(
        network === "pubnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org",
      );
      expect(requested).toContain(SELLER_ADDR);
    });
  });

  describe("pubnet guard", () => {
    it("refuses unconfirmed mainnet config unless PUBNET_CONFIRM_REAL_FUNDS is exactly true", async () => {
      for (const value of [undefined, "", "   ", "false", "TRUE", "1", "true "]) {
        const env = baseEnv("pubnet");
        if (value === undefined) delete env.PUBNET_CONFIRM_REAL_FUNDS;
        else env.PUBNET_CONFIRM_REAL_FUNDS = value;
        await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
          /PUBNET_CONFIRM_REAL_FUNDS must be "true" when running on pubnet/,
        );
      }
    });

    it("refuses the testnet passphrase when STELLAR_NETWORK=pubnet", async () => {
      const env = { ...baseEnv("pubnet"), STELLAR_NETWORK_PASSPHRASE: PASSPHRASES.testnet };
      await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
        /STELLAR_NETWORK_PASSPHRASE does not match STELLAR_NETWORK=pubnet/,
      );
    });

    it("refuses the pubnet passphrase when STELLAR_NETWORK=testnet", async () => {
      const env = { ...baseEnv("testnet"), STELLAR_NETWORK_PASSPHRASE: PASSPHRASES.pubnet };
      await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
        /STELLAR_NETWORK_PASSPHRASE does not match STELLAR_NETWORK=testnet/,
      );
    });

    it("refuses malformed/testnet-style contract IDs on pubnet", async () => {
      for (const field of ["USDC_SAC_ID", "RECEIPT_ANCHOR_ID", "PACT_CONTRACT_ID"] as const) {
        for (const value of ["testnet-contract", "C_TESTNET", "c" + "A".repeat(55)]) {
          const env = { ...baseEnv("pubnet"), [field]: value };
          await expect(runStartupChecks({ env, fetchImpl: okFetch() })).rejects.toThrow(
            `${field} is not a Stellar address`,
          );
        }
      }
    });

    it("reports every network config problem at once", async () => {
      const env: NodeJS.ProcessEnv = {
        ...baseEnv("pubnet"),
        STELLAR_NETWORK_PASSPHRASE: PASSPHRASES.testnet,
        STELLAR_RPC_URL: "not-a-url",
        USDC_SAC_ID: "bad",
      };
      delete env.PUBNET_CONFIRM_REAL_FUNDS;
      delete env.RECEIPT_ANCHOR_ID;
      delete env.FACILITATOR_URL;
      try {
        await runStartupChecks({ env, fetchImpl: okFetch() });
        expect.unreachable();
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).toMatch(/STELLAR_NETWORK_PASSPHRASE does not match/);
        expect(msg).toMatch(/PUBNET_CONFIRM_REAL_FUNDS/);
        expect(msg).toMatch(/STELLAR_RPC_URL is not an http\(s\) URL/);
        expect(msg).toMatch(/USDC_SAC_ID is not a Stellar address/);
        expect(msg).toMatch(/RECEIPT_ANCHOR_ID is not set/);
        expect(msg).toMatch(/FACILITATOR_URL is not set/);
      }
    });
  });

  describe("trustline and account checks", () => {
    it("uses SELLER_SIGNING_KEY_REF when SELLER_ADDRESS is unset", async () => {
      const env = baseEnv("testnet");
      delete env.SELLER_ADDRESS;
      env.SELLER_SIGNING_KEY_REF = SELLER_ADDR;
      await expect(runStartupChecks({ env, fetchImpl: okFetch() })).resolves.toBeUndefined();
    });

    it("honours STELLAR_HORIZON_URL over the network default", async () => {
      const fetchImpl = okFetch();
      const env = { ...baseEnv("testnet"), STELLAR_HORIZON_URL: "https://horizon.custom.example/" };
      await expect(runStartupChecks({ env, fetchImpl })).resolves.toBeUndefined();
      expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toBe(
        `https://horizon.custom.example/accounts/${SELLER_ADDR}`,
      );
    });

    it("fails closed on a missing account, HTTP error, network error or invalid JSON", async () => {
      const env = baseEnv("testnet");
      await expect(
        runStartupChecks({ env, fetchImpl: vi.fn<typeof fetch>(async () => new Response("{}", { status: 404 })) }),
      ).rejects.toThrow(/does not exist on Stellar testnet/);
      await expect(
        runStartupChecks({ env, fetchImpl: vi.fn<typeof fetch>(async () => new Response("{}", { status: 503 })) }),
      ).rejects.toThrow(/Horizon returned HTTP 503/);
      await expect(
        runStartupChecks({
          env,
          fetchImpl: vi.fn<typeof fetch>(async () => {
            throw new Error("network down");
          }),
        }),
      ).rejects.toThrow(/Failed to reach Horizon/);
      await expect(
        runStartupChecks({
          env,
          fetchImpl: vi.fn<typeof fetch>(async () => new Response("not json", { status: 200 })),
        }),
      ).rejects.toThrow(/Failed to parse Horizon account data/);
    });

    it("refuses accounts without a USDC trustline", async () => {
      const env = baseEnv("pubnet");
      for (const balances of [[], [{ asset_type: "native" }], undefined]) {
        const fetchImpl = vi.fn<typeof fetch>(async () =>
          new Response(JSON.stringify(balances === undefined ? {} : { balances }), { status: 200 }),
        );
        await expect(runStartupChecks({ env, fetchImpl })).rejects.toThrow(/does not have a USDC trustline/);
      }
    });
  });
});
