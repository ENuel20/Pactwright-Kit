/**
 * create-pactwright-seller. Two things are pinned: the scaffolder refuses bad input with a sentence and
 * writes nothing, and the template it copies is a server that really answers, not text that looks like one.
 */
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@pactwright-kit/core";
import type { FacilitatorClient } from "@x402/core/server";
import { main, parseArgs, problemWith, scaffold, type ScaffoldOptions } from "../src/index.ts";
import { createApp } from "../template/src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, "..", "template");
const made: string[] = [];

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "cps-"));
  made.push(dir);
  return dir;
}
const opts = (over: Partial<ScaffoldOptions> = {}): ScaffoldOptions => ({
  directory: join(tmp(), "my-shop"),
  mode: "exact-refund",
  price: "0.25",
  route: "/translate",
  templateDir: TEMPLATE,
  ...over,
});

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scaffold", () => {
  it("writes a project with the dotfiles restored and the settings it was given", () => {
    const o = opts({ mode: "escrow", price: "1.5", route: "/summarize" });
    const result = scaffold(o);
    expect(result).toMatchObject({ ok: true, linked: false });
    if (!result.ok) return;
    expect(result.files).toEqual([".env.example", ".gitignore", "README.md", "package.json", "src/index.ts", "src/settings.ts"]);

    const settings = readFileSync(join(o.directory, "src/settings.ts"), "utf8");
    expect(settings).toContain('mode: "escrow"');
    expect(settings).toContain('price: "1.5"');
    expect(settings).toContain('route: "/summarize"');

    const pkg = JSON.parse(readFileSync(join(o.directory, "package.json"), "utf8"));
    expect(pkg.name).toBe("my-shop");
    // Published packages install from npm by default.
    expect(pkg.dependencies["@pactwright-kit/seller"]).toBe("^0.2.0");
    expect(pkg.dependencies["@pactwright-kit/core"]).toBe("^0.2.0");
    expect(readFileSync(join(o.directory, ".gitignore"), "utf8")).toContain(".env");
  });

  it("fills the README and says where the packages come from", () => {
    const o = opts({ mode: "escrow", route: "/summarize" });
    scaffold(o);
    const readme = readFileSync(join(o.directory, "README.md"), "utf8");
    expect(readme).toContain("# my-shop");
    expect(readme).toContain("`GET /summarize`");
    expect(readme).toContain("installed from npm");
    expect(readme).toContain("npm install");
    expect(readme).toContain("Escrow mode");
    expect(readme).not.toMatch(/\{\{\w+\}\}/);
  });

  it("links a built Kit checkout when asked, and the README says where it points", () => {
    const kit = tmp();
    mkdirSync(join(kit, "packages/seller/dist"), { recursive: true });
    writeFileSync(join(kit, "packages/seller/package.json"), "{}");
    writeFileSync(join(kit, "packages/seller/dist/index.js"), "");
    const o = opts({ kit });
    const result = scaffold(o);
    expect(result).toMatchObject({ ok: true, linked: true });
    const pkg = JSON.parse(readFileSync(join(o.directory, "package.json"), "utf8"));
    expect(pkg.dependencies["@pactwright-kit/seller"]).toMatch(/^link:.*packages\/seller$/);
    expect(readFileSync(join(o.directory, "README.md"), "utf8")).toContain("pnpm install");
  });

  it("takes the tarballs from another base when given one, and refuses a base that is not a URL", () => {
    const o = opts({ packages: "file:///tmp/mirror/" });
    expect(scaffold(o).ok).toBe(true);
    const pkg = JSON.parse(readFileSync(join(o.directory, "package.json"), "utf8"));
    expect(pkg.dependencies["@pactwright-kit/seller"]).toBe("file:///tmp/mirror/pactwright-kit-seller-0.2.0.tgz");

    expect(problemWith(opts({ packages: "../somewhere" }))).toContain("--packages must be");
    expect(problemWith(opts({ packages: "http://insecure.example" }))).toContain("--packages must be");
    expect(problemWith(opts({ packages: "https://mirror.example", kit: "/x" }))).toContain("give one");
  });

  it("refuses a directory that is not a Kit, and a Kit that is not built, before writing anything", () => {
    const notKit = opts({ kit: tmp() });
    expect(scaffold(notKit)).toMatchObject({ ok: false, reason: expect.stringContaining("is not a Pactwright-Kit checkout") });
    expect(existsSync(notKit.directory)).toBe(false);

    const unbuilt = tmp();
    mkdirSync(join(unbuilt, "packages/seller"), { recursive: true });
    writeFileSync(join(unbuilt, "packages/seller/package.json"), "{}");
    expect(scaffold(opts({ kit: unbuilt }))).toMatchObject({ ok: false, reason: expect.stringContaining("is not built") });
  });

  it("refuses a directory that already has files, and leaves them alone", () => {
    const o = opts();
    mkdirSync(o.directory, { recursive: true });
    writeFileSync(join(o.directory, "keep.txt"), "mine");
    expect(scaffold(o)).toMatchObject({ ok: false, reason: expect.stringContaining("is not empty") });
    expect(readdirSync(o.directory)).toEqual(["keep.txt"]);
  });

  it("accepts an existing empty directory, and refuses a path that is a file", () => {
    const empty = opts();
    mkdirSync(empty.directory, { recursive: true });
    expect(scaffold(empty).ok).toBe(true);

    const file = opts();
    mkdirSync(dirname(file.directory), { recursive: true });
    writeFileSync(file.directory, "x");
    expect(scaffold(file)).toMatchObject({ ok: false, reason: expect.stringContaining("is not a directory") });
  });

  it("says when its own template is missing", () => {
    expect(scaffold(opts({ templateDir: tmp() }))).toMatchObject({ ok: false, reason: expect.stringContaining("template is missing") });
  });
});

