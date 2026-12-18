import { describe, expect, it } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { loadVerifierConfig, VerifierConfigError, type VerifierConfig } from "../src/config.ts";

const key = Keypair.random();
const PUB = "Public Global Stellar Network ; September 2015";
const TEST = "Test SDF Network ; September 2015";
const base: NodeJS.ProcessEnv = {
  VERIFIER_PROVIDER: "openai",
  VERIFIER_MODEL: "gpt-5.1-2025-11-13",
  VERIFIER_SECRET_KEY: key.secret(),
  VERIFIER_LLM_API_KEY: "test-key",
  FACILITATOR_URL: "https://facilitator.example",
  EVIDENCE_BUCKET_URL: "s3://evidence",
  STELLAR_RPC_URL: "https://rpc.example",
  VERIFIER_PUBLIC_URL: "https://verifier.example",
  PACT_CONTRACT_ID: "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6",
  STELLAR_NETWORK_PASSPHRASE: TEST,
};

function problems(env: NodeJS.ProcessEnv): string[] {
  try {
    loadVerifierConfig(env);
    return [];
  } catch (e) {
    if (e instanceof VerifierConfigError) return e.problems;
    throw e;
  }
}

describe("verifier startup config validation", () => {
  it("accepts a complete pinned config and defaults the retention window to 30 days", () => {
    const config: VerifierConfig = loadVerifierConfig(base);
    expect(config.model).toBe("gpt-5.1-2025-11-13");
    expect(config.evidenceRetentionDays).toBe(30);
  });

  it("refuses a missing or unpinned model ID", () => {
    expect(problems({ ...base, VERIFIER_MODEL: "" }).join("\n")).toMatch(/VERIFIER_MODEL is not set/);
    expect(problems({ ...base, VERIFIER_MODEL: "latest" }).join("\n")).toMatch(/pinned model/);
    expect(problems({ ...base, VERIFIER_MODEL: "gpt-5-latest" }).join("\n")).toMatch(/pinned model/);
  });

  it("refuses an invalid verifier key and a missing RPC URL", () => {
    const list = problems({ ...base, VERIFIER_SECRET_KEY: "SNOTVALID", STELLAR_RPC_URL: "" }).join("\n");
    expect(list).toMatch(/VERIFIER_SECRET_KEY is not a valid/);
    expect(list).toMatch(/STELLAR_RPC_URL is not set/);
  });

  it("refuses an invalid EVIDENCE_RETENTION_DAYS", () => {
    expect(problems({ ...base, EVIDENCE_RETENTION_DAYS: "0" }).join("\n")).toMatch(/EVIDENCE_RETENTION_DAYS must be a positive integer/);
    expect(problems({ ...base, EVIDENCE_RETENTION_DAYS: "abc" }).join("\n")).toMatch(/EVIDENCE_RETENTION_DAYS must be a positive integer/);
    expect(loadVerifierConfig({ ...base, EVIDENCE_RETENTION_DAYS: "90" }).evidenceRetentionDays).toBe(90);
  });

  it("enforces the pubnet guard", () => {
    const pubnet = { ...base, STELLAR_NETWORK: "pubnet", STELLAR_NETWORK_PASSPHRASE: PUB };
    expect(problems(pubnet).join("\n")).toMatch(/PUBNET_CONFIRM_REAL_FUNDS/);
    expect(problems({ ...pubnet, PUBNET_CONFIRM_REAL_FUNDS: "true" })).toEqual([]);
  });
});
