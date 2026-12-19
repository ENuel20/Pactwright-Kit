import { describe, it, expect, vi } from "vitest";
import {
  SsrfError,
  isPrivateOrReservedIp,
  safeFetch,
  validateOutboundUrl,
  type DnsResolver,
} from "../../src/security/ssrf.ts";

const publicResolver: DnsResolver = async () => ["93.184.216.34"];

describe("isPrivateOrReservedIp", () => {
  it("blocks IPv4 loopback, RFC1918, link-local/metadata, CGNAT, and reserved ranges", () => {
    const blocked = [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "169.254.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.0.1",
      "192.168.255.254",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it("blocks IPv6 loopback, unspecified, ULA, link-local, multicast, and IPv4-mapped private IPs", () => {
    const blocked = [
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "fec0::1",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.1",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "::127.0.0.1",
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it("allows public IPv4, public IPv6, and IPv4-mapped public IPv6 addresses", () => {
    const allowed = [
      "93.184.216.34",
      "8.8.8.8",
      "1.1.1.1",
      "172.15.255.255",
      "172.32.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
      "::ffff:93.184.216.34",
    ];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("fails closed on empty or unparseable IP strings", () => {
    expect(isPrivateOrReservedIp("")).toBe(true);
    expect(isPrivateOrReservedIp("not-an-ip")).toBe(true);
    expect(isPrivateOrReservedIp("999.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("0177.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("2001:::1")).toBe(true);
  });
});

describe("validateOutboundUrl", () => {
  it("accepts a public HTTPS URL resolving to a public IP", async () => {
    const result = await validateOutboundUrl("https://seller.example.com/webhooks/challenge", {
      resolveDns: publicResolver,
    });
    expect(result.url.hostname).toBe("seller.example.com");
    expect(result.resolvedIps).toEqual(["93.184.216.34"]);
  });

  it("rejects non-HTTPS schemes by default and allows HTTP only when allowHttp is true", async () => {
    await expect(
      validateOutboundUrl("http://seller.example.com/hook", { resolveDns: publicResolver }),
    ).rejects.toMatchObject({ code: "disallowed_scheme" });

    await expect(
      validateOutboundUrl("file:///etc/passwd", { allowHttp: true, resolveDns: publicResolver }),
    ).rejects.toMatchObject({ code: "disallowed_scheme" });

    const allowed = await validateOutboundUrl("http://seller.example.com/hook", {
      allowHttp: true,
      resolveDns: publicResolver,
    });
    expect(allowed.url.protocol).toBe("http:");
  });

  it("rejects embedded credentials, invalid URLs, and localhost/internal hostnames", async () => {
    await expect(validateOutboundUrl("", { resolveDns: publicResolver })).rejects.toMatchObject({
      code: "invalid_url",
    });
    await expect(
      validateOutboundUrl("not a url", { resolveDns: publicResolver }),
    ).rejects.toMatchObject({
      code: "invalid_url",
    });
    await expect(
      validateOutboundUrl("https://user:pass@seller.example.com/hook", {
        resolveDns: publicResolver,
      }),
    ).rejects.toMatchObject({ code: "credentials_not_allowed" });

    for (const host of [
      "localhost",
      "api.localhost",
      "printer.local",
      "metadata.internal",
      "redis",
    ]) {
      await expect(
        validateOutboundUrl(`https://${host}/hook`, { resolveDns: publicResolver }),
      ).rejects.toMatchObject({ code: "disallowed_hostname" });
    }
  });

  it("rejects raw private IPv4 and IPv6 literals including IPv4-mapped metadata and loopback", async () => {
    const blockedUrls = [
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fd00::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/latest/meta-data",
    ];

    const dnsSpy = vi.fn<DnsResolver>(publicResolver);
    for (const target of blockedUrls) {
      await expect(validateOutboundUrl(target, { resolveDns: dnsSpy })).rejects.toMatchObject({
        code: "private_ip",
      });
    }
    expect(dnsSpy).not.toHaveBeenCalled();
  });

  it("rejects DNS hostnames resolving to any private or metadata IP (DNS rebinding defense)", async () => {
    const mixedResolver: DnsResolver = async () => ["93.184.216.34", "169.254.169.254"];
    await expect(
      validateOutboundUrl("https://rebind.example.com/hook", { resolveDns: mixedResolver }),
    ).rejects.toMatchObject({ code: "private_ip" });

    const mappedV6Resolver: DnsResolver = async () => ["::ffff:127.0.0.1"];
    await expect(
      validateOutboundUrl("https://rebind-v6.example.com/hook", { resolveDns: mappedV6Resolver }),
    ).rejects.toMatchObject({ code: "private_ip" });
  });

  it("fails closed when DNS resolution fails or returns no records", async () => {
    await expect(
      validateOutboundUrl("https://nxdomain.example.com/hook", {
        resolveDns: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    ).rejects.toMatchObject({ code: "dns_resolution_failed" });

    await expect(
      validateOutboundUrl("https://empty.example.com/hook", {
        resolveDns: async () => [],
      }),
    ).rejects.toMatchObject({ code: "dns_resolution_failed" });
  });
});

describe("safeFetch", () => {
  it("forces redirect: 'manual' and rejects callers passing redirect: 'follow'", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.redirect).toBe("manual");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const res = await safeFetch(
      "https://seller.example.com/challenge",
      { method: "POST" },
      { fetchImpl, resolveDns: publicResolver },
    );
    expect(res.status).toBe(200);

    await expect(
      safeFetch(
        "https://seller.example.com/challenge",
        { method: "POST", redirect: "follow" },
        { fetchImpl, resolveDns: publicResolver },
      ),
    ).rejects.toMatchObject({ code: "redirect_blocked" });
  });

  it("blocks redirects by default (maxRedirects = 0)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example.com/hook" },
        }),
    );

    await expect(
      safeFetch(
        "https://seller.example.com/challenge",
        {},
        { fetchImpl, resolveDns: publicResolver },
      ),
    ).rejects.toMatchObject({ code: "redirect_blocked" });
  });

  it("re-validates redirect targets when maxRedirects > 0 and blocks redirect-to-private", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://169.254.169.254/latest/meta-data" },
        }),
    );

    await expect(
      safeFetch(
        "https://seller.example.com/challenge",
        {},
        { fetchImpl, resolveDns: publicResolver, maxRedirects: 2 },
      ),
    ).rejects.toMatchObject({ code: "private_ip" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("follows validated public redirects up to maxRedirects and rejects excess hops", async () => {
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      calls++;
      if (calls === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: "https://cdn.example.com/challenge" },
        });
      }
      return new Response("ok", { status: 200 });
    });

    const res = await safeFetch(
      "https://seller.example.com/challenge",
      {},
      { fetchImpl, resolveDns: publicResolver, maxRedirects: 2 },
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(2);

    const loopFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://seller.example.com/loop" },
        }),
    );
    await expect(
      safeFetch(
        "https://seller.example.com/loop",
        {},
        { fetchImpl: loopFetch, resolveDns: publicResolver, maxRedirects: 1 },
      ),
    ).rejects.toBeInstanceOf(SsrfError);
  });
});
