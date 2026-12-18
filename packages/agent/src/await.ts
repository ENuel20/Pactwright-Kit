/** Evidence → verdict → terminal state. ROADMAP K-08. */
import type { PactState } from "@pactwright-kit/core";
import { readPact, rpcPactReader } from "./pact-read.ts";
import type { Pact } from "./buy.ts";
import type { PactwrightConfig } from "./client.ts";

export interface AwaitOptions {
  until?: "verdict" | "terminal";
  timeoutMs?: number;
  pollIntervalMs?: number;
  evidence?: { uri: string; sha256: string; mimeType: string }[];
  pactReader?: (pactId: string) => Promise<PactState>;
}

export async function awaitPact(
  config: PactwrightConfig,
  pact: Pact,
  options?: AwaitOptions,
): Promise<PactState> {
  const until = options?.until ?? "terminal";
  const evidence = options?.evidence ?? [];
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 500;

  const verdictOutput = await config.adapters.verifier.requestVerdict({
    terms: pact.terms,
    evidence,
    deliveryReceipt: pact.deliveryReceipt,
  });

  if (until === "verdict") {
    return verdictOutput.verdict === "ALLOW" ? "allowed" : "denied";
  }

  const readState: (pactId: string) => Promise<PactState> =
    options?.pactReader ??
    config.pactReader ??
    (async (id: string) => {
      // A pact the contract does not have is an error, never "funded": inventing a state here would
      // tell an agent its money is still held when nothing was ever opened.
      const status = await readPact(config.chainReader ?? rpcPactReader(config), id);
      if (!status.found) throw new Error(status.reason);
      if (status.state === "released") return pact.terms.mode === "exact-refund" ? "refunded" : "released";
      return status.state;
    });

  const deadline = Date.now() + timeoutMs;
  let currentState: PactState = "funded";

  while (Date.now() <= deadline) {
    currentState = await readState(pact.terms.pactId);
    if (currentState === "settled" || currentState === "released" || currentState === "refunded") {
      return currentState;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }

  // If deadline reached before terminal state, return the state that was observed (never invent one)
  return currentState;
}
