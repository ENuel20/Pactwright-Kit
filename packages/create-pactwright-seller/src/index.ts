#!/usr/bin/env node
/**
 * `create-pactwright-seller <directory>`: writes a small Express server with one route protected by a pact.
 *
 * The template under `template/` is real, runnable code (this package's tests import it), and the only
 * generated source file is `src/settings.ts`. Everything a seller is expected to edit is named in the
 * project's README.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const VERSION = "0.2.0";

/**
 * Where the `@pactwright-kit/*` release tarballs for this version are served. New projects install
 * the published packages from npm by default; `--packages` keeps the tarball mirror option available.
 */
export const RELEASE_BASE = `https://github.com/Pactwright/Pactwright-Kit/releases/download/v${VERSION}`;

export interface ScaffoldOptions {
  /** Where to write. Must not exist, or must be an empty directory. */
  directory: string;
  mode: "exact-refund" | "escrow";
  /** Decimal USDC, at most 7 decimals, greater than zero. */
  price: string;
  /** The path buyers call, starting with `/`. */
  route: string;
  /** A local Pactwright-Kit checkout to link `@pactwright-kit/*` from, for working on the Kit itself. */
  kit?: string;
  /** Base URL of the release tarballs, when not the default GitHub release (a mirror, or local files). */
  packages?: string;
  /** Where the template lives; tests point this at the source tree. */
  templateDir?: string;
}

export type ScaffoldResult = { ok: true; directory: string; files: string[]; linked: boolean } | { ok: false; reason: string };

export const USAGE = `Usage: create-pactwright-seller <directory> [options]

Writes a small Express server with one route protected by a Pactwright pact.

Options:
  --mode <exact-refund | escrow>   how the buyer is protected (default: exact-refund)
  --price <usdc>                   price per call, e.g. 0.25 (default: 0.25)
  --route <path>                   the path buyers call (default: /translate)
  --kit <path>                     link @pactwright-kit/* from a local Pactwright-Kit checkout
  --packages <url>                 take the @pactwright-kit/* tarballs from this base URL
  --help, -h                       show this text
  --version, -v                    show the version

The project installs the published @pactwright-kit/* packages from npm. Use --kit to
work against a Kit checkout you have built, or --packages for a release-tarball mirror.`;

const PRICE = /^(?:0|[1-9]\d*)(?:\.\d{1,7})?$/;
const ROUTE = /^\/[A-Za-z0-9\-._~/]*$/;
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** Checks the options and returns the first problem as a sentence, or null. Pure. */
export function problemWith(options: ScaffoldOptions): string | null {
  const name = basename(resolve(options.directory));
  if (!NAME.test(name)) return `"${name}" can't be a package name: use lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit.`;
  if (options.mode !== "exact-refund" && options.mode !== "escrow") return `--mode must be exact-refund or escrow, not "${String(options.mode)}".`;
  if (!PRICE.test(options.price) || Number(options.price) <= 0) return `--price must be a positive USDC amount with at most 7 decimals, like 0.25; got "${options.price}".`;
  if (!ROUTE.test(options.route)) return `--route must be a URL path starting with "/", like /translate; got "${options.route}".`;
  if (options.route === "/health") return `--route can't be /health: the server uses it to report that it is up.`;
  if (options.kit && options.packages) return "--kit and --packages both say where @pactwright-kit/* comes from; give one.";
  if (options.packages !== undefined && !/^(https:\/\/|file:\/\/\/)\S+$/.test(options.packages)) {
    return `--packages must be an https:// or file:/// base URL; got "${options.packages}".`;
  }
  return null;
}

export function scaffold(options: ScaffoldOptions): ScaffoldResult {
  const problem = problemWith(options);
  if (problem) return { ok: false, reason: problem };

  const target = resolve(options.directory);
  if (existsSync(target)) {
    let entries: string[];
    try {
      entries = readdirSync(target);
    } catch {
      return { ok: false, reason: `${target} exists and is not a directory.` };
    }
    if (entries.length > 0) return { ok: false, reason: `${target} is not empty. Choose a new directory; nothing was written.` };
  }

  const template = options.templateDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "template");
  if (!existsSync(join(template, "src", "index.ts"))) return { ok: false, reason: `The project template is missing from this installation (${template}).` };

  let kit: string | undefined;
  if (options.kit) {
    kit = resolve(options.kit);
    if (!existsSync(join(kit, "packages", "seller", "package.json"))) {
      return { ok: false, reason: `${kit} is not a Pactwright-Kit checkout: it has no packages/seller.` };
    }
    if (!existsSync(join(kit, "packages", "seller", "dist", "index.js"))) {
      return { ok: false, reason: `The Kit at ${kit} is not built. Run "pnpm install && pnpm build" there first.` };
    }
  }

  const name = basename(target);
  try {
    mkdirSync(target, { recursive: true });
    cpSync(template, target, { recursive: true });
    // npm strips `.gitignore` and `.env.example` from published packages, so the template stores them unhidden.
    renameSync(join(target, "gitignore"), join(target, ".gitignore"));
    renameSync(join(target, "env.example"), join(target, ".env.example"));

    writeFileSync(join(target, "src", "settings.ts"), settingsSource(options));
    writeFileSync(join(target, "package.json"), JSON.stringify(packageJson(name, target, kit, options.packages), null, 2) + "\n");
    writeFileSync(join(target, "README.md"), fill(readFileSync(join(target, "README.md"), "utf8"), readmeValues(name, options, kit)));
  } catch (err) {
    return { ok: false, reason: `Could not write to ${target}: ${err instanceof Error ? err.message : String(err)}` };
  }

  return { ok: true, directory: target, files: listFiles(target), linked: Boolean(kit) };
}

