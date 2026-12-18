import { describe, expect, it } from "vitest";
import { Keypair } from "@pactwright-kit/witness-core";
import { redactSecrets } from "../../src/privacy/secret-redactor.ts";

const secret = Keypair.random().secret();
const publicKey = Keypair.random().publicKey();
const contract = "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6";
const hash = "ab".repeat(32);

describe("secret-redactor", () => {
  it("redacts Stellar secret keys, bearer tokens, JWTs, AWS keys and GitHub tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature_part";
    const input = `key=${secret} Bearer tok_ABC.123 AKIAABCDEFGHIJKLMNOP ${jwt} ghp_${"a".repeat(36)}`;
    const r = redactSecrets(input);
    expect(r.counts).toEqual({ stellarSecretKey: 1, bearerToken: 1, jwt: 1, awsAccessKey: 1, githubToken: 1 });
    expect(r.total).toBe(5);
    expect(r.redacted).not.toContain(secret);
    expect(r.redacted).not.toContain(jwt);
    expect(r.redacted).toContain("[REDACTED_STELLAR_SECRET]");
    expect(r.redacted).toContain("Bearer [REDACTED_BEARER_TOKEN]");
  });

  it("redacts multiple secrets and secrets embedded in JSON string values", () => {
    const input = JSON.stringify({ note: `one ${secret} and ${secret}`, auth: `Bearer abc.def` });
    const r = redactSecrets(input);
    expect(r.counts.stellarSecretKey).toBe(2);
    expect(r.counts.bearerToken).toBe(1);
    expect(r.redacted).not.toContain(secret);
    expect(JSON.parse(r.redacted).note).toBe("one [REDACTED_STELLAR_SECRET] and [REDACTED_STELLAR_SECRET]");
  });

  it("preserves public keys, contract IDs and 64-hex pact hashes", () => {
    const input = `${publicKey} ${contract} ${hash}`;
    const r = redactSecrets(input);
    expect(r.total).toBe(0);
    expect(r.redacted).toBe(input);
  });

  it("fails closed for non-string input", () => {
    expect(() => redactSecrets(42 as unknown as string)).toThrow(TypeError);
  });
});
