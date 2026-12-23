import { describe, expect, it, vi } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-base";
import { SmartAccountAgent } from "../src/smart-account.ts";

interface MockSorobanRpc {
  getLatestLedger: () => Promise<{ sequence: number }>;
}

describe("SmartAccountAgent authorization & edge cases (issue #281)", () => {
  const principal = Keypair.random();

  it("revoking an already-revoked session key is idempotent", () => {
    const agent = new SmartAccountAgent(principal.publicKey(), "25.00");
    agent.authorizeSpend("aa".repeat(32), "10.00");

    const first = agent.revoke(principal);
    expect(first).toEqual({ revoked: true, unspentRefunded: "15" });
    expect(agent.isRevoked()).toBe(true);
    expect(agent.getRemainingBudget()).toBe("0");

    const second = agent.revoke(principal);
    expect(second).toEqual({ revoked: true, unspentRefunded: "15" });
    expect(agent.isRevoked()).toBe(true);
    expect(agent.getRemainingBudget()).toBe("0");

    expect(() => agent.authorizeSpend("bb".repeat(32), "0.01")).toThrow(/revoked by principal/);
  });

  it("enforces exact ceiling updates across sequential spends with 7-decimal stroop precision", () => {
    const agent = new SmartAccountAgent(principal.publicKey(), "1.0000003");

    const s1 = agent.authorizeSpend("01".repeat(32), "0.5000001");
    expect(s1).toEqual({
      pactId: "01".repeat(32),
      amountStroops: 5_000_001n,
      authorized: true,
      remainingStroops: 5_000_002n,
    });
    expect(agent.getRemainingBudget()).toBe("0.5000002");

    // Overspend by 1 stroop fails closed without mutating remaining budget
    expect(() => agent.authorizeSpend("02".repeat(32), "0.5000003")).toThrow(/budget exceeded/);
    expect(agent.getRemainingBudget()).toBe("0.5000002");

    // Exact remaining amount succeeds and zeroes the ceiling
    const s2 = agent.authorizeSpend("03".repeat(32), "0.5000002");
    expect(s2.authorized).toBe(true);
    expect(s2.remainingStroops).toBe(0n);
    expect(agent.getRemainingBudget()).toBe("0");

    // Even 1 stroop after exhaustion is rejected
    expect(() => agent.authorizeSpend("04".repeat(32), "0.0000001")).toThrow(/budget exceeded/);
  });

  it("enforces expiresAtLedger deterministically against mocked Soroban RPC ledger sequence", async () => {
    let ledgerSequence = 5000;
    const mockRpc: MockSorobanRpc = {
      getLatestLedger: vi.fn(async () => ({ sequence: ledgerSequence })),
    };

    const agent = new SmartAccountAgent(principal.publicKey(), "10.00", undefined, 5005);

    // At ledger 5000 (< expiresAtLedger): allowed
    const l1 = await mockRpc.getLatestLedger();
    expect(agent.authorizeSpend("11".repeat(32), "2.00", l1.sequence).authorized).toBe(true);

    // At exact expiresAtLedger (5005): still allowed
    ledgerSequence = 5005;
    const l2 = await mockRpc.getLatestLedger();
    expect(agent.authorizeSpend("22".repeat(32), "3.00", l2.sequence).authorized).toBe(true);

    // At ledger 5006 (> expiresAtLedger): rejected fail-closed without consuming budget
    ledgerSequence = 5006;
    const l3 = await mockRpc.getLatestLedger();
    expect(() => agent.authorizeSpend("33".repeat(32), "1.00", l3.sequence)).toThrow(
      /allowance expired at ledger 5005/,
    );
    expect(agent.getRemainingBudget()).toBe("5");
    expect(mockRpc.getLatestLedger).toHaveBeenCalledTimes(3);
  });

  it("produces valid Stellar StrKey addresses for both generated and supplied agent keypairs", () => {
    const autoAgent = new SmartAccountAgent(principal.publicKey(), "5.00");
    expect(StrKey.isValidEd25519PublicKey(autoAgent.getAgentAddress())).toBe(true);
    expect(StrKey.isValidEd25519PublicKey(autoAgent.getPrincipalAddress())).toBe(true);
    expect(autoAgent.getPrincipalAddress()).toBe(principal.publicKey());

    const customKeypair = Keypair.random();
    const customAgent = new SmartAccountAgent(principal.publicKey(), "5.00", customKeypair);
    expect(customAgent.getAgentAddress()).toBe(customKeypair.publicKey());
    expect(StrKey.isValidEd25519PublicKey(customAgent.getAgentAddress())).toBe(true);
  });

  describe("negative / fail-closed validation", () => {
    it("rejects invalid StrKey signer keys when attempting to construct a keypair", () => {
      expect(StrKey.isValidEd25519PublicKey("NOT_A_VALID_STRKEY")).toBe(false);
      expect(StrKey.isValidEd25519PublicKey(principal.secret())).toBe(false);
      expect(() => Keypair.fromPublicKey("GBAD_STRKEY")).toThrow();
      expect(() => Keypair.fromSecret("SBAD_SECRET")).toThrow();
    });

    it("rejects unauthorized revocation without mutating state", () => {
      const agent = new SmartAccountAgent(principal.publicKey(), "20.00");
      const attacker = Keypair.random();

      expect(() => agent.revoke(attacker)).toThrow(/only the designated principal/);
      expect(agent.isRevoked()).toBe(false);
      expect(agent.getRemainingBudget()).toBe("20");
    });

    it("rejects negative, malformed, or over-precision budget and spend amounts fail-closed", () => {
      expect(() => new SmartAccountAgent(principal.publicKey(), "-10.00")).toThrow(
        /invalid amount/,
      );
      expect(() => new SmartAccountAgent(principal.publicKey(), "abc")).toThrow(/invalid amount/);
      expect(() => new SmartAccountAgent(principal.publicKey(), "1.12345678")).toThrow(
        /invalid amount/,
      );

      const agent = new SmartAccountAgent(principal.publicKey(), "10.00");
      expect(() => agent.authorizeSpend("aa".repeat(32), "-1.00")).toThrow(/invalid amount/);
      expect(() => agent.authorizeSpend("aa".repeat(32), "")).toThrow(/invalid amount/);
      expect(() => agent.authorizeSpend("aa".repeat(32), "0.00000001")).toThrow(/invalid amount/);
      expect(agent.getRemainingBudget()).toBe("10");
    });
  });
});