function settingsSource(options: ScaffoldOptions): string {
  return `/**
 * What this endpoint sells. \`create-pactwright-seller\` wrote these from the options you gave; edit them
 * here, not in \`index.ts\`.
 */
export const settings = {
  /** "exact-refund": paid directly, refunded from your RefundVault on a DENY. "escrow": held by the pact contract until a verdict. */
  mode: ${JSON.stringify(options.mode)} as "exact-refund" | "escrow",
  /** Price per call in USDC, as a decimal string. */
  price: ${JSON.stringify(options.price)},
  /** The path buyers call. */
  route: ${JSON.stringify(options.route)},
};
`;
}

function packageJson(name: string, target: string, kit: string | undefined, packages: string | undefined): Record<string, unknown> {
  const base = packages === undefined ? undefined : withoutTrailingSlashes(packages);
  const dep = (pkg: string) =>
    kit
      ? `link:${relative(target, join(kit, "packages", pkg)) || "."}`
      : base === undefined
        ? `^${VERSION}`
        : `${base}/pactwright-kit-${pkg}-${VERSION}.tgz`;
  return {
    name,
    version: "0.0.0",
    private: true,
    type: "module",
    engines: { node: ">=24" },
    scripts: { start: "node --env-file=.env src/index.ts" },
    dependencies: {
      "@pactwright-kit/core": dep("core"),
      "@pactwright-kit/seller": dep("seller"),
      "@x402/core": "2.28.0",
      express: "^5.1.0",
    },
    devDependencies: { "@types/express": "^5.0.0" },
  };
}

/** A loop, not a regular expression: `/\/+$/` backtracks badly on a long run of slashes. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

function readmeValues(name: string, options: ScaffoldOptions, kit: string | undefined): Record<string, string> {
  return {
    name,
    route: options.route,
    price: options.price,
    mode: options.mode,
    install: kit ? "pnpm install" : "npm install",
    installNote: kit
      ? `\`@pactwright-kit/*\` is linked from the Kit checkout at \`${kit}\`. If you move either directory, fix the \`link:\` paths in \`package.json\`.`
      : options.packages
        ? "`@pactwright-kit/*` is installed from the release tarballs at the mirror URL (see `package.json`)."
        : "`@pactwright-kit/*` is installed from npm (see the versions in `package.json`).",
    modeNote:
      options.mode === "escrow"
        ? "Escrow mode: the pact contract holds the buyer's money until the verifier's verdict, and you call `settle` to collect. `PACT_CONTRACT_ID` must be set."
        : "Exact-refund mode: you are paid at once and refund a DENY from your own `RefundVault`. Set `SELLER_REFUND_VAULT_ID`, and keep the vault funded: a refund you cannot pay is a broken promise to the buyer.",
  };
}

function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => values[key] ?? whole);
}

function listFiles(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? listFiles(join(dir, entry.name), base) : [relative(base, join(dir, entry.name))]))
    .sort();
}

export type Parsed = { kind: "run"; options: ScaffoldOptions } | { kind: "help" } | { kind: "version" } | { kind: "error"; reason: string };

export function parseArgs(args: string[]): Parsed {
  const options: Partial<ScaffoldOptions> = { mode: "exact-refund", price: "0.25", route: "/translate" };
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--mode" || arg === "--price" || arg === "--route" || arg === "--kit" || arg === "--packages") {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) return { kind: "error", reason: `${arg} needs a value.` };
      if (arg === "--mode") options.mode = value as ScaffoldOptions["mode"];
      else if (arg === "--price") options.price = value;
      else if (arg === "--route") options.route = value;
      else if (arg === "--packages") options.packages = value;
      else options.kit = value;
    } else if (arg.startsWith("-")) return { kind: "error", reason: `Unknown option ${arg}.` };
    else positional.push(arg);
  }
  if (positional.length === 0) return { kind: "error", reason: "Say where to create the project: create-pactwright-seller <directory>" };
  if (positional.length > 1) return { kind: "error", reason: `Expected one directory, got ${positional.length}: ${positional.join(", ")}.` };
  return { kind: "run", options: { ...(options as ScaffoldOptions), directory: positional[0]! } };
}

/** Runs the command and returns its exit code. `log`/`error` are injectable for tests. */
export function main(args: string[], io: { log?: (m: string) => void; error?: (m: string) => void; templateDir?: string } = {}): number {
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;
  const parsed = parseArgs(args);
  if (parsed.kind === "help") {
    log(USAGE);
    return 0;
  }
  if (parsed.kind === "version") {
    log(VERSION);
    return 0;
  }
  if (parsed.kind === "error") {
    error(parsed.reason);
    error(USAGE);
    return 2;
  }

  const result = scaffold({ ...parsed.options, templateDir: io.templateDir });
  if (!result.ok) {
    error(result.reason);
    return 1;
  }

  const where = relative(process.cwd(), result.directory) || ".";
  log(`Created ${result.files.length} files in ${result.directory}`);
  log("");
  log("Next:");
  log(`  cd ${where}`);
  log(result.linked ? "  pnpm install" : "  npm install");
  log("  cp .env.example .env   # then fill in SELLER_ADDRESS and SELLER_DELIVERY_KEY");
  log("  npm start");
  return 0;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entry = pathToFileURL(realpathSync(process.argv[1])).href;
    return entry === import.meta.url || entry.replace(/\.js$/, ".ts") === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectExecution()) process.exit(main(process.argv.slice(2)));
