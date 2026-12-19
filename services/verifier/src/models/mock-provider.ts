/** Deterministic ModelAdapter for tests: queued readings, simulated delays, 429s and refusals. */
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { ModelAdapter, ModelReadOptions, ModelReading } from "./types.ts";
import { abortReason, requestSignal, throwIfAborted, validateTimeoutMs, waitOrAbort } from "./abort.ts";

export type MockLlmResponse =
  | { output: unknown; delayMs?: number; modelId?: string; raw?: string }
  | { refusal: true; delayMs?: number }
  | { status: number; message?: string; delayMs?: number }
  | "refusal";

export interface MockLlmCall {
  instructions: string;
  evidence: { mimeType: string; data: Uint8Array }[];
}

export interface MockLlmProviderOptions {
  responses?: MockLlmResponse[];
  delayMs?: number;
  modelId?: string;
}

export class MockLlmProvider implements ModelAdapter {
  readonly name = "mock-llm";
  readonly calls: MockLlmCall[] = [];
  private readonly queue: MockLlmResponse[];
  private readonly delayMs: number;
  private readonly modelId: string;

  constructor(options: MockLlmProviderOptions = {}) {
    if (process.env.NODE_ENV === "production") throw new Error("MockLlmProvider is disabled in production");
    this.queue = [...(options.responses ?? [])];
    this.delayMs = options.delayMs ?? 0;
    this.modelId = options.modelId ?? "mock-model";
  }

  enqueue(...responses: MockLlmResponse[]): this {
    this.queue.push(...responses);
    return this;
  }

  get remaining(): number {
    return this.queue.length;
  }

  assertCalled(times?: number): void {
    if (times !== undefined && this.calls.length !== times) {
      throw new Error(`MockLlmProvider expected ${times} calls, got ${this.calls.length}`);
    }
  }

  async read<S extends z.ZodType>(
    schema: S,
    instructions: string,
    evidence: { mimeType: string; data: Uint8Array }[],
    options?: ModelReadOptions,
  ): Promise<ModelReading<z.infer<S>> | "refusal"> {
    this.calls.push({ instructions, evidence });
    const scripted = this.queue.shift();
    if (scripted === undefined) throw new Error("MockLlmProvider: exhausted response queue (no scripted response left)");
    const delay = scripted === "refusal" ? this.delayMs : (scripted.delayMs ?? this.delayMs);
    throwIfAborted(options?.signal);
    if (options?.timeoutMs !== undefined) validateTimeoutMs(options.timeoutMs);
    if (delay > 0) {
      const signal =
        options?.timeoutMs === undefined
          ? options?.signal
          : requestSignal(options.timeoutMs, options.signal);
      if (signal) await waitOrAbort(delay, signal);
      else await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (options?.signal?.aborted) throw abortReason(options.signal);
    if (scripted === "refusal" || (typeof scripted === "object" && "refusal" in scripted)) return "refusal";
    if (typeof scripted === "object" && "status" in scripted) {
      const err = Object.assign(new Error(scripted.message ?? `mock LLM HTTP ${scripted.status}`), { status: scripted.status });
      throw err;
    }
    const response = scripted as { output: unknown; modelId?: string; raw?: string };
    const output = schema.parse(response.output) as z.infer<S>;
    const raw = response.raw ?? JSON.stringify(response.output);
    return {
      output,
      modelId: response.modelId ?? this.modelId,
      rawSha256: createHash("sha256").update(raw).digest("hex"),
    };
  }
}
