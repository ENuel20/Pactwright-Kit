import { describe, expect, it } from "vitest";
import { USDC_DECIMALS, fromStroops, toStroops } from "../src/amounts.ts";

/** i64 and i128 bounds, as stroops (the on-chain amount is i128; i64 is where a 64-bit port would break). */
const I64_MAX = (1n << 63n) - 1n;
const I128_MAX = (1n << 127n) - 1n;
const I128_MIN = -(1n << 127n);

/** Deterministic generator (mulberry32), so a failing case reproduces from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A uniformly random bigint in [0, max], built from 32-bit chunks. */
function randomBelow(next: () => number, max: bigint): bigint {
  const bits = max.toString(2).length;
  let value = 0n;
  for (let i = 0; i < bits; i += 32) value = (value << 32n) | BigInt(Math.floor(next() * 4294967296));
  return value % (max + 1n);
}

/** The one canonical decimal form: no leading zeros, no trailing fractional zeros, no bare point. */
const CANONICAL = /^-?(0|[1-9]\d*)(\.\d{0,6}[1-9])?$/;

describe("toStroops: exact values", () => {
  it("uses seven decimals", () => {
    expect(USDC_DECIMALS).toBe(7);
  });

  it.each([
    ["0", 0n],
    ["0.0", 0n],
    ["0.0000000", 0n],
    ["0000", 0n],
    ["0.0000001", 1n],
    ["0.000001", 10n],
    ["0.1", 1_000_000n],
    ["0.9999999", 9_999_999n],
    ["1", 10_000_000n],
    ["1.0000001", 10_000_001n],
    ["9999999999", 99_999_999_990_000_000n],
  ])("%s is %s stroops", (decimal, stroops) => {
    expect(toStroops(decimal)).toBe(stroops);
  });

  it("ignores leading zeros in the whole part", () => {
    expect(toStroops("00.5")).toBe(5_000_000n);
    expect(toStroops("000123.4")).toBe(1_234_000_000n);
    expect(toStroops("0000000000000000000001")).toBe(10_000_000n);
  });

  it("ignores trailing zeros in the fraction", () => {
    expect(toStroops("1.2000000")).toBe(toStroops("1.2"));
    expect(toStroops("1.2500000")).toBe(toStroops("1.25"));
    expect(toStroops("0.0000010")).toBe(10n);
    expect(toStroops("100.0000000")).toBe(1_000_000_000n);
  });

  it("keeps a fraction's leading zeros significant", () => {
    expect(toStroops("1.05")).toBe(10_500_000n);
    expect(toStroops("1.005")).toBe(10_050_000n);
    expect(toStroops("1.0000005")).toBe(10_000_005n);
  });
});

describe("toStroops: rejections", () => {
  it.each(["0.00000001", "1.12345678", "1.00000000", "0.0000000000000000001", "1.5000000000"])(
    "rejects more than seven decimals, even when the extra digits are zeros: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each(["1e3", "1E3", "1e-7", "1e+3", "1.5e2", "0e0", "1e", "e3", "5E-1"])(
    "rejects scientific notation: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each([
    " 1",
    "1 ",
    " 1 ",
    "1 .5",
    "1. 5",
    "1\n",
    "\n1",
    "1\r\n",
    "\t1",
    "1\t",
    String.fromCharCode(0x00a0)+"1",
    "1"+String.fromCharCode(0x00a0),
    String.fromCharCode(0x2003)+"1",
    String.fromCharCode(0x200b)+"1",
    String.fromCharCode(0xfeff)+"1",
    "1"+String.fromCharCode(0x2028),
  ])("rejects whitespace and invisible characters: %j", (bad) => {
    expect(() => toStroops(bad)).toThrow(/invalid amount/);
  });

  it.each(["-1", "-0", "-0.0", "-0.0000001", "-1.5", "--1", "-", "+1", "+0", "+1.5", "1-", "(1)"])(
    "rejects signs: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each([".5", "5.", ".", "..", "1..5", "1.2.3", "0.", ".0", "-.5", "1.e2"])(
    "rejects a malformed decimal point: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each(["1_000", "1_0", "_1", "1_", "1,000", "1,5", "1'000", "1 000"])(
    "rejects digit separators: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each(["", "NaN", "nan", "Infinity", "-Infinity", "+Infinity", "inf", "null", "undefined", "true", "abc", "1a", "a1", "$1", "1 USDC"])(
    "rejects non-numeric text: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it.each(["0x10", "0X10", "0b101", "0o7", "0xff", "010x", "1n"])("rejects other radixes and suffixes: %j", (bad) => {
    expect(() => toStroops(bad)).toThrow(/invalid amount/);
  });

  it.each([String.fromCharCode(0xff11), String.fromCharCode(0x0661)+String.fromCharCode(0x0662), String.fromCharCode(0x2460), "1"+String.fromCharCode(0xff0e)+"5", String.fromCharCode(0x00bd), String.fromCharCode(0x0967)])(
    "rejects digits that are not ASCII: %j",
    (bad) => expect(() => toStroops(bad)).toThrow(/invalid amount/),
  );

  it("names the offending input and the allowed precision in the error", () => {
    expect(() => toStroops("1e3")).toThrow('invalid amount "1e3": expected up to 7 decimals');
    expect(() => toStroops("")).toThrow('invalid amount "": expected up to 7 decimals');
  });
});

