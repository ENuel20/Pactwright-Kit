// Boots the built facilitator bundle with a throwaway testnet key and checks its public routes.
/* global fetch */
import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const bundle = join(root, ".vercel", "output", "functions", "index.func", "index.mjs");

function crc16xmodem(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function testnetSecretSeed() {
  const payload = randomBytes(32);
  const body = Buffer.concat([Buffer.from([0x90]), payload]);
  const crc = crc16xmodem(body);
  const bytes = Buffer.concat([body, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
  // The leading "S" is the first base32 character of the 0x90 version byte.
  return base32(bytes);
}

process.env.NETWORK = "stellar:testnet";
process.env.PACT_CONTRACT_ID = "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6";
process.env.FACILITATOR_SECRET = testnetSecretSeed();
process.env.FACILITATOR_API_KEYS = randomBytes(32).toString("hex");
process.env.TRUST_PROXY = "1";

const { default: handler } = await import(bundle);
const server = createServer((req, res) => {
  handler(req, res).catch((err) => {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: String(err) }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const health = await fetch(`${base}/healthz`);
  const healthBody = await health.json();
  assert(health.status === 200 && healthBody.ok === true, `healthz failed: ${health.status} ${JSON.stringify(healthBody)}`);

  const supported = await fetch(`${base}/supported`);
  const supportedBody = await supported.json();
  const kinds = new Set((supportedBody.kinds ?? supportedBody.supported ?? supportedBody.schemes ?? []).map((k) => k?.scheme ?? k?.kind ?? String(k)));
  const text = JSON.stringify(supportedBody);
  assert(supported.status === 200, `supported status ${supported.status}`);
  assert(text.includes('"exact"') && text.includes('"pact"'), `supported does not list exact and pact: ${text}`);
  assert(text.includes("CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6") || text.includes("pactContract"), `supported has no pactContract: ${text}`);

  const verify = await fetch(`${base}/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert(verify.status === 401, `POST /verify without API key returned ${verify.status}, expected 401`);
  console.log(`facilitator bundle served /healthz, /supported (${kinds.size} schemes) and refused /verify without a key`);
} finally {
  server.close();
}
