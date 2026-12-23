import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Same source aliases as the root config, plus the verifier service. Only this config runs
// the testnet e2e, so `pnpm test` never sends transactions.
export default defineConfig({
  resolve: {
    alias: [
      { find: "@pactwright-kit/verifier", replacement: resolve(root, "services/verifier/src/index.ts") },
      { find: "@pactwright-kit/contracts-client/submit", replacement: resolve(root, "packages/contracts-client/src/submit.ts") },
      { find: "@pactwright-kit/witness-core", replacement: resolve(root, "vendor/witness-core/src/index.ts") },
      { find: "@pactwright-kit/accensa-sdk", replacement: resolve(root, "vendor/accensa-sdk/src/index.ts") },
      { find: /^@pactwright-kit\/(.*)$/, replacement: resolve(root, "packages/$1/src/index.ts") },
    ],
  },
  test: {
    root,
    include: [process.env.E2E_FILE ?? "e2e/testnet/run.e2e.ts"],
    testTimeout: 900_000,
  },
});
