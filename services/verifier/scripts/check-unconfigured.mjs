// Boots the Vercel bundle with no configuration and checks the 503 response names VERIFIER_SECRET_KEY.
/* global fetch */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundle = join(root, ".vercel", "output", "functions", "index.func", "index.mjs");

for (const name of [
  "VERIFIER_PROVIDER", "VERIFIER_MODEL", "VERIFIER_SECRET_KEY", "VERIFIER_LLM_API_KEY",
  "FACILITATOR_URL", "EVIDENCE_BUCKET_URL", "STELLAR_RPC_URL", "STELLAR_NETWORK_PASSPHRASE",
  "PACT_CONTRACT_ID", "VERIFIER_PUBLIC_URL", "VERCEL_PROJECT_PRODUCTION_URL", "DATABASE_URL",
  "VERIFIER_DATABASE_URL",
]) {
  delete process.env[name];
}

const { default: handler } = await import(bundle);
const server = createServer((req, res) => {
  handler(req, res).catch((err) => {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: String(err) }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
try {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  const body = await res.json().catch(() => ({}));
  if (res.status !== 503) throw new Error(`expected 503, got ${res.status}`);
  if (!JSON.stringify(body).includes("VERIFIER_SECRET_KEY")) throw new Error(`503 body does not name VERIFIER_SECRET_KEY: ${JSON.stringify(body)}`);
  console.log(`verifier bundle refuses unconfigured start with 503 and names VERIFIER_SECRET_KEY`);
} finally {
  server.close();
}
