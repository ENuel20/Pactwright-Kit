import { describe, it, expect, vi, afterEach } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { LocalKeypairSigner, RemoteKmsSigner, type KmsSigner } from "../src/kms.ts";
import { assertKmsSignerHealthy, checkKmsSigner, validateKmsPublicKey } from "../src/kms-health.ts";

describe("KMS health probe and key-format validator (#242)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("reports healthy for a valid ed25519 signer and verifies the self-test signature cryptographically", async () => {
    const kp = Keypair.random();
    const signer = new RemoteKmsSigner(kp.publicKey(), async (data) => {
      return new Uint8Array(kp.sign(Buffer.from(data)));
    });

    const result = await checkKmsSigner(signer, {
      timeoutMs: 2_000,
      expectedPublicKey: kp.publicKey(),
    });

    expect(result.healthy).toBe(true);
    if (result.healthy) {
      expect(result.publicKey).toBe(kp.publicKey());
      expect(result.rawPublicKeyHex).toBe(kp.rawPublicKey().toString("hex"));
      expect(result.isRemote).toBe(true);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    }

    const asserted = await assertKmsSignerHealthy(new LocalKeypairSigner(kp.secret()));
    expect(asserted.publicKey).toBe(kp.publicKey());
    expect(asserted.isRemote).toBe(false);
  });

  it("returns structured TIMEOUT failure when KMS hangs past timeoutMs", async () => {
    const kp = Keypair.random();
    const hangingKeySigner: KmsSigner = {
      getPublicKey: () => new Promise<string>(() => {}),
      sign: async () => new Uint8Array(64),
      signMessage: async () => new Uint8Array(64),
      signTransaction: async () => "",
      isRemote: () => true,
    };

    const res1 = await checkKmsSigner(hangingKeySigner, { timeoutMs: 25 });
    expect(res1.healthy).toBe(false);
    if (!res1.healthy) {
      expect(res1.code).toBe("TIMEOUT");
    }

    const hangingSignSigner: KmsSigner = {
      getPublicKey: async () => kp.publicKey(),
      sign: () => new Promise<Uint8Array>(() => {}),
      signMessage: () => new Promise<Uint8Array>(() => {}),
      signTransaction: async () => "",
      isRemote: () => true,
    };

    const res2 = await checkKmsSigner(hangingSignSigner, { timeoutMs: 25 });
    expect(res2.healthy).toBe(false);
    if (!res2.healthy) {
      expect(res2.code).toBe("TIMEOUT");
      expect(res2.publicKey).toBe(kp.publicKey());
    }
  });

  it("detects wrong key types (PEM/RSA/ECDSA, Stellar secret seed, Vault non-ed25519 error)", async () => {
    const kp = Keypair.random();

    // PEM / RSA public key string
    const pemCheck = validateKmsPublicKey("-----BEGIN PUBLIC KEY-----\nMIIBIjAN...\n-----END PUBLIC KEY-----");
    expect(pemCheck.valid).toBe(false);
    if (!pemCheck.valid) {
      expect(pemCheck.code).toBe("WRONG_KEY_TYPE");
    }

    // Stellar secret seed S... instead of public key G...
    const secretCheck = validateKmsPublicKey(kp.secret());
    expect(secretCheck.valid).toBe(false);
    if (!secretCheck.valid) {
      expect(secretCheck.code).toBe("WRONG_KEY_TYPE");
    }

    // Vault Transit returning ecdsa-p256 key type error
    const vaultWrongType: KmsSigner = {
      getPublicKey: async () => {
        throw new Error("Vault key seller-key is of type 'ecdsa-p256', but ed25519 is required");
      },
      sign: async () => new Uint8Array(64),
      signMessage: async () => new Uint8Array(64),
      signTransaction: async () => "",
      isRemote: () => true,
    };

    const res = await checkKmsSigner(vaultWrongType);
    expect(res.healthy).toBe(false);
    if (!res.healthy) {
      expect(res.code).toBe("WRONG_KEY_TYPE");
    }
  });

  it("fails on signature mismatch and invalid signature length", async () => {
    const claimedKp = Keypair.random();
    const otherKp = Keypair.random();

    // Signer signs with a different keypair than the public key it returns
    const mismatchedSigner: KmsSigner = {
      getPublicKey: async () => claimedKp.publicKey(),
      sign: async (data) => new Uint8Array(otherKp.sign(Buffer.from(data))),
      signMessage: async (data) => new Uint8Array(otherKp.sign(Buffer.from(data))),
      signTransaction: async () => "",
      isRemote: () => true,
    };

    const mismatchRes = await checkKmsSigner(mismatchedSigner);
    expect(mismatchRes.healthy).toBe(false);
    if (!mismatchRes.healthy) {
      expect(mismatchRes.code).toBe("SIGNATURE_MISMATCH");
    }

    await expect(assertKmsSignerHealthy(mismatchedSigner)).rejects.toThrow(/SIGNATURE_MISMATCH/);

    // RemoteKmsSigner itself throwing on bad signature also maps cleanly to SIGNATURE_MISMATCH
    const remoteMismatch = new RemoteKmsSigner(claimedKp.publicKey(), async (data) => {
      return new Uint8Array(otherKp.sign(Buffer.from(data)));
    });
    const remoteMismatchRes = await checkKmsSigner(remoteMismatch);
    expect(remoteMismatchRes.healthy).toBe(false);
    if (!remoteMismatchRes.healthy) {
      expect(remoteMismatchRes.code).toBe("SIGNATURE_MISMATCH");
    }

    // Truncated 32-byte signature instead of 64-byte ed25519 signature
    const shortSigSigner: KmsSigner = {
      getPublicKey: async () => claimedKp.publicKey(),
      sign: async () => new Uint8Array(32),
      signMessage: async () => new Uint8Array(32),
      signTransaction: async () => "",
      isRemote: () => true,
    };
    const shortRes = await checkKmsSigner(shortSigSigner);
    expect(shortRes.healthy).toBe(false);
    if (!shortRes.healthy) {
      expect(shortRes.code).toBe("INVALID_SIGNATURE_LENGTH");
    }
  });

  it("returns structured unhealthy result when KMS returns HTTP 500", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => "internal vault error",
    })) as unknown as typeof fetch;

    const vaultSigner = RemoteKmsSigner.fromVault({
      vaultAddr: "https://vault.example.test",
      vaultToken: "test-token",
      keyName: "seller-key",
    });

    const res = await checkKmsSigner(vaultSigner, { timeoutMs: 2_000 });
    expect(res.healthy).toBe(false);
    if (!res.healthy) {
      expect(res.code).toBe("PUBLIC_KEY_FETCH_FAILED");
      expect(res.error).toContain("HTTP 500");
    }
  });

  it("fails closed on invalid inputs (null signer, non-positive timeout, empty challenge, malformed expectedPublicKey)", async () => {
    const kp = Keypair.random();
    const validSigner = new LocalKeypairSigner(kp.secret());

    const nullSignerRes = await checkKmsSigner(null as unknown as KmsSigner);
    expect(nullSignerRes.healthy).toBe(false);
    if (!nullSignerRes.healthy) expect(nullSignerRes.code).toBe("INVALID_INPUT");

    const badTimeoutRes = await checkKmsSigner(validSigner, { timeoutMs: 0 });
    expect(badTimeoutRes.healthy).toBe(false);
    if (!badTimeoutRes.healthy) expect(badTimeoutRes.code).toBe("INVALID_INPUT");

    const nanTimeoutRes = await checkKmsSigner(validSigner, { timeoutMs: Number.NaN });
    expect(nanTimeoutRes.healthy).toBe(false);
    if (!nanTimeoutRes.healthy) expect(nanTimeoutRes.code).toBe("INVALID_INPUT");

    const emptyChallengeRes = await checkKmsSigner(validSigner, { challenge: new Uint8Array(0) });
    expect(emptyChallengeRes.healthy).toBe(false);
    if (!emptyChallengeRes.healthy) expect(emptyChallengeRes.code).toBe("INVALID_INPUT");

    const badExpectedRes = await checkKmsSigner(validSigner, { expectedPublicKey: "not-a-key" });
    expect(badExpectedRes.healthy).toBe(false);
    if (!badExpectedRes.healthy) expect(badExpectedRes.code).toBe("INVALID_INPUT");
  });
});
