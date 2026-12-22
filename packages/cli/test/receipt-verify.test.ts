import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildTree, receiptLeaf, toStroops, type Certificate } from "@pactwright-kit/core";
import { MAX_CERTIFICATE_BYTES, receiptVerify } from "../src/index.ts";

const RECEIPT_ANCHOR = "CCLPJIYCLB7N6A3W43I4T4H4G7Q3222222222222222222222222EDXZ";
const PACT_ID = "11".repeat(32);
const ENV_HASH = "22".repeat(32);

function makeCertificate(overrides?: Partial<Certificate>): Certificate {
  const toSeller = overrides?.toSeller ?? "1.25";
  const toBuyer = overrides?.toBuyer ?? "0.75";
  const transition = overrides?.transition ?? "settled";
  const ledger = 5_453_756;
  const envelopeHash = overrides?.envelopeHash ?? ENV_HASH;
  const leaf = receiptLeaf({
    pactId: PACT_ID,
    transition,
    toSeller: toStroops(toSeller),
    toBuyer: toStroops(toBuyer),
    envelopeHash,
    ledger,
  });

  const otherLeaf = "aa".repeat(32);
  const tree = buildTree([leaf, otherLeaf]);
  const proof = tree.proofs.get(leaf)!;

  return {
    pactId: PACT_ID,
    transition,
    toSeller,
    toBuyer,
    envelopeHash,
    leaf,
    leafInput: {
      transition,
      toSellerStroops: toStroops(toSeller).toString(),
      toBuyerStroops: toStroops(toBuyer).toString(),
      envelopeHash,
      ledger,
    },
    status: "anchored",
    proof,
    batchId: 7,
    root: tree.root,
    receiptAnchor: RECEIPT_ANCHOR,
    txs: [{ stage: "settled", hash: "33".repeat(32) }],
    ...overrides,
  };
}

