/** Redacts credentials that can appear in buyer-submitted evidence. Preserves public keys and hashes. */
export interface SecretRedactionResult {
  redacted: string;
  counts: { stellarSecretKey: number; bearerToken: number; jwt: number; awsAccessKey: number; githubToken: number };
  total: number;
}

const PATTERNS: { key: keyof SecretRedactionResult["counts"]; pattern: RegExp; replacement: string }[] = [
  { key: "jwt", pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\b/g, replacement: "[REDACTED_JWT]" },
  { key: "bearerToken", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: "Bearer [REDACTED_BEARER_TOKEN]" },
  { key: "stellarSecretKey", pattern: /\bS[A-Z2-7]{55}\b/g, replacement: "[REDACTED_STELLAR_SECRET]" },
  { key: "awsAccessKey", pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_ACCESS_KEY]" },
  { key: "githubToken", pattern: /\bghp_[A-Za-z0-9]{36,}\b/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
];

/** Redacts secrets in a string. Throws for non-string input rather than silently passing it through. */
export function redactSecrets(input: string): SecretRedactionResult {
  if (typeof input !== "string") throw new TypeError("redactSecrets expects a string");
  const counts = { stellarSecretKey: 0, bearerToken: 0, jwt: 0, awsAccessKey: 0, githubToken: 0 };
  let redacted = input;
  for (const { key, pattern, replacement } of PATTERNS) {
    redacted = redacted.replace(pattern, () => {
      counts[key]++;
      return replacement;
    });
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { redacted, counts, total };
}
