import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { keygen, MAX_KEYGEN_COUNT, type GeneratedKeypair } from "../src/index.ts";

describe("pactwright keygen command (#267)", () => {
  beforeEach(() => {
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
  });

  it("emits a single Ed25519 keypair in env format by default and parses cleanly with stellar-sdk", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    let diskWrites = 0;

    await keygen([], {
      writeFileImpl: () => {
        diskWrites += 1;
      },
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(errors).toHaveLength(0);
    expect(diskWrites).toBe(0);
    expect(process.exitCode).toBe(0);

    const lines = logs.join("\n").split("\n");
    const env = Object.fromEntries(lines.map((line) => line.split("=")));
    expect(env.STELLAR_PUBLIC_KEY).toMatch(/^G[A-Z2-7]{55}$/);
    expect(env.STELLAR_SECRET_KEY).toMatch(/^S[A-Z2-7]{55}$/);
    expect(env.ED25519_PUBLIC_KEY_HEX).toMatch(/^[0-9a-f]{64}$/);
    expect(env.ED25519_SECRET_KEY_HEX).toMatch(/^[0-9a-f]{64}$/);

    const parsed = Keypair.fromSecret(env.STELLAR_SECRET_KEY!);
    expect(parsed.publicKey()).toBe(env.STELLAR_PUBLIC_KEY);
    expect(Buffer.from(parsed.rawPublicKey()).toString("hex")).toBe(env.ED25519_PUBLIC_KEY_HEX);
    expect(Buffer.from(parsed.rawSecretKey()).toString("hex")).toBe(env.ED25519_SECRET_KEY_HEX);

    const fromRaw = Keypair.fromRawEd25519Seed(Buffer.from(env.ED25519_SECRET_KEY_HEX!, "hex"));
    expect(fromRaw.publicKey()).toBe(env.STELLAR_PUBLIC_KEY);
  });

  it("emits valid JSON for --format json and supports --count up to MAX_KEYGEN_COUNT", async () => {
    const singleLogs: string[] = [];
    await keygen(["--format", "json"], {
      log: (msg) => singleLogs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    const single = JSON.parse(singleLogs[0]!) as GeneratedKeypair;
    const kpSingle = Keypair.fromSecret(single.secretKey);
    expect(kpSingle.publicKey()).toBe(single.publicKey);
    expect(Buffer.from(kpSingle.rawPublicKey()).toString("hex")).toBe(single.publicKeyHex);
    expect(Buffer.from(kpSingle.rawSecretKey()).toString("hex")).toBe(single.secretKeyHex);

    const multiLogs: string[] = [];
    await keygen(["--format=json", `--count=${MAX_KEYGEN_COUNT}`], {
      log: (msg) => multiLogs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    const multi = JSON.parse(multiLogs[0]!) as { keypairs: GeneratedKeypair[] };
    expect(multi.keypairs).toHaveLength(MAX_KEYGEN_COUNT);
    const uniquePubs = new Set(multi.keypairs.map((k) => k.publicKey));
    expect(uniquePubs.size).toBe(MAX_KEYGEN_COUNT);
    for (const item of multi.keypairs) {
      expect(Keypair.fromSecret(item.secretKey).publicKey()).toBe(item.publicKey);
    }
  });

  it("emits numbered env keys when --count > 1 in env format", async () => {
    const logs: string[] = [];
    await keygen(["--format", "env", "--count", "2"], {
      log: (msg) => logs.push(msg),
      error: () => {},
    });
    expect(process.exitCode).toBe(0);
    const text = logs.join("\n");
    expect(text).toContain("KEYPAIR_1_PUBLIC_KEY=G");
    expect(text).toContain("KEYPAIR_1_SECRET_KEY=S");
    expect(text).toContain("KEYPAIR_2_PUBLIC_KEY=G");
    expect(text).toContain("KEYPAIR_2_SECRET_KEY=S");
  });

  it("writes keys to disk ONLY when --out is passed and enforces mode 0600", async () => {
    const writes: Array<{ path: string; data: string; mode: number }> = [];
    const logs: string[] = [];

    await keygen(["--format", "json", "--out", "/tmp/agent.json"], {
      writeFileImpl: (p, data, opts) => {
        writes.push({ path: p, data, mode: opts.mode });
      },
      log: (msg) => logs.push(msg),
      error: () => {},
    });

    expect(process.exitCode).toBe(0);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path).toBe("/tmp/agent.json");
    expect(writes[0]!.mode).toBe(0o600);
    const filePayload = JSON.parse(writes[0]!.data) as GeneratedKeypair;
    expect(Keypair.fromSecret(filePayload.secretKey).publicKey()).toBe(filePayload.publicKey);

    const summary = JSON.parse(logs[0]!) as { written: string; count: number; mode: string };
    expect(summary).toEqual({ written: "/tmp/agent.json", count: 1, mode: "0600" });
    expect(logs[0]).not.toContain(filePayload.secretKey);
  });

  it("prints help without generating or writing keys", async () => {
    const logs: string[] = [];
    let generated = 0;
    await keygen(["--help"], {
      generateKeypair: () => {
        generated += 1;
        return Keypair.random();
      },
      log: (msg) => logs.push(msg),
      error: () => {},
    });
    expect(generated).toBe(0);
    expect(logs.join("\n")).toContain("usage: pactwright keygen");
    expect(logs.join("\n")).toContain("0600");
  });

  it("rejects --count 0, --count 100, negative, and non-integer counts cleanly", async () => {
    for (const badCount of ["0", "100", "11", "-1", "2.5", "abc"]) {
      const errors: string[] = [];
      process.exitCode = 0;
      await keygen(["--count", badCount], {
        log: () => {},
        error: (msg) => errors.push(msg),
      });
      expect(process.exitCode, `expected exit 2 for --count ${badCount}`).toBe(2);
      expect(errors[0]).toContain("invalid --count");
    }
  });

  it("rejects invalid --format, missing --out path, unknown args, and disk write failures", async () => {
    const badFormatErrors: string[] = [];
    await keygen(["--format", "yaml"], {
      log: () => {},
      error: (msg) => badFormatErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(badFormatErrors[0]).toContain("invalid --format");

    process.exitCode = 0;
    const missingOutErrors: string[] = [];
    await keygen(["--out"], {
      log: () => {},
      error: (msg) => missingOutErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(missingOutErrors[0]).toContain("missing file path for --out");

    process.exitCode = 0;
    const unknownErrors: string[] = [];
    await keygen(["--bogus"], {
      log: () => {},
      error: (msg) => unknownErrors.push(msg),
    });
    expect(process.exitCode).toBe(2);
    expect(unknownErrors[0]).toContain("unknown argument");

    process.exitCode = 0;
    const writeErrors: string[] = [];
    await keygen(["--out=/readonly/keys.env"], {
      writeFileImpl: () => {
        throw new Error("EACCES: permission denied");
      },
      log: () => {},
      error: (msg) => writeErrors.push(msg),
    });
    expect(process.exitCode).toBe(1);
    expect(writeErrors[0]).toContain("EACCES");
  });
});
