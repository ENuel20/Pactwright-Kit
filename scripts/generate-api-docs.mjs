#!/usr/bin/env node
/** Generates Markdown API reference for the public package entry points. No new dependency: uses the repo's TypeScript compiler API. */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const packages = ["agent", "seller", "core", "mcp", "contracts-client"];
const outDir = join(root, "docs", "api");
mkdirSync(outDir, { recursive: true });

const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, root);
const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
const checker = program.getTypeChecker();
const missing = [];
const indexRows = [];

function clean(text) {
  return text.trim().replace(/\r/g, "");
}

for (const pkg of packages) {
  const entry = join(root, "packages", pkg, "src", "index.ts");
  const source = program.getSourceFile(entry);
  if (!source) continue;
  const moduleSymbol = checker.getSymbolAtLocation(source);
  if (!moduleSymbol) continue;
  const exports = checker.getExportsOfModule(moduleSymbol).filter((sym) => {
    const decls = sym.declarations ?? [];
    return decls.some((d) => d.getSourceFile().fileName.includes(`/packages/${pkg}/src/`));
  });
  const rows = [];
  for (const sym of exports.sort((a, b) => a.name.localeCompare(b.name))) {
    const decl = sym.declarations?.find((d) => d.getSourceFile().fileName.includes(`/packages/${pkg}/src/`));
    const alias = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
    const doc = clean(ts.displayPartsToString(alias.getDocumentationComment(checker)));
    const hasJsDoc = !!decl && ts.getJSDocCommentsAndTags(decl).length > 0;
    const signature = decl && ts.isVariableDeclaration(decl)
      ? checker.typeToString(checker.getTypeOfSymbolAtLocation(alias, decl))
      : decl && (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl) || ts.isInterfaceDeclaration(decl) || ts.isTypeAliasDeclaration(decl) || ts.isEnumDeclaration(decl))
        ? decl.getText().split("\n")[0].replace(/\s*\{\s*$/, "").slice(0, 160)
        : "";
    if (!doc && !hasJsDoc) missing.push(`${pkg}:${sym.name}`);
    const kind = alias.flags & ts.SymbolFlags.Function ? "function"
      : alias.flags & ts.SymbolFlags.Class ? "class"
      : alias.flags & ts.SymbolFlags.Interface ? "interface"
      : alias.flags & ts.SymbolFlags.TypeAlias ? "type"
      : alias.flags & ts.SymbolFlags.Enum ? "enum"
      : "value";
    rows.push(`### \`${sym.name}\`\n\n- Kind: ${kind}\n${signature ? `- Signature: \`${signature.replaceAll("|", "\\|")}\`\n` : ""}\n${doc || "_No doc comment._"}\n`);
  }
  const md = `# \`@pactwright-kit/${pkg}\` API\n\nGenerated from \`packages/${pkg}/src/index.ts\` by \`pnpm docs:api\`. Internal modules are not included.\n\n${rows.join("\n")}`;
  writeFileSync(join(outDir, `${pkg}.md`), md);
  indexRows.push(`- [\`@pactwright-kit/${pkg}\`](./${pkg}.md) — ${exports.length} exports`);
  console.log(`docs/api/${pkg}.md: ${exports.length} exports`);
}
writeFileSync(join(outDir, "README.md"), `# API reference\n\n${indexRows.join("\n")}\n`);
if (missing.length > 0) {
  console.log("Exports without a doc comment:");
  for (const name of missing) console.log(`  - ${name}`);
} else {
  console.log("Exports without a doc comment: none");
}
console.log(`Generated API docs in ${relative(root, outDir)}`);