describe("toStroops: upper bounds", () => {
  it("accepts the first stroop above the signed 64-bit maximum: this module's range is i128, not i64", () => {
    expect(toStroops("922337203685.4775807")).toBe(I64_MAX);
    expect(toStroops("922337203685.4775808")).toBe(I64_MAX + 1n);
    expect(toStroops("922337203685.4775809")).toBe(I64_MAX + 2n);
  });

  it("accepts the unsigned 64-bit boundary and values far above it", () => {
    expect(toStroops("1844674407370.9551615")).toBe((1n << 64n) - 1n);
    expect(toStroops("1844674407370.9551616")).toBe(1n << 64n);
    expect(toStroops("99999999999999999999")).toBe(999_999_999_999_999_999_990_000_000n);
  });

  it("accepts exactly the i128 maximum and rejects one stroop above it", () => {
    expect(toStroops("17014118346046923173168730371588.4105727")).toBe(I128_MAX);
    expect(() => toStroops("17014118346046923173168730371588.4105728")).toThrow("exceeds i128");
  });

  it("rejects a whole part that overflows i128 whatever its fraction", () => {
    expect(() => toStroops("17014118346046923173168730371589")).toThrow("exceeds i128");
    expect(() => toStroops("17014118346046923173168730371589.0000000")).toThrow("exceeds i128");
    expect(() => toStroops("340282366920938463463374607431768211456")).toThrow("exceeds i128");
    expect(() => toStroops("9".repeat(60))).toThrow("exceeds i128");
  });

  it("does not lose precision on a very long, still valid, digit string", () => {
    expect(toStroops(`${"0".repeat(500)}1.0000001`)).toBe(10_000_001n);
  });
});

describe("fromStroops: exact values", () => {
  it.each([
    [0n, "0"],
    [1n, "0.0000001"],
    [9n, "0.0000009"],
    [10n, "0.000001"],
    [1_000_000n, "0.1"],
    [9_999_999n, "0.9999999"],
    [10_000_000n, "1"],
    [10_000_001n, "1.0000001"],
    [100_000_000n, "10"],
    [1_000_000_000n, "100"],
    [12_345_678_901n, "1234.5678901"],
  ])("%s stroops is %s", (stroops, decimal) => {
    expect(fromStroops(stroops)).toBe(decimal);
  });

  it("never prints an exponent, however large", () => {
    expect(fromStroops(10n ** 30n)).toBe("100000000000000000000000");
    expect(fromStroops(I128_MAX)).not.toMatch(/e/i);
    expect(fromStroops(1n)).not.toMatch(/e/i);
  });

  it("prints the i128 bounds exactly", () => {
    expect(fromStroops(I128_MAX)).toBe("17014118346046923173168730371588.4105727");
    expect(fromStroops(I128_MIN)).toBe("-17014118346046923173168730371588.4105728");
  });

  it("prints the 64-bit boundaries exactly", () => {
    expect(fromStroops(I64_MAX)).toBe("922337203685.4775807");
    expect(fromStroops(I64_MAX + 1n)).toBe("922337203685.4775808");
    expect(fromStroops(1n << 64n)).toBe("1844674407370.9551616");
  });
});

describe("fromStroops: negatives are refund deltas, not parseable amounts", () => {
  it.each([
    [-1n, "-0.0000001"],
    [-10_000_000n, "-1"],
    [-25_000_000n, "-2.5"],
    [-9_999_999n, "-0.9999999"],
    [-(I64_MAX + 1n), "-922337203685.4775808"],
  ])("formats %s as %s", (stroops, decimal) => {
    expect(fromStroops(stroops)).toBe(decimal);
  });

  it("formats zero without a sign", () => {
    expect(fromStroops(-0n)).toBe("0");
  });

  it("is not the inverse of toStroops for a negative: the formatted delta is refused when parsed back", () => {
    for (const delta of [-1n, -10_000_000n, I128_MIN]) {
      expect(() => toStroops(fromStroops(delta))).toThrow(/invalid amount/);
    }
  });
});

describe("fromStroops: out of range", () => {
  it("rejects one stroop beyond either i128 bound", () => {
    expect(() => fromStroops(I128_MAX + 1n)).toThrow("stroops outside i128 range");
    expect(() => fromStroops(I128_MIN - 1n)).toThrow("stroops outside i128 range");
  });

  it("rejects values far outside, in both directions", () => {
    expect(() => fromStroops(1n << 200n)).toThrow("stroops outside i128 range");
    expect(() => fromStroops(-(1n << 200n))).toThrow("stroops outside i128 range");
  });
});

