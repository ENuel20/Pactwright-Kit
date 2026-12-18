import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Workspace packages resolve to their TypeScript source through alias,
// while preserving standard package resolution for node_modules dependencies.
export default defineConfig({
  resolve: {
    alias: [
      { find: "@pactwright-kit/contracts-client/submit", replacement: resolve(__dirname, "packages/contracts-client/src/submit.ts") },
      { find: "@pactwright-kit/verifier", replacement: resolve(__dirname, "services/verifier/src/index.ts") },
      { find: "@pactwright-kit/witness-core", replacement: resolve(__dirname, "vendor/witness-core/src/index.ts") },
      { find: "@pactwright-kit/accensa-sdk", replacement: resolve(__dirname, "vendor/accensa-sdk/src/index.ts") },
      { find: /^@pactwright-kit\/(.*)$/, replacement: resolve(__dirname, "packages/$1/src/index.ts") },
    ],
  },
  test: {
    include: [
      "packages/*/test/**/*.test.ts",
      "services/*/test/**/*.test.ts",
      "vendor/*/test/**/*.test.ts",
      "examples/*/test/**/*.test.ts",
      "test/**/*.test.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage",
      include: [
        "packages/*/src/**",
        "services/*/src/**",
        "vendor/*/src/**",
        "examples/*/src/**",
      ],
      // #147: no package loses the coverage it already has. Each floor is that package's measured
      // coverage rounded down. Raise a number when you add tests; lowering one is a regression.
      thresholds: {
        "examples/agent-node/**": { "lines": 88, "statements": 88, "functions": 50, "branches": 64 },
        "examples/metered-minutes/**": { "lines": 28, "statements": 28, "functions": 37, "branches": 25 },
        "examples/seller-express/**": { "lines": 78, "statements": 78, "functions": 57, "branches": 58 },
        "packages/adapters/**": { "lines": 93, "statements": 89, "functions": 94, "branches": 75 },
        "packages/agent/**": { "lines": 71, "statements": 70, "functions": 63, "branches": 65 },
        "packages/ai-tools/**": { "lines": 100, "statements": 100, "functions": 100, "branches": 81 },
        "packages/cli/**": { "lines": 76, "statements": 74, "functions": 59, "branches": 64 },
        "packages/contracts-client/**": { "lines": 54, "statements": 53, "functions": 50, "branches": 4 },
        "packages/core/**": { "lines": 98, "statements": 97, "functions": 93, "branches": 93 },
        "packages/create-pactwright-seller/**": { "lines": 96, "statements": 94, "functions": 100, "branches": 88 },
        "packages/mcp/**": { "lines": 90, "statements": 88, "functions": 90, "branches": 68 },
        "packages/seller/**": { "lines": 82, "statements": 81, "functions": 79, "branches": 73 },
        "packages/testing/**": { "lines": 97, "statements": 87, "functions": 92, "branches": 70 },
        "services/demo-seller/**": { "lines": 79, "statements": 81, "functions": 72, "branches": 66 },
        "services/verifier/**": { "lines": 87, "statements": 85, "functions": 81, "branches": 86 },
        "vendor/accensa-sdk/**": { "lines": 61, "statements": 59, "functions": 59, "branches": 48 },
        "vendor/witness-core/**": { "lines": 96, "statements": 95, "functions": 97, "branches": 93 },
      },
    },
  },
});
