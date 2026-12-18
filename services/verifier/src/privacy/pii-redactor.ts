/** Toggleable PII redaction for evidence text. Card candidates are redacted only when Luhn-valid. */
export interface PiiRedactionOptions {
  email?: boolean;
  phone?: boolean;
  creditCard?: boolean;
  ipv4?: boolean;
}

export interface PiiRedactionResult {
  redacted: string;
  counts: { email: number; phone: number; creditCard: number; ipv4: number };
}

const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PHONE_E164 = /\+\d{8,15}\b/g;
const CARD_CANDIDATE = /\b(?:\d{4}[ -]?){3}\d{4}\b|\b\d{13,19}\b/g;
const IPV4 = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;

export function luhnValid(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Redacts enabled PII classes in a string and returns per-class counts. */
export function redactPii(input: string, options: PiiRedactionOptions = {}): PiiRedactionResult {
  if (typeof input !== "string") throw new TypeError("redactPii expects a string");
  const enabled = { email: options.email ?? true, phone: options.phone ?? true, creditCard: options.creditCard ?? true, ipv4: options.ipv4 ?? true };
  const counts = { email: 0, phone: 0, creditCard: 0, ipv4: 0 };
  let redacted = input;
  if (enabled.email) redacted = redacted.replace(EMAIL, () => { counts.email++; return "[REDACTED_EMAIL]"; });
  if (enabled.creditCard) redacted = redacted.replace(CARD_CANDIDATE, (match) => luhnValid(match) ? (counts.creditCard++, "[REDACTED_CARD]") : match);
  if (enabled.phone) redacted = redacted.replace(PHONE_E164, () => { counts.phone++; return "[REDACTED_PHONE]"; });
  if (enabled.ipv4) redacted = redacted.replace(IPV4, () => { counts.ipv4++; return "[REDACTED_IP]"; });
  return { redacted, counts };
}
