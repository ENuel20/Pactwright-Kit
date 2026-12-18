import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { Keypair } from "@stellar/stellar-base";
import { signEnvelope, type UnsignedEnvelope } from "@pactwright-kit/witness-core";
import { pact, verify } from "../src/index.ts";

describe("Pactwright CLI --json output (kit#143)", () => {
  const verifierKeypair = Keypair.random();

  const validUnsigned: UnsignedEnvelope = {
    agreementId: "pact_json_01",
    milestoneId: "m_final",
    verifier: verifierKeypair.publicKey(),
    verifierType: "model_evaluator",
    criteria: [
      {
        id: "crit_1",
        verifier: verifierKeypair.publicKey(),
        result: "PASS",
        code: "OK",
        reason: "Schema check passed",
        mandatory: true,
      },
    ],
    evidence: [],
    verdict: {
      decision: "ALLOW",
      reasons: ["OK"],
      policyVersion: "1",
    },
    timestamp: new Date().toISOString(),
    conditionHash: "0b".repeat(32),
  };

  const validEnvelope = signEnvelope(validUnsigned, verifierKeypair);

  describe("verify --json", () => {
    it("prints exactly one JSON object on stdout on success and nothing on stderr", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await verify([JSON.stringify(validEnvelope), "--json"], {
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(parsed).toEqual({
        verified: true,
        verifier: verifierKeypair.publicKey(),
        decision: "ALLOW",
        reasons: ["OK"],
        proofHash: validEnvelope.proofHash,
      });
      expect(process.exitCode).toBe(0);
    });

    it("accepts --json before the target argument", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await verify(["--json", JSON.stringify(validEnvelope)], {
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!).verified).toBe(true);
    });

    it("prints { error } JSON and sets exit code 1 when verification fails", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;
      const tampered = { ...validEnvelope, signature: Buffer.from("bad_sig").toString("base64") };

      await verify([JSON.stringify(tampered), "--json"], {
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(typeof parsed.error).toBe("string");
      expect(parsed.error).toContain("Verification failed");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    });

    it("prints { error } JSON and sets exit code 1 when verifier HTTP fetch fails", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await verify(["missing-ref", "--json"], {
        verifierUrl: "http://verifier.test",
        fetchImpl: async () => new Response("not found", { status: 404, statusText: "Not Found" }),
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(parsed.error).toContain("HTTP 404");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    });

    it("prints { error } JSON and sets exit code 2 when target is missing", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await verify(["--json"], {
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!).error).toContain("usage: pactwright verify");
      expect(process.exitCode).toBe(2);
      process.exitCode = 0;
    });

    it("documents --json in verify --help without fetching", async () => {
      const logs: string[] = [];
      await verify(["--help"], {
        fetchImpl: async () => {
          throw new Error("--help must not fetch");
        },
        log: (msg) => logs.push(msg),
        error: () => {},
      });

      expect(logs.join("\n")).toContain("--json");
    });
  });

  describe("pact --json", () => {
    it("prints exactly one JSON object on stdout on success and nothing on stderr", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      const pactId = "11".repeat(32);
      process.exitCode = 0;

      await pact([pactId, "--json"], {
        studioUrl: "http://studio.test",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              pactId,
              state: "funded",
              mode: "escrow",
              buyer: "GBUYER",
              seller: "GSELLER",
              timeline: [{ stage: "opened", timestamp: "2026-10-29T00:00:00Z" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toEqual({
        pactId,
        state: "funded",
        mode: "escrow",
        buyer: "GBUYER",
        seller: "GSELLER",
        timeline: [{ stage: "opened", timestamp: "2026-10-29T00:00:00Z" }],
      });
      expect(process.exitCode).toBe(0);
    });

    it("prints { error, pactId, state: unknown } and exits 1 when fetch returns non-2xx", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      const pactId = "22".repeat(32);
      process.exitCode = 0;

      await pact(["--json", pactId], {
        studioUrl: "http://studio.test",
        fetchImpl: async () =>
          new Response("nope", { status: 503, statusText: "Service Unavailable" }),
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(parsed.pactId).toBe(pactId);
      expect(parsed.state).toBe("unknown");
      expect(parsed.error).toContain("503");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    });

    it("prints { error, pactId, state: unknown } and exits 1 on transport error", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      const pactId = "33".repeat(32);
      process.exitCode = 0;

      await pact([pactId, "--json"], {
        studioUrl: "http://studio.test",
        fetchImpl: (async () => {
          throw new Error("getaddrinfo ENOTFOUND studio.test");
        }) as typeof fetch,
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(parsed.state).toBe("unknown");
      expect(parsed.error).toContain("ENOTFOUND");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    });

    it("prints { error } and exits 2 when pactId is missing", async () => {
      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await pact(["--json"], {
        log: (msg) => logs.push(msg),
        error: (msg) => errors.push(msg),
      });

      expect(errors).toHaveLength(0);
      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!).error).toContain("usage: pactwright pact");
      expect(process.exitCode).toBe(2);
      process.exitCode = 0;
    });

    it("documents --json in pact --help", async () => {
      const logs: string[] = [];
      await pact(["--help"], {
        fetchImpl: async () => {
          throw new Error("--help must not fetch");
        },
        log: (msg) => logs.push(msg),
        error: () => {},
      });

      expect(logs.join("\n")).toContain("--json");
    });
  });

  describe("CLI binary --json & --help subprocess checks", () => {
    const cliBin = path.resolve(__dirname, "../dist/index.js");

    it("documents --json in top-level --help", () => {
      const res = spawnSync(process.execPath, [cliBin, "--help"], { encoding: "utf8" });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("--json");
    }, 15_000);

    it("prints single JSON object on stdout and preserves exit code 1 on verify --json failure", () => {
      const tampered = { ...validEnvelope, signature: Buffer.from("bad_sig").toString("base64") };
      const res = spawnSync(
        process.execPath,
        [cliBin, "verify", JSON.stringify(tampered), "--json"],
        {
          encoding: "utf8",
        },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.error).toContain("Verification failed");
    }, 15_000);

    it("prints single JSON object on stdout and preserves exit code 2 on missing arg", () => {
      const res = spawnSync(process.execPath, [cliBin, "pact", "--json"], { encoding: "utf8" });
      expect(res.status).toBe(2);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.error).toContain("usage: pactwright pact");
    }, 15_000);
  });
});
