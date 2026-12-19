import { describe, expect, it, vi } from "vitest";
import { dispute, isDisputeMilestone } from "../src/index.ts";

const file = JSON.stringify({
  terms: { pactId: "pact_1" },
  evidence: [{ type: "text", uri: "https://example.com/e.txt" }],
});

function deps(status = 200, body = '{"envelope":{}}') {
  const fetchImpl = vi.fn(async () => new Response(body, { status }));
  const out: string[] = [];
  return {
    fetchImpl,
    out,
    options: {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      readFileImpl: async () => file,
      log: (m: string) => out.push(m),
    },
  };
}

const base = ["--pact-id", "pact_1", "--evidence-file", "e.json", "--verifier-url", "https://v.example/"];

describe("pactwright dispute (kit#266)", () => {
  it("posts the dispute milestone to /v1/verdicts", async () => {
    const d = deps();
    await dispute([...base, "--milestone", "dispute-1", "--delivery-receipt", "rcpt"], d.options);
    expect(d.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = d.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://v.example/v1/verdicts");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      terms: { pactId: "pact_1" },
      evidence: [{ type: "text", uri: "https://example.com/e.txt" }],
      milestone: "dispute-1",
      deliveryReceipt: "rcpt",
    });
    expect(d.out[0]).toMatch(/submitted/);
  });

  it("prints JSON with --json", async () => {
    const d = deps();
    await dispute([...base, "--milestone", "dispute-2", "--json"], d.options);
    expect(JSON.parse(d.out[0]!)).toMatchObject({ pactId: "pact_1", milestone: "dispute-2", status: 200 });
  });

  it("rejects invalid milestones locally without a request", async () => {
    for (const m of ["dispute-0", "foo", "delivery", "dispute-", "dispute-01"]) {
      expect(isDisputeMilestone(m)).toBe(false);
      const d = deps();
      await expect(dispute([...base, "--milestone", m], d.options)).rejects.toThrow(/invalid milestone/);
      expect(d.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("fails closed on 4xx and 5xx answers", async () => {
    for (const status of [400, 409, 500, 503]) {
      const d = deps(status, '{"error":"nope"}');
      await expect(dispute([...base, "--milestone", "dispute-1"], d.options)).rejects.toThrow(/refused/);
      expect(d.out.join("\n")).not.toMatch(/submitted/);
    }
  });

  it("fails on missing flags, missing verifier URL and mismatched pact", async () => {
    const d = deps();
    await expect(dispute(["--pact-id", "pact_1", "--milestone", "dispute-1"], d.options)).rejects.toThrow(/usage/);
    const saved = process.env.VERIFIER_URL;
    delete process.env.VERIFIER_URL;
    await expect(
      dispute(["--pact-id", "pact_1", "--milestone", "dispute-1", "--evidence-file", "e.json"], d.options),
    ).rejects.toThrow(/no verifier URL/);
    if (saved !== undefined) process.env.VERIFIER_URL = saved;
    await expect(
      dispute(["--pact-id", "pact_2", "--milestone", "dispute-1", "--evidence-file", "e.json", "--verifier-url", "https://v"], d.options),
    ).rejects.toThrow(/not pact_2/);
    await expect(
      dispute([...base, "--milestone", "dispute-1"], { ...d.options, readFileImpl: async () => "{not json" }),
    ).rejects.toThrow(/could not read evidence file/);
    await expect(
      dispute([...base, "--milestone", "dispute-1"], { ...d.options, readFileImpl: async () => '{"terms":{"pactId":"pact_1"},"evidence":[]}' }),
    ).rejects.toThrow(/no "evidence"/);
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });
});
