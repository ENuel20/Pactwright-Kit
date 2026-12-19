import { describe, expect, it } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { checkConfig, configCheck, parseEnv } from "../src/index.ts";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const agentSecret = Keypair.random().secret();
const verifierSecret = Keypair.random().secret();

const network = `
# network
STELLAR_NETWORK=testnet                 # testnet | pubnet
STELLAR_NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
STELLAR_RPC_URL=https://soroban-testnet.stellar.org
USDC_SAC_ID=${contract(1)}
RECEIPT_ANCHOR_ID=${contract(2)}
FACILITATOR_URL=https://pactwright-facilitator.vercel.app
`;

async function run(text: string, profile: string, extra: string[] = []) {
  const out: string[] = [];
  const promise = configCheck(["app.env", "--profile", profile, ...extra], {
    readFileImpl: async () => text,
    log: (m) => out.push(m),
  });
  return { promise, out };
}

describe("pactwright config-check (kit#261)", () => {
  it("parses .env text without expanding or executing anything", () => {
    const env = parseEnv('export A=1\nB="two # not a comment"\nC=three # comment\nD=$(rm -rf /)\n# E=no\nbad line\n');
    expect(env).toEqual({ A: "1", B: "two # not a comment", C: "three", D: "$(rm -rf /)" });
  });

  it("accepts valid seller, verifier and agent files", async () => {
    const seller = `${network}SELLER_DELIVERY_KEY=abc\nSELLER_REFUND_VAULT_ID=${contract(3)}\nKMS_KEY_ID=vault:seller\nVAULT_ADDR=https://vault.example\nVAULT_TOKEN=tok\n`;
    const verifier = `${network}VERIFIER_SECRET_KEY=${verifierSecret}\nVERIFIER_PROVIDER=anthropic\nVERIFIER_MODEL=m\nVERIFIER_LLM_API_KEY=sk-x\nEVIDENCE_BUCKET_URL=https://bucket.example/\n`;
    const agent = `${network}AGENT_SECRET_KEY=${agentSecret}\n`;
    for (const [text, profile] of [[seller, "seller"], [verifier, "verifier"], [agent, "agent"]] as const) {
      const r = await run(text, profile);
      await r.promise;
      expect(r.out[0]).toMatch(/valid/);
    }
    const r = await run(agent, "agent", ["--json"]);
    await r.promise;
    expect(JSON.parse(r.out[0]!)).toMatchObject({ ok: true, problems: [] });
  });

  it("flags a testnet RPC paired with pubnet as a hard error", () => {
    const env = parseEnv(network.replace("STELLAR_NETWORK=testnet", "STELLAR_NETWORK=pubnet") + `AGENT_SECRET_KEY=${agentSecret}\n`);
    const problems = checkConfig(env, "agent");
    expect(problems).toContain("STELLAR_RPC_URL points at testnet but STELLAR_NETWORK=pubnet");
    expect(problems).toContain("STELLAR_NETWORK_PASSPHRASE does not match STELLAR_NETWORK=pubnet");
  });

  it("reports missing keys, bad StrKeys and bad URLs without echoing values", async () => {
    const badSecret = "SNOTAREALSECRETKEYVALUE";
    const text = `STELLAR_NETWORK=testnet\nSTELLAR_RPC_URL=not-a-url\nUSDC_SAC_ID=XYZ\nVERIFIER_SECRET_KEY=${badSecret}\nVERIFIER_LLM_API_KEY=sk-super-secret\nEVIDENCE_BUCKET_URL=ftp://bucket\n`;
    const r = await run(text, "verifier");
    const err = await r.promise.then(() => undefined, (e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = err!.message;
    expect(msg).toMatch(/STELLAR_NETWORK_PASSPHRASE is not set/);
    expect(msg).toMatch(/STELLAR_RPC_URL is not an http\(s\) URL/);
    expect(msg).toMatch(/USDC_SAC_ID is not a Stellar address/);
    expect(msg).toMatch(/VERIFIER_SECRET_KEY is not a valid Stellar secret key \(value: \*\*\*\)/);
    expect(msg).toMatch(/VERIFIER_MODEL is not set/);
    expect(msg).toMatch(/EVIDENCE_BUCKET_URL is not an http\(s\) URL/);
    expect(msg).not.toContain(badSecret);
    expect(msg).not.toContain("sk-super-secret");
    expect(r.out.join("\n")).not.toContain("sk-super-secret");
  });

  it("requires a signing key for sellers and refuses dev keys on pubnet", () => {
    const seller = parseEnv(`${network}SELLER_DELIVERY_KEY=abc\nSELLER_REFUND_VAULT_ID=${Keypair.random().publicKey()}\n`);
    const problems = checkConfig(seller, "seller");
    expect(problems).toContain("SELLER_REFUND_VAULT_ID is not a contract address");
    expect(problems).toContain("one of KMS_KEY_ID or SELLER_SECRET_KEY must be set");
    const pubnet = parseEnv(
      network
        .replace("STELLAR_NETWORK=testnet", "STELLAR_NETWORK=pubnet")
        .replace("soroban-testnet.stellar.org", "mainnet.sorobanrpc.com") + `AGENT_SECRET_KEY=${agentSecret}\n`,
    );
    expect(checkConfig(pubnet, "agent")).toContain("AGENT_SECRET_KEY is testnet only; use a KMS reference on pubnet");
    expect(checkConfig(parseEnv(network.replace("soroban-testnet", "mainnet")), "agent")).toContain(
      "STELLAR_RPC_URL points at pubnet but STELLAR_NETWORK=testnet",
    );
  });

  it("rejects bad arguments", async () => {
    await expect((await run(network, "buyer")).promise).rejects.toThrow(/unknown profile/);
    await expect(configCheck(["app.env"], { readFileImpl: async () => "" })).rejects.toThrow(/usage/);
  });
});