describe("round trips", () => {
  it.each([
    ["0", "0"],
    ["0.0", "0"],
    ["0.0000000", "0"],
    ["00", "0"],
    ["1.0", "1"],
    ["1.00", "1"],
    ["01.10", "1.1"],
    ["0.5000000", "0.5"],
    ["0.0000010", "0.000001"],
    ["100.0100000", "100.01"],
    ["0001.0000001", "1.0000001"],
    ["922337203685.4775808", "922337203685.4775808"],
    ["17014118346046923173168730371588.4105727", "17014118346046923173168730371588.4105727"],
  ])("fromStroops(toStroops(%j)) normalizes to %j", (input, canonical) => {
    expect(fromStroops(toStroops(input))).toBe(canonical);
  });

  it("is idempotent: normalizing a normalized amount changes nothing", () => {
    for (const input of ["1.50", "007.0100", "0.0000001", "922337203685.4775808"]) {
      const once = fromStroops(toStroops(input));
      expect(fromStroops(toStroops(once))).toBe(once);
    }
  });

  it("round-trips stroops exactly across, and just either side of, the 64-bit and i128 boundaries", () => {
    const edges = [0n, 1n, 9_999_999n, 10_000_000n, 10_000_001n, I64_MAX - 1n, I64_MAX, I64_MAX + 1n, (1n << 64n) - 1n, 1n << 64n, I128_MAX - 1n, I128_MAX];
    for (const stroops of edges) expect(toStroops(fromStroops(stroops))).toBe(stroops);
  });

  it("round-trips every power of two and ten up to i128", () => {
    for (let bit = 0n; bit < 127n; bit++) expect(toStroops(fromStroops(1n << bit))).toBe(1n << bit);
    for (let digits = 0n; digits < 38n; digits++) expect(toStroops(fromStroops(10n ** digits))).toBe(10n ** digits);
  });
});

describe("properties over seeded random inputs", () => {
  const runs = 200;

  it("toStroops(fromStroops(n)) === n for random n in [0, i128 max], and the text is canonical", () => {
    const next = rng(0x5eed1);
    for (let i = 0; i < runs; i++) {
      const stroops = randomBelow(next, I128_MAX);
      const text = fromStroops(stroops);
      expect(text).toMatch(CANONICAL);
      expect(toStroops(text)).toBe(stroops);
    }
  });

  it("toStroops(fromStroops(n)) === n for random n around the 64-bit range", () => {
    const next = rng(0x5eed2);
    for (let i = 0; i < runs; i++) {
      const stroops = randomBelow(next, (1n << 66n) - 1n);
      expect(toStroops(fromStroops(stroops))).toBe(stroops);
    }
  });

  it("fromStroops(toStroops(x)) is canonical, and equal to x when x is already canonical, for random decimals", () => {
    const next = rng(0x5eed3);
    for (let i = 0; i < runs; i++) {
      const whole = randomBelow(next, 10n ** BigInt(1 + Math.floor(next() * 30)));
      const places = Math.floor(next() * (USDC_DECIMALS + 1));
      const fraction = places === 0 ? "" : `.${randomBelow(next, 10n ** BigInt(places) - 1n).toString().padStart(places, "0")}`;
      const input = `${whole}${fraction}`;
      const normalized = fromStroops(toStroops(input));
      expect(normalized).toMatch(CANONICAL);
      // Same value: padding the input to seven places reaches the same stroops.
      expect(toStroops(normalized)).toBe(toStroops(input));
      if (CANONICAL.test(input)) expect(normalized).toBe(input);
    }
  });

  it("is order-preserving: a < b exactly when toStroops(a) < toStroops(b)", () => {
    const next = rng(0x5eed4);
    for (let i = 0; i < runs; i++) {
      const a = randomBelow(next, I64_MAX * 4n);
      const b = randomBelow(next, I64_MAX * 4n);
      expect(a < b).toBe(toStroops(fromStroops(a)) < toStroops(fromStroops(b)));
      expect(a === b).toBe(fromStroops(a) === fromStroops(b));
    }
  });

  it("is additive in stroops: parsing the sum's text equals the sum of the parsed parts", () => {
    const next = rng(0x5eed5);
    for (let i = 0; i < runs; i++) {
      const a = randomBelow(next, I128_MAX / 2n);
      const b = randomBelow(next, I128_MAX / 2n);
      expect(toStroops(fromStroops(a + b))).toBe(toStroops(fromStroops(a)) + toStroops(fromStroops(b)));
    }
  });

  it("appending an eighth decimal to any valid amount makes it invalid", () => {
    const next = rng(0x5eed6);
    for (let i = 0; i < runs; i++) {
      const text = fromStroops(randomBelow(next, I64_MAX));
      const withFraction = text.includes(".") ? text.padEnd(text.indexOf(".") + 1 + USDC_DECIMALS, "0") : `${text}.${"0".repeat(USDC_DECIMALS)}`;
      expect(() => toStroops(`${withFraction}0`)).toThrow(/invalid amount/);
    }
  });

  it("prefixing a sign, a space or an exponent to any valid amount makes it invalid", () => {
    const next = rng(0x5eed7);
    for (let i = 0; i < runs; i++) {
      const text = fromStroops(randomBelow(next, I64_MAX));
      for (const bad of [`-${text}`, `+${text}`, ` ${text}`, `${text} `, `${text}e0`, `${text}\n`]) {
        expect(() => toStroops(bad)).toThrow(/invalid amount/);
      }
    }
  });
});
