#!/usr/bin/env node
/**
 * Packs every Kit package as an installable tarball, for distribution without an npm registry (K-17).
 *
 *   pnpm build && node scripts/pack-release.mjs                 # tarballs in release/, for the GitHub release
 *   node scripts/pack-release.mjs --base file:///abs/dir --out /abs/dir    # same, pointing at local files
 *
 * A workspace package cannot be installed from a tarball as it stands: its `workspace:*` dependencies mean
 * nothing outside this repo. Each package is therefore copied to a staging directory, its workspace
 * dependencies are rewritten to the URL of the sibling tarball, and the copy is packed. Nothing in the repo
 * is modified.
 *
 * The two vendored packages (`@pactwright-kit/witness-core`, `@pactwright-kit/accensa-sdk`) are packed too, under their own names and
 * with their own LICENSE and NOTICE, because `@pactwright-kit/seller`, `cli` and `adapters` depend on them and
 * neither is on npm. Their source is not changed: `@pactwright-kit/witness-core` is compiled to JavaScript in staging,
 * since Node will not strip types from a file under `node_modules`.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_VERSION = JSON.parse(readFileSync(join(ROOT, "packages/core/package.json"), "utf8")).version;
export const DEFAULT_BASE = `https://github.com/Pactwright/Pactwright-Kit/releases/download/v${RELEASE_VERSION}`;

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const withoutTrailingSlashes = (url) => {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
};
const base = withoutTrailingSlashes(flag("--base") ?? DEFAULT_BASE);
const out = resolve(flag("--out") ?? join(ROOT, "release"));

/** Directory, and how its staging copy is prepared. Order does not matter: URLs are computed up front. */
const PACKAGES = [
  { dir: "vendor/witness-core", vendored: true, compile: true },
  { dir: "vendor/accensa-sdk", vendored: true },
  ...["core", "contracts-client", "adapters", "agent", "seller", "mcp", "cli", "create-pactwright-seller", "testing", "ai-tools"].map((name) => ({ dir: `packages/${name}` })),
  // The verifier as a library: the testing kit runs it in-process, and anyone can run their own.
  { dir: "services/verifier" },
];

const manifest = (dir) => JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
/** The file name `npm pack` gives a package: scope and name joined by a dash, then the version. */
export const tarballName = (pkg) => `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`;

const urls = new Map(PACKAGES.map((p) => [manifest(p.dir).name, `${base}/${tarballName(manifest(p.dir))}`]));

function rewrite(deps, owner) {
  if (!deps) return deps;
  return Object.fromEntries(
    Object.entries(deps).map(([name, range]) => {
      if (!String(range).startsWith("workspace:")) return [name, range];
      const url = urls.get(name);
      if (!url) throw new Error(`${owner} depends on ${name}, a workspace package this script does not pack`);
      return [name, url];
    }),
  );
}

const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const staging = mkdtempSync(join(tmpdir(), "pactwright-pack-"));
const packed = [];

try {
  for (const entry of PACKAGES) {
    const source = join(ROOT, entry.dir);
    const pkg = manifest(entry.dir);
    const stage = join(staging, pkg.name.replace("/", "__"));
    mkdirSync(stage, { recursive: true });

    if (entry.compile) {
      // Emit JavaScript next to the declarations, with `./x.ts` imports rewritten to `./x.js`.
      run("pnpm", ["exec", "tsc", "-p", "tsconfig.build.json", "--emitDeclarationOnly", "false", "--rewriteRelativeImportExtensions", "--outDir", join(stage, "dist")], source);
    } else {
      if (!existsSync(join(source, "dist", "index.js"))) throw new Error(`${entry.dir}/dist/index.js is missing: run "pnpm typecheck && pnpm build" first`);
      cpSync(join(source, "dist"), join(stage, "dist"), { recursive: true });
    }
    for (const extra of pkg.files ?? []) {
      if (extra !== "dist" && existsSync(join(source, extra))) cpSync(join(source, extra), join(stage, extra), { recursive: true });
    }
    // A vendored package keeps its own licence and notice; ours carry the repo's.
    for (const file of ["LICENSE", "NOTICE", ...(entry.vendored ? ["UPSTREAM.md"] : ["README.md"])]) {
      const from = existsSync(join(source, file)) ? join(source, file) : entry.vendored ? null : join(ROOT, file);
      if (from && existsSync(from)) cpSync(from, join(stage, file));
    }

    const released = {
      ...pkg,
      dependencies: rewrite(pkg.dependencies, pkg.name),
      peerDependencies: pkg.peerDependencies,
      // What a consumer gets: compiled output only. The `source` condition points at files not shipped.
      exports: Object.fromEntries(
        Object.entries(pkg.exports ?? { ".": {} }).map(([path, target]) => {
          const file = typeof target === "string" ? target : (target.default ?? "./dist/index.js");
          const js = file.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, ".js");
          return [path, { types: js.replace(/\.js$/, ".d.ts"), default: js }];
        }),
      ),
      // npm adds LICENSE and README by itself; NOTICE and UPSTREAM.md have to be listed.
      files: [...new Set(["dist", "NOTICE", "UPSTREAM.md", ...(pkg.files ?? [])])],
      repository: { type: "git", url: "git+https://github.com/Pactwright/Pactwright-Kit.git", directory: entry.dir },
    };
    delete released.private;
    delete released.devDependencies;
    delete released.scripts;
    writeFileSync(join(stage, "package.json"), JSON.stringify(released, null, 2) + "\n");

    const file = run("npm", ["pack", "--silent", "--pack-destination", out], stage).trim().split("\n").pop();
    if (file !== tarballName(pkg)) throw new Error(`npm named the tarball ${file}, expected ${tarballName(pkg)}; the URLs written into other packages would be wrong`);
    packed.push({ name: pkg.name, version: pkg.version, file, url: urls.get(pkg.name) });
  }
} finally {
  rmSync(staging, { recursive: true, force: true });
}

const sums = run("shasum", ["-a", "256", ...readdirSync(out).filter((f) => f.endsWith(".tgz")).sort()], out);
writeFileSync(join(out, "SHA256SUMS"), sums);
writeFileSync(join(out, "packages.json"), JSON.stringify({ base, packages: packed }, null, 2) + "\n");

console.log(`Packed ${packed.length} packages into ${out}`);
for (const p of packed) console.log(`  ${p.name}@${p.version}  ->  ${p.url}`);
