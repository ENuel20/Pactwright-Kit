/**
 * Typed lifecycle event hooks for agent purchases and safe error-isolated dispatching.
 * Observer failures are caught and forwarded to `onHookError` so callbacks never abort settlement.
 */
import type { PactState } from "@pactwright-kit/core";

export type AgentHookName = "onOffer" | "onFunded" | "onDelivered" | "onVerdict" | "onSettled";

export interface OfferEvent {
  pactId?: string;
  resourceUrl: string;
  seller: string;
  mode: "exact-refund" | "escrow";
  amount: string;
  conditionHash?: string;
  timestamp: string;
}

export interface FundedEvent {
  pactId: string;
  buyer: string;
  seller: string;
  mode: "exact-refund" | "escrow";
  amount: string;
  paymentTx?: string;
  timestamp: string;
}

export interface DeliveredEvent {
  pactId: string;
  bodySha256?: string;
  deliveryReceipt?: string;
  bodyBytes: number;
  timestamp: string;
}

export interface VerdictEvent {
  pactId: string;
  verdict: "ALLOW" | "DENY" | "PARTIAL";
  amount: string;
  milestone?: string;
  envelopeRef?: string;
  timestamp: string;
}

export interface SettledEvent {
  pactId: string;
  state: PactState;
  toSeller?: string;
  toBuyer?: string;
  txHash?: string;
  timestamp: string;
}

export interface AgentHookPayloads {
  onOffer: OfferEvent;
  onFunded: FundedEvent;
  onDelivered: DeliveredEvent;
  onVerdict: VerdictEvent;
  onSettled: SettledEvent;
}

export interface AgentHookErrorEvent {
  hook: AgentHookName;
  error: Error;
}

export interface AgentHooks {
  onOffer?: (event: OfferEvent) => void | Promise<void>;
  onFunded?: (event: FundedEvent) => void | Promise<void>;
  onDelivered?: (event: DeliveredEvent) => void | Promise<void>;
  onVerdict?: (event: VerdictEvent) => void | Promise<void>;
  onSettled?: (event: SettledEvent) => void | Promise<void>;
  onHookError?: (info: AgentHookErrorEvent) => void | Promise<void>;
}

export interface EmitHookResult {
  delivered: boolean;
  error?: Error;
}

const VALID_HOOK_NAMES: ReadonlySet<string> = new Set<AgentHookName>([
  "onOffer",
  "onFunded",
  "onDelivered",
  "onVerdict",
  "onSettled",
]);

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/** Stellar Ed25519 secret seed (StrKey `S` + 55 base32 chars). */
const STELLAR_SECRET_KEY_RE = /(?:^|[^A-Z2-7])S[A-Z2-7]{55}(?:$|[^A-Z2-7])/;

const FORBIDDEN_SECRET_FIELDS: ReadonlySet<string> = new Set([
  "secret",
  "secretkey",
  "signersecret",
  "privatekey",
  "mnemonic",
  "seedphrase",
]);

const PACT_ID_REQUIRED_HOOKS: ReadonlySet<AgentHookName> = new Set<AgentHookName>([
  "onFunded",
  "onDelivered",
  "onVerdict",
  "onSettled",
]);

function assertNoSecrets(value: unknown, path: string, seen: Set<unknown>): void {
  if (typeof value === "string") {
    if (STELLAR_SECRET_KEY_RE.test(value)) {
      throw new Error(`Hook payload at "${path}" must not contain a raw secret key`);
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecrets(value[i], `${path}[${i}]`, seen);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SECRET_FIELDS.has(key.toLowerCase())) {
      throw new Error(`Hook payload must not include secret field "${key}"`);
    }
    assertNoSecrets(entry, `${path}.${key}`, seen);
  }
}

function validateHookInvocation<K extends AgentHookName>(
  hook: K,
  payload: AgentHookPayloads[K],
): void {
  if (typeof hook !== "string" || !VALID_HOOK_NAMES.has(hook)) {
    throw new Error(`Unknown agent lifecycle hook: ${String(hook)}`);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`Hook payload for ${hook} must be a non-null object`);
  }

  const record = payload as unknown as Record<string, unknown>;
  if (typeof record.timestamp !== "string" || record.timestamp.trim().length === 0) {
    throw new Error(`Hook payload for ${hook} must include a non-empty timestamp`);
  }

  if (PACT_ID_REQUIRED_HOOKS.has(hook)) {
    if (typeof record.pactId !== "string" || !HEX_64_RE.test(record.pactId)) {
      throw new Error(`Hook payload for ${hook} must include a valid 64-hex pactId`);
    }
  } else if (record.pactId !== undefined) {
    if (typeof record.pactId !== "string" || !HEX_64_RE.test(record.pactId)) {
      throw new Error(`Hook payload for ${hook} has an invalid pactId (expected 64-hex)`);
    }
  }

  assertNoSecrets(payload, hook, new Set());
}

/**
 * Safely dispatches a typed lifecycle event to the matching hook in `hooks`.
 *
 * - Fails closed (throws) on invalid hook names, malformed payloads, or payloads containing raw secret keys.
 * - Isolates user callback errors: any synchronous throw or async rejection is caught and passed to
 *   `hooks.onHookError` (whose own errors are also swallowed) so observer failures never break settlement.
 */
export async function emitAgentHook<K extends AgentHookName>(
  hooks: AgentHooks | undefined,
  hook: K,
  payload: AgentHookPayloads[K],
): Promise<EmitHookResult> {
  validateHookInvocation(hook, payload);

  const handler = hooks?.[hook] as
    ((event: AgentHookPayloads[K]) => void | Promise<void>) | undefined;
  if (!handler) {
    return { delivered: false };
  }

  const frozenPayload = Object.freeze({ ...payload }) as unknown as AgentHookPayloads[K];

  try {
    await handler(frozenPayload);
    return { delivered: true };
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (hooks?.onHookError) {
      try {
        await hooks.onHookError({ hook, error });
      } catch {
        // Never allow a failing error reporter to abort the pact lifecycle.
      }
    }
    return { delivered: false, error };
  }
}