describe("problemWith", () => {
  it.each([
    [{ price: "0" }, "--price"],
    [{ price: "-1" }, "--price"],
    [{ price: "1.12345678" }, "--price"],
    [{ price: "abc" }, "--price"],
    [{ route: "translate" }, "--route"],
    [{ route: "/a b" }, "--route"],
    [{ route: "/health" }, "/health"],
    [{ mode: "upto" as never }, "--mode"],
    [{ directory: "/tmp/My Shop" }, "package name"],
  ])("rejects %j", (over, word) => {
    expect(problemWith(opts(over))).toContain(word);
  });

  it("accepts the defaults and a 7-decimal price", () => {
    expect(problemWith(opts())).toBeNull();
    expect(problemWith(opts({ price: "0.0000001" }))).toBeNull();
  });
});

describe("command line", () => {
  it("parses options, and names the problem for each kind of bad usage", () => {
    expect(parseArgs(["shop", "--mode", "escrow", "--price", "2", "--route", "/x", "--kit", "../kit"])).toEqual({
      kind: "run",
      options: { directory: "shop", mode: "escrow", price: "2", route: "/x", kit: "../kit" },
    });
    expect(parseArgs([])).toMatchObject({ kind: "error", reason: expect.stringContaining("where to create") });
    expect(parseArgs(["a", "b"])).toMatchObject({ kind: "error", reason: expect.stringContaining("one directory") });
    expect(parseArgs(["a", "--price"])).toMatchObject({ kind: "error", reason: "--price needs a value." });
    expect(parseArgs(["a", "--nope"])).toMatchObject({ kind: "error", reason: "Unknown option --nope." });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("exits 0 with next steps, 1 when it can't write, 2 for bad usage", () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { log: (m: string) => out.push(m), error: (m: string) => err.push(m), templateDir: TEMPLATE };
    const dir = join(tmp(), "shop");
    expect(main([dir], io)).toBe(0);
    expect(out.join("\n")).toContain("Created 6 files");
    expect(out.join("\n")).toContain("npm install");

    expect(main([dir], io)).toBe(1);
    expect(err.join("\n")).toContain("is not empty");
    expect(main([dir, "--price", "0"], io)).toBe(1);
    expect(main([], io)).toBe(2);
    expect(main(["--help"], io)).toBe(0);
  });
});

describe("the template is a working server", () => {
  const buyer = Keypair.random().publicKey();
  const facilitator = {
    verify: vi.fn(async () => ({ isValid: true, payer: buyer })),
    settle: vi.fn(async () => ({ success: true, transaction: "0b".repeat(32), network: "stellar:testnet", payer: buyer })),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient;
  const app = createApp(
    {
      sellerAddress: Keypair.random().publicKey(),
      deliverySecret: "05".repeat(32),
      verifierPublicKey: "11".repeat(32),
      verifierUrl: "https://verifier.example",
      usdcSac: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      facilitatorUrl: "https://facilitator.example",
    },
    facilitator,
  );

  function get(path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolvePromise, reject) => {
      const server = http.createServer(app);
      server.listen(0, () => {
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("no port"));
        http
          .get(`http://localhost:${address.port}${path}`, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => {
              server.close();
              resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body });
            });
          })
          .on("error", reject);
      });
    });
  }

  it("reports health with what it sells", async () => {
    const res = await get("/health");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true, route: "/translate", mode: "exact-refund", price: "0.25" });
  });

  it("answers an unpaid request with 402 and the pact terms, and delivers nothing", async () => {
    const res = await get("/translate?to=pt");
    expect(res.status).toBe(402);
    expect(res.body).not.toContain("translated");
    expect(JSON.stringify(res.headers) + res.body).toMatch(/pactwright|payment/i);
    expect(facilitator.settle).not.toHaveBeenCalled();
  });
});
