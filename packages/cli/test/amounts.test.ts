import { describe, expect, it } from "vitest";
import { amounts } from "../src/index.ts";

async function run(args: string[]): Promise<string[]> {
  const out: string[] = [];
  await amounts(args, { log: (m) => out.push(m) });
  return out;
}

describe("pactwright amounts (kit#264)", () => {
  it("converts decimals to stroops exactly", async () => {
    expect(await run(["to-stroops", "1.25"])).toEqual(["12500000"]);
    expect(await run(["to-stroops", "0.0000001"])).toEqual(["1"]);
    expect(await run(["to-stroops", "100"])).toEqual(["1000000000"]);
  });

  it("converts stroops to decimals exactly", async () => {
    expect(await run(["from-stroops", "12500000"])).toEqual(["1.25"]);
    expect(await run(["from-stroops", "1"])).toEqual(["0.0000001"]);
    expect(await run(["from-stroops", "0"])).toEqual(["0"]);
  });

  it("rejects more than 7 decimals and scientific notation", async () => {
    await expect(run(["to-stroops", "1.00000001"])).rejects.toThrow(/invalid amount/);
    await expect(run(["to-stroops", "1e-7"])).rejects.toThrow(/invalid amount/);
    await expect(run(["to-stroops", "-1"])).rejects.toThrow(/invalid amount/);
  });

  it("rejects non-integer stroops and out-of-range values", async () => {
    await expect(run(["from-stroops", "1.5"])).rejects.toThrow(/expected an integer/);
    await expect(run(["from-stroops", "1e7"])).rejects.toThrow(/expected an integer/);
    await expect(run(["from-stroops", (1n << 127n).toString()])).rejects.toThrow(/i128/);
  });

  it("rejects unknown directions and missing values", async () => {
    await expect(run(["to-usd", "1"])).rejects.toThrow(/usage/);
    await expect(run(["to-stroops"])).rejects.toThrow(/usage/);
    await expect(run([])).rejects.toThrow(/usage/);
  });
});
