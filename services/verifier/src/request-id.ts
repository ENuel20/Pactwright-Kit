/** Request IDs and bounded request bodies for the verifier HTTP API. */

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export function maxBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.VERIFIER_MAX_BODY_BYTES?.trim();
  if (!raw) return DEFAULT_MAX_BODY_BYTES;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_BODY_BYTES;
}

/** Reuses a safe incoming ID; generates one otherwise. */
export function resolveRequestId(incoming: string | undefined, generate: () => string): string {
  return incoming !== undefined && SAFE_REQUEST_ID.test(incoming) ? incoming : generate();
}

/** Reads a request body without ever buffering more than `max` bytes. */
export async function readTextLimited(
  request: Request,
  max: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > max) return { ok: false, tooLarge: true };
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, tooLarge: true };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}
