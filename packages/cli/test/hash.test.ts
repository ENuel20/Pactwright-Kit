import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { hash } from "../src/index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectorsDir = join(__dirname, "../../core/test/vectors/pactwright");

function loadVector<T>(filename: string): T {
  return JSON.parse(readFileSync(join(vectorsDir, filename), "utf8")) as T;
}

describe("pactwright hash", () => {
  it("computes nonce matching test-vectors/nonce.json (plain and --json)", async () => {
    interface NonceVector {
      cases: Array<{
        name: string;
        input: { idempotency_key: string };
        output: string;
      }>;
    }
    const vector = loadVector<NonceVector>("nonce.json");
    for (const c of vector.cases) {
      const plain: string[] = [];
      process.exitCode = 0;
      await hash(["nonce", "--key", c.input.idempotency_key], {
        log: (m) => plain.push(m),
        error: () => {},
      });
      expect(process.exitCode, c.name).toBe(0);
      expect(plain[0], c.name).toBe(c.output);

      const jsonLogs: string[] = [];
      await hash(["nonce", c.input.idempotency_key, "--json"], {
        log: (m) => jsonLogs.push(m),
        error: () => {},
      });
      expect(JSON.parse(jsonLogs[0]!), c.name).toEqual({
        mode: "nonce",
        idempotencyKey: c.input.idempotency_key,
        nonce: c.output,
      });
    }
  });

  it("computes pact-id matching test-vectors/pact_id.json (plain and --json)", async () => {
    interface PactIdVector {
      cases: Array<{
        name: string;
        input: {
          contract: string;
          buyer: string;
          seller: string;
          nonce: string;
          condition_hash: string;
        };
        output: string;
      }>;
    }
    const vector = loadVector<PactIdVector>("pact_id.json");
    for (const c of vector.cases) {
      const args = [
        "pact-id",
        "--contract",
        c.input.contract,
        "--buyer",
        c.input.buyer,
        "--seller",
        c.input.seller,
        "--nonce",
        c.input.nonce,
        "--condition-hash",
        c.input.condition_hash,
      ];

      const plain: string[] = [];
      process.exitCode = 0;
      await hash(args, {
        log: (m) => plain.push(m),
        error: () => {},
      });
      expect(process.exitCode, c.name).toBe(0);
      expect(plain[0], c.name).toBe(c.output);

      const jsonLogs: string[] = [];
      await hash([...args, "--json"], {
        log: (m) => jsonLogs.push(m),
        error: () => {},
      });
      expect(JSON.parse(jsonLogs[0]!), c.name).toMatchObject({
        mode: "pact-id",
        pactId: c.output,
      });
    }
  });

  it("computes condition hash matching test-vectors/condition_hash.json (plain, --json, and --file)", async () => {
    interface ConditionHashVector {
      cases: Array<{
        name: string;
        input: { condition: Record<string, unknown> };
        canonical?: string;
        output: string;
      }>;
    }
    const vector = loadVector<ConditionHashVector>("condition_hash.json");
    for (const c of vector.cases) {
      const jsonStr = JSON.stringify(c.input.condition);

      const plain: string[] = [];
      process.exitCode = 0;
      await hash(["condition", jsonStr], {
        log: (m) => plain.push(m),
        error: () => {},
      });
      expect(process.exitCode, c.name).toBe(0);
      expect(plain[0], c.name).toBe(c.output);

      const jsonLogs: string[] = [];
      await hash(["condition", "--file", "cond.json", "--json"], {
        readFileImpl: () => jsonStr,
        log: (m) => jsonLogs.push(m),
        error: () => {},
      });
      const parsed = JSON.parse(jsonLogs[0]!);
      expect(parsed.mode).toBe("condition");
      expect(parsed.conditionHash, c.name).toBe(c.output);
      if (c.canonical) {
        expect(parsed.canonical, c.name).toBe(c.canonical);
      }
    }
  });

  it("computes delivery digest matching test-vectors/delivery_receipt.json (plain and --json)", async () => {
    interface DeliveryVector {
      cases: Array<{
        name: string;
        input: {
          pact_id: string;
          body_sha256: string;
        };
        output: string;
      }>;
    }
    const vector = loadVector<DeliveryVector>("delivery_receipt.json");
    for (const c of vector.cases) {
      const args = [
        "delivery",
        "--pact-id",
        c.input.pact_id,
        "--body-sha256",
        c.input.body_sha256,
      ];

      const plain: string[] = [];
      process.exitCode = 0;
      await hash(args, {
        log: (m) => plain.push(m),
        error: () => {},
      });
      expect(process.exitCode, c.name).toBe(0);
      expect(plain[0], c.name).toBe(c.output);

      const jsonLogs: string[] = [];
      await hash([...args, "--json"], {
        log: (m) => jsonLogs.push(m),
        error: () => {},
      });
      expect(JSON.parse(jsonLogs[0]!), c.name).toEqual({
        mode: "delivery",
        pactId: c.input.pact_id,
        bodySha256: c.input.body_sha256,
        digest: c.output,
      });
    }
  });

  it("fails closed with exit 1 and field-level diagnostic on invalid StrKey address", async () => {
    interface PactIdVector {
      cases: Array<{
        input: {
          contract: string;
          buyer: string;
          seller: string;
          nonce: string;
          condition_hash: string;
        };
      }>;
    }
    const sample = loadVector<PactIdVector>("pact_id.json").cases[0]!.input;

    // Bad format address
    const errors: string[] = [];
    process.exitCode = 0;
    await hash(
      [
        "pact-id",
        "--contract",
        "NOT_A_STELLAR_ADDRESS",
        "--buyer",
        sample.buyer,
        "--seller",
        sample.seller,
        "--nonce",
        sample.nonce,
        "--condition-hash",
        sample.condition_hash,
      ],
      { log: () => {}, error: (m) => errors.push(m) },
    );
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--contract");

    // 56-char G... string with invalid StrKey CRC checksum
    const badChecksum = sample.buyer.slice(0, -1) + (sample.buyer.endsWith("A") ? "B" : "A");
    const jsonLogs: string[] = [];
    process.exitCode = 0;
    await hash(
      [
        "pact-id",
        "--contract",
        sample.contract,
        "--buyer",
        badChecksum,
        "--seller",
        sample.seller,
        "--nonce",
        sample.nonce,
        "--condition-hash",
        sample.condition_hash,
        "--json",
      ],
      { log: (m) => jsonLogs.push(m), error: () => {} },
    );
    expect(process.exitCode).toBe(1);
    const parsed = JSON.parse(jsonLogs[0]!);
    expect(parsed.field).toBe("buyer");
    expect(parsed.error).toContain("--buyer");
    process.exitCode = 0;
  });

  it("fails closed with exit 1 on malformed JSON condition, non-object condition, bad nonce, bad hex, or unknown mode", async () => {
    const cases: Array<{ args: string[]; expected: string }> = [
      { args: ["condition", "{bad json"], expected: "Invalid condition JSON" },
      { args: ["condition", "[1,2,3]"], expected: "expected a JSON object" },
      { args: ["condition"], expected: "Missing condition" },
      { args: ["nonce"], expected: "Missing idempotency key" },
      {
        args: ["delivery", "--pact-id", "short", "--body-sha256", "aa".repeat(32)],
        expected: "--pact-id",
      },
      {
        args: ["delivery", "--pact-id", "aa".repeat(32), "--body-sha256", "zz".repeat(32)],
        expected: "--body-sha256",
      },
      { args: ["bogus-mode"], expected: "Unknown hash mode" },
      { args: [], expected: "Missing mode" },
    ];

    for (const c of cases) {
      const errors: string[] = [];
      process.exitCode = 0;
      await hash(c.args, {
        log: () => {},
        error: (m) => errors.push(m),
      });
      expect(process.exitCode, c.expected).toBe(1);
      expect(errors.join("\n"), c.expected).toContain(c.expected);
    }
    process.exitCode = 0;
  });

  it("prints help with --help and exits 0", async () => {
    const logs: string[] = [];
    process.exitCode = 0;
    await hash(["--help"], { log: (m) => logs.push(m), error: () => {} });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("pactwright hash");
  });
});
