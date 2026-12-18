# API reference

`pnpm docs:api` generates Markdown reference pages for the public entry points of
`@pactwright-kit/agent`, `@pactwright-kit/seller`, `@pactwright-kit/core`, `@pactwright-kit/mcp` and
`@pactwright-kit/contracts-client` into `docs/api/`.

The command follows each package's `src/index.ts` exports with the repository's own TypeScript
compiler API, so no new dependency is needed and internal modules are not documented. It prints any
public export that has no doc comment under `Exports without a doc comment:` so contributors can fix
the gap.

The docs site (`Pactwright/pactwright.github.io`) picks the output up by copying `docs/api/*.md`
into its Astro Starlight content collection (for example `src/content/docs/api/`) and linking
`api/README.md` from the sidebar. Keep this directory generated: edit the source doc comments, then
run the command again.
