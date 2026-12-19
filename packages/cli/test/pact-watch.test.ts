import { describe, expect, it, vi } from "vitest";
import { pactWatch } from "../src/index.ts";

function sequence(...steps: (string | number | Error)[]) {
  let i = 0;
  return vi.fn(async () => {
    const step = steps[Math.min(i++, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    if (typeof step === "number") return new Response("down", { status: step });
    return Response.json({ pactId: "p1", state: step });
  });
}

function run(args: string[], fetchImpl: ReturnType<typeof sequence>) {
  const out: string[] = [];
  const sleepImpl = vi.fn(async () => {});
  const promise = pactWatch(args, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleepImpl,
    studioUrl: "https://studio.example",
    log: (m) => out.push(m),
  });
  return { promise, out, sleepImpl };
}

describe("pactwright pact-watch (kit#265)", () => {
  it("logs each transition and stops on Settled", async () => {
    const f = sequence("Funded", "Funded", "Allowed", "Settled");
    const r = run(["p1"], f);
    await r.promise;
    expect(r.out).toEqual(["p1: Funded (+0ms)", "p1: Allowed (+4000ms)", "p1: Settled (+6000ms)"]);
    expect(r.sleepImpl).toHaveBeenCalledWith(2000);
    expect((f.mock.calls[0] as unknown[])[0]).toBe("https://studio.example/api/pacts/p1");
  });

  it("prints NDJSON with --json and stops on Released", async () => {
    const r = run(["p1", "--json", "--interval-ms", "10"], sequence("Funded", "Released"));
    await r.promise;
    expect(r.out.map((l) => JSON.parse(l))).toEqual([
      { pactId: "p1", state: "Funded", elapsedMs: 0 },
      { pactId: "p1", state: "Released", elapsedMs: 10 },
    ]);
  });

  it("exits immediately without sleeping when already terminal", async () => {
    const r = run(["p1"], sequence("Settled"));
    await r.promise;
    expect(r.sleepImpl).not.toHaveBeenCalled();
    expect(r.out).toEqual(["p1: Settled (+0ms)"]);
  });

  it("times out when the pact never settles", async () => {
    const r = run(["p1", "--interval-ms", "1000", "--timeout-ms", "3000"], sequence("Funded"));
    await expect(r.promise).rejects.toThrow(/timed out after 3000ms.*last state: Funded/);
    expect(r.sleepImpl).toHaveBeenCalledTimes(3);
  });

  it("never fabricates state on 503 or network errors and fails after the error budget", async () => {
    const r = run(["p1"], sequence(503, new Error("ECONNRESET"), 503));
    await expect(r.promise).rejects.toThrow(/3 consecutive failures/);
    expect(r.out).toEqual([]);
  });

  it("resets the error budget after a good read", async () => {
    const r = run(["p1"], sequence(503, 503, "Funded", 503, 503, "Settled"));
    await r.promise;
    expect(r.out).toEqual(["p1: Funded (+4000ms)", "p1: Settled (+10000ms)"]);
  });

  it("treats a response without a state as a failed read", async () => {
    const f = vi.fn(async () => Response.json({ pactId: "p1" }));
    const r = run(["p1", "--max-errors", "1"], f as unknown as ReturnType<typeof sequence>);
    await expect(r.promise).rejects.toThrow(/no state/);
  });

  it("rejects bad arguments", async () => {
    await expect(run([], sequence("Settled")).promise).rejects.toThrow(/usage/);
    await expect(run(["p1", "--interval-ms", "0"], sequence("Settled")).promise).rejects.toThrow(/positive integer/);
    await expect(run(["p1", "--timeout-ms", "abc"], sequence("Settled")).promise).rejects.toThrow(/positive integer/);
    await expect(run(["p1", "p2"], sequence("Settled")).promise).rejects.toThrow(/usage/);
  });
});