describe("pactwright receipt-verify", () => {
  it("verifies a valid anchored certificate from a file and exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-cert-"));
    try {
      const certPath = join(dir, "cert.json");
      const cert = makeCertificate();
      writeFileSync(certPath, JSON.stringify(cert), "utf8");

      const logs: string[] = [];
      const errors: string[] = [];
      process.exitCode = 0;

      await receiptVerify([certPath], {
        log: (m) => logs.push(m),
        error: (m) => errors.push(m),
      });

      expect(process.exitCode).toBe(0);
      expect(errors).toHaveLength(0);
      expect(logs.join("\n")).toContain("Certificate verified offline");
      expect(logs.join("\n")).toContain("Anchored:   true");
      expect(logs.join("\n")).toContain(cert.root!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies a valid anchored certificate with --json output", async () => {
    const cert = makeCertificate();
    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["cert.json", "--json"], {
      readFileImpl: () => JSON.stringify(cert),
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(0);
    expect(errors).toHaveLength(0);
    expect(logs).toHaveLength(1);
    const out = JSON.parse(logs[0]!);
    expect(out).toMatchObject({
      valid: true,
      anchored: true,
      status: "anchored",
      pactId: PACT_ID,
      leaf: cert.leaf,
      root: cert.root,
      batchId: 7,
      leafValid: true,
      proofValid: true,
    });
  });

  it("validates a pending certificate schema + leaf and clearly reports anchored: false", async () => {
    const base = makeCertificate();
    const pending: Certificate = {
      ...base,
      status: "pending",
      proof: undefined,
      root: undefined,
      batchId: undefined,
    };

    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["pending.json", "--json"], {
      readFileImpl: () => JSON.stringify(pending),
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(0);
    expect(errors).toHaveLength(0);
    const out = JSON.parse(logs[0]!);
    expect(out).toMatchObject({
      valid: true,
      anchored: false,
      status: "pending",
      leafValid: true,
      proofValid: null,
    });

    const textLogs: string[] = [];
    await receiptVerify(["pending.json"], {
      readFileImpl: () => JSON.stringify(pending),
      log: (m) => textLogs.push(m),
      error: () => {},
    });
    expect(textLogs.join("\n")).toContain("Anchored:   false");
    expect(textLogs.join("\n")).toContain("pending");
  });

  it("reads certificate JSON from stdin when file argument is '-'", async () => {
    const cert = makeCertificate();
    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["-", "--json"], {
      stdinImpl: async () => JSON.stringify(cert),
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(0);
    expect(errors).toHaveLength(0);
    expect(JSON.parse(logs[0]!).valid).toBe(true);
  });

  it("fails with exit code 2 when toSeller amount is tampered", async () => {
    const cert = makeCertificate();
    const tampered: Certificate = { ...cert, toSeller: "9.99" };

    const logs: string[] = [];
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["tampered.json"], {
      readFileImpl: () => JSON.stringify(tampered),
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(2);
    expect(errors.join("\n")).toContain("toSeller");
    process.exitCode = 0;
  });

  it("fails with exit code 2 when both toSeller and leafInput are tampered against leaf", async () => {
    const cert = makeCertificate();
    const tampered: Certificate = {
      ...cert,
      toSeller: "9.99",
      leafInput: {
        ...cert.leafInput!,
        toSellerStroops: toStroops("9.99").toString(),
      },
    };

    const logs: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["tampered.json", "--json"], {
      readFileImpl: () => JSON.stringify(tampered),
      log: (m) => logs.push(m),
      error: () => {},
    });

    expect(process.exitCode).toBe(2);
    const out = JSON.parse(logs[0]!);
    expect(out.valid).toBe(false);
    expect(out.error).toContain("Leaf hash mismatch");
    process.exitCode = 0;
  });

  it("fails with exit code 2 when Merkle proof is tampered", async () => {
    const cert = makeCertificate();
    const badProof: Certificate = { ...cert, proof: ["ff".repeat(32)] };

    const logs: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["bad-proof.json", "--json"], {
      readFileImpl: () => JSON.stringify(badProof),
      log: (m) => logs.push(m),
      error: () => {},
    });

    expect(process.exitCode).toBe(2);
    const out = JSON.parse(logs[0]!);
    expect(out.valid).toBe(false);
    expect(out.proofValid).toBe(false);
    expect(out.error).toContain("Merkle proof");
    process.exitCode = 0;
  });

  it("fails with exit code 2 when anchored certificate is missing root or proof", async () => {
    const cert = makeCertificate({ proof: undefined });
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["missing-proof.json"], {
      readFileImpl: () => JSON.stringify(cert),
      log: () => {},
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(2);
    expect(errors.join("\n")).toContain("missing root or Merkle proof");
    process.exitCode = 0;
  });

  it("enforces 256 KiB file size cap before parsing and exits 1", async () => {
    let readCalled = false;
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["huge.json"], {
      statSizeImpl: () => MAX_CERTIFICATE_BYTES + 1,
      readFileImpl: () => {
        readCalled = true;
        return "{}";
      },
      log: () => {},
      error: (m) => errors.push(m),
    });

    expect(readCalled).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("256 KiB");
    process.exitCode = 0;
  });

  it("enforces 256 KiB cap on stdin input and exits 1", async () => {
    const errors: string[] = [];
    process.exitCode = 0;

    await receiptVerify(["-"], {
      stdinImpl: async () => Buffer.alloc(MAX_CERTIFICATE_BYTES + 1, 0x20),
      log: () => {},
      error: (m) => errors.push(m),
    });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("256 KiB");
    process.exitCode = 0;
  });

  it("fails with exit code 1 on malformed JSON, schema violation, missing file, or missing arg", async () => {
    const cases: Array<{ args: string[]; opts?: Parameters<typeof receiptVerify>[1]; match: string }> = [
      {
        args: ["bad.json"],
        opts: { readFileImpl: () => "{not json" },
        match: "Invalid certificate JSON",
      },
      {
        args: ["bad-schema.json"],
        opts: { readFileImpl: () => JSON.stringify({ pactId: "short" }) },
        match: "Certificate schema validation failed",
      },
      {
        args: [],
        opts: {},
        match: "usage: pactwright receipt-verify",
      },
      {
        args: ["--bogus"],
        opts: {},
        match: "Unknown option",
      },
    ];

    for (const c of cases) {
      const errors: string[] = [];
      process.exitCode = 0;
      await receiptVerify(c.args, {
        ...c.opts,
        log: () => {},
        error: (m) => errors.push(m),
      });
      expect(process.exitCode, c.match).toBe(1);
      expect(errors.join("\n"), c.match).toContain(c.match);
    }
    process.exitCode = 0;
  });

  it("prints help with --help and exits 0", async () => {
    const logs: string[] = [];
    process.exitCode = 0;
    await receiptVerify(["--help"], { log: (m) => logs.push(m), error: () => {} });
    expect(process.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("pactwright receipt-verify");
  });
});
