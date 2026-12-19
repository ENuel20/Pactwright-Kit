import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import { WalletPollar } from "../src/index.ts";

describe("WalletPollar fail-closed contract suite (P7-13, #288)", () => {
  const principalAddress = Keypair.random().publicKey();
  const agentAddress = Keypair.random().publicKey();
  const otherAddress = Keypair.random().publicKey();
  const pollarApiUrl = "https://pollar.mock.internal";
  const unsignedEntry = "AAAA_UNSIGNED_SOROBAN_AUTH_ENTRY_XDR";

  it("signs authorization entry and forwards session header and payload on 200 OK", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(`${pollarApiUrl}/v1/sessions/sign-auth`);
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["X-Pollar-Session"]).toBe("sess_valid_123");

      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        principal: principalAddress,
        agent: agentAddress,
        auth_entry: unsignedEntry,
      });

      return new Response(
        JSON.stringify({
          signed_entry: "SIGNED_ED25519_AUTH_SIGNATURE_BASE64",
          public_key: agentAddress,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const wallet = new WalletPollar({
      principalAddress,
      agentAddress,
      sessionId: "sess_valid_123",
      pollarApiUrl: `${pollarApiUrl}/`,
      fetchImpl,
    });

    expect(wallet.address()).toBe(agentAddress);
    expect(wallet.getPrincipalAddress()).toBe(principalAddress);

    const signed = await wallet.signAuthEntry(unsignedEntry);
    expect(signed).toBe("SIGNED_ED25519_AUTH_SIGNATURE_BASE64");
    expect(signed).not.toBe(unsignedEntry);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws when Pollar returns 200 OK with missing signature field (never returns unsigned entry)", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }) as unknown as typeof fetch;

    const wallet = new WalletPollar({
      principalAddress,
      agentAddress,
      pollarApiUrl,
      fetchImpl,
    });

    await expect(wallet.signAuthEntry(unsignedEntry)).rejects.toThrow(Error);
    await expect(wallet.signAuthEntry(unsignedEntry)).rejects.toThrow(
      /Pollar could not sign the auth entry: Pollar returned no signed entry/,
    );
  });

  it("throws when Pollar returns empty, whitespace, or non-string signature", async () => {
    const badSignatures = [
      { signed_entry: "" },
      { signed_entry: "   " },
      { signed_entry: null },
      { signed_entry: 12345 },
      { signed_entry: { sig: "abc" } },
    ];

    for (const payload of badSignatures) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as unknown as typeof fetch;

      const wallet = new WalletPollar({
        principalAddress,
        agentAddress,
        pollarApiUrl,
        fetchImpl,
      });

      await expect(wallet.signAuthEntry(unsignedEntry)).rejects.toThrow(
        /Pollar could not sign the auth entry: Pollar returned no signed entry/,
      );
    }
  });

  it("throws explicit Error with cause on HTTP 502 and other non-2xx responses", async () => {
    for (const status of [400, 401, 403, 500, 502, 503]) {
      const fetchImpl = vi.fn(async () => {
        return new Response("gateway error", { status });
      }) as unknown as typeof fetch;

      const wallet = new WalletPollar({
        principalAddress,
        agentAddress,
        pollarApiUrl,
        fetchImpl,
      });

      let caught: unknown;
      try {
        await wallet.signAuthEntry(unsignedEntry);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const error = caught as Error;
      expect(error.message).toContain(`Pollar session rejected signAuthEntry (${status})`);
      expect(error.cause).toBeInstanceOf(Error);
    }
  });

  it("throws explicit Error with cause on network timeout", async () => {
    const timeoutErr = new DOMException("Request timed out", "AbortError");
    const fetchImpl = vi.fn(async () => {
      throw timeoutErr;
    }) as unknown as typeof fetch;

    const wallet = new WalletPollar({
      principalAddress,
      agentAddress,
      pollarApiUrl,
      fetchImpl,
    });

    let caught: unknown;
    try {
      await wallet.signAuthEntry(unsignedEntry);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message).toContain("Pollar could not sign the auth entry");
    expect(error.cause).toBe(timeoutErr);
  });

  it("throws when Pollar returns malformed JSON or non-object payload", async () => {
    const badBodies = ["not-json", "", "null", "[]", '"SIGNED"'];

    for (const body of badBodies) {
      const fetchImpl = vi.fn(async () => {
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch;

      const wallet = new WalletPollar({
        principalAddress,
        agentAddress,
        pollarApiUrl,
        fetchImpl,
      });

      await expect(wallet.signAuthEntry(unsignedEntry)).rejects.toThrow(
        /Pollar could not sign the auth entry/,
      );
    }
  });

  it("fails closed when Pollar responds with a wrong public key", async () => {
    const mismatchedPayloads = [
      { signed_entry: "SIGNED_BUT_WRONG_KEY", public_key: otherAddress },
      { signed_entry: "SIGNED_BUT_WRONG_KEY", agent: otherAddress },
      { signed_entry: "SIGNED_BUT_WRONG_KEY", signer: otherAddress },
      { signed_entry: "SIGNED_BUT_WRONG_KEY", public_key: "" },
    ];

    for (const payload of mismatchedPayloads) {
      const fetchImpl = vi.fn(async () => {
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as unknown as typeof fetch;

      const wallet = new WalletPollar({
        principalAddress,
        agentAddress,
        pollarApiUrl,
        fetchImpl,
      });

      await expect(wallet.signAuthEntry(unsignedEntry)).rejects.toThrow(
        /Pollar signed with unexpected public key/,
      );
    }
  });

  it("fails closed on empty or whitespace auth entry input without calling Pollar", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(JSON.stringify({ signed_entry: "SHOULD_NOT_CALL" }), { status: 200 });
    }) as unknown as typeof fetch;

    const wallet = new WalletPollar({
      principalAddress,
      agentAddress,
      pollarApiUrl,
      fetchImpl,
    });

    await expect(wallet.signAuthEntry("")).rejects.toThrow(/auth entry must be non-empty/);
    await expect(wallet.signAuthEntry("   ")).rejects.toThrow(/auth entry must be non-empty/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
