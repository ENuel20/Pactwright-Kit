import { describe, expect, it } from "vitest";
import { luhnValid, redactPii } from "../../src/privacy/pii-redactor.ts";

describe("pii-redactor", () => {
  it("redacts emails, E.164 phones, Luhn-valid cards and IPv4 addresses with counts", () => {
    const r = redactPii("mail a@example.com phone +14155552671 card 4111 1111 1111 1111 ip 192.168.1.10");
    expect(r.counts).toEqual({ email: 1, phone: 1, creditCard: 1, ipv4: 1 });
    expect(r.redacted).toBe("mail [REDACTED_EMAIL] phone [REDACTED_PHONE] card [REDACTED_CARD] ip [REDACTED_IP]");
  });

  it("does not falsely redact 16-digit IDs that fail Luhn", () => {
    expect(luhnValid("4111 1111 1111 1112")).toBe(false);
    const r = redactPii("order 4111111111111112 total 4111111111111111");
    expect(r.counts.creditCard).toBe(1);
    expect(r.redacted).toBe("order 4111111111111112 total [REDACTED_CARD]");
  });

  it("respects per-rule toggles", () => {
    const input = "a@example.com +14155552671 4111111111111111 10.0.0.1";
    const r = redactPii(input, { email: false, ipv4: false });
    expect(r.redacted).toContain("a@example.com");
    expect(r.redacted).toContain("10.0.0.1");
    expect(r.redacted).toContain("[REDACTED_PHONE]");
    expect(r.redacted).toContain("[REDACTED_CARD]");
    expect(r.counts).toEqual({ email: 0, phone: 1, creditCard: 1, ipv4: 0 });
  });

  it("fails closed for non-string input", () => {
    expect(() => redactPii(null as unknown as string)).toThrow(TypeError);
  });
});
