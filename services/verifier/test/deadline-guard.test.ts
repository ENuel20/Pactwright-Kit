import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Keypair } from "@pactwright-kit/witness-core";
import {
  conditionHash,
  deliveryMessage,
  pactId as derivePactId,
  toStroops,
  type PactTerms,
} from "@pactwright-kit/core";
import {
  DeadlineExpiredError,
  DeadlineGuard,
  SECONDS_PER_LEDGER,
  awaitWithDeadline,
  computeRemainingSeconds,
  createDeadlineGuard,
  remainingSeconds,
} from "../src/deadline-guard.ts";
import { runPipeline } from "../src/pipeline.ts";
import { checkTermsAgainstChain, type ChainReader, type OnChainPact } from "../src/chain-terms.ts";
import { clearIssuedAttestations, hasIssuedAttestation } from "../src/sign.ts";
import { ProviderNeutralLLMAdapter } from "../src/models/llm.ts";
import type { ModelAdapter, ModelReadOptions, ModelReading } from "../src/models/types.ts";
import { createApp, verdictDeadlineFor } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";

const translationCondition = {
  kind: "document.translation",
  lang: "es",
  minPages: 1,
  maxUntranslatedSegments: 0,
};
const translationHash = conditionHash(translationCondition);
const translationReading = {
  detectedLanguage: "es",
  pageCount: 1,
  isTranslationOfSource: true,
  untranslatedSegments: 0,
  notes: "deadline fixture",
};

const verifierKey = Keypair.random();
const deliveryKey = Keypair.random();
const buyer = Keypair.random();
const evidenceBytes = Buffer.from("Hola mundo, esta es una traducción al español");
const evidenceSha256 = createHash("sha256").update(evidenceBytes).digest("hex");
const evidence = [
  {
    type: "document" as const,
    uri: "https://blob.test/deadline.txt",
    sha256: evidenceSha256,
    mimeType: "text/plain",
    uploader: buyer.publicKey(),
    createdAt: "2026-12-19T00:00:00.000Z",
  },
];

function termsFor(overrides: Partial<PactTerms> = {}): PactTerms {
  return {
    pactId: randomBytes(32).toString("hex"),
    mode: "exact-refund",
    buyer: buyer.publicKey(),
    seller: deliveryKey.publicKey(),
    resourceUrl: "https://seller.test/translate",
    cap: "1.00",
    nonce: "1",
    conditionHash: translationHash,
    condition: translationCondition,
    verifier: "03".repeat(32),
    deliveryKey: deliveryKey.rawPublicKey().toString("hex"),
    metered: false,
    refundWindowLedgers: 0,
    verdictDeadline: 100,
    settleDeadline: 200,
    ...overrides,
  };
}

function receiptFor(terms: PactTerms): string {
  const signature = deliveryKey.sign(Buffer.from(deliveryMessage(terms.pactId, evidenceSha256)));
  return `sha256=${evidenceSha256}; sig=${Buffer.from(signature).toString("base64")}`;
}

interface SpyModel {
  model: ModelAdapter;
  calls: (ModelReadOptions | undefined)[];
}

function spyModel(): SpyModel {
  const calls: (ModelReadOptions | undefined)[] = [];
  const model: ModelAdapter = {
    name: "spy-model",
    async read<S extends z.ZodType>(
      schema: S,
      _instructions: string,
      _evidence: { mimeType: string; data: Uint8Array }[],
      options?: ModelReadOptions,
    ): Promise<ModelReading<z.infer<S>> | "refusal"> {
      calls.push(options);
      return {
        output: schema.parse(translationReading) as z.infer<S>,
        modelId: "spy-model-v1",
        rawSha256: "a".repeat(64),
      };
    },
  };
  return { model, calls };
}

async function runWith(
  terms: PactTerms,
  ledgerSeq: number | undefined,
  model: ModelAdapter,
): Promise<Awaited<ReturnType<typeof runPipeline>>> {
  return runPipeline(
    { terms, evidence, deliveryReceipt: receiptFor(terms), milestone: "delivery" },
    {
      verifierKey,
      modelAdapter: model,
      evidenceLoader: async () => evidenceBytes,
      ...(ledgerSeq === undefined ? {} : { ledgerSeq }),
    },
  );
}

describe("verdict deadline arithmetic (V-74, issue #307)", () => {
  it("turns ledger headroom into seconds at five seconds per ledger", () => {
    expect(SECONDS_PER_LEDGER).toBe(5);
    expect(remainingSeconds(120, 100)).toBe(100);
    expect(computeRemainingSeconds(120, 100)).toBe(100);
    expect(remainingSeconds(100, 100)).toBe(0);
    expect(remainingSeconds(99, 100)).toBe(-5);
    expect(remainingSeconds(1, 1)).toBe(0);
  });

  it("reports an active guard's headroom in ledgers, seconds and milliseconds", () => {
    const guard = createDeadlineGuard(102, 100);
    expect(guard).toBeInstanceOf(DeadlineGuard);
    expect(guard.verdictDeadline).toBe(102);
    expect(guard.currentLedger).toBe(100);
    expect(guard.remainingLedgers).toBe(2);
    expect(guard.remainingSeconds).toBe(10);
    expect(guard.remainingMs).toBe(10_000);
    expect(guard.expired).toBe(false);
    expect(() => guard.assertActive()).not.toThrow();
  });

  it("rejects a pact at or past its deadline immediately", () => {
    for (const [deadline, current, expected] of [
      [100, 100, 0],
      [100, 101, -5],
      [100, 200, -500],
    ] as const) {
      const guard = new DeadlineGuard(deadline, current);
      expect(guard.expired).toBe(true);
      expect(guard.remainingSeconds).toBe(expected);
      expect(guard.remainingMs).toBe(0);
      expect(() => guard.assertActive()).toThrow(DeadlineExpiredError);
      expect(() => guard.createSignal()).toThrow(DeadlineExpiredError);
      expect(() => guard.capTimeoutMs(1_000)).toThrow(DeadlineExpiredError);
    }
  });

  it("carries the deadline, ledger and headroom on the typed error", () => {
    const error = new DeadlineExpiredError(100, 101);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("DeadlineExpiredError");
    expect(error.verdictDeadline).toBe(100);
    expect(error.currentLedger).toBe(101);
    expect(error.remainingSeconds).toBe(-5);
    expect(error.message).toMatch(/deadline 100 has passed at ledger 101/);
  });

  it("caps a requested timeout to the remaining headroom, never extending it", () => {
    const guard = new DeadlineGuard(102, 100);
    expect(guard.capTimeoutMs(60_000)).toBe(10_000);
    expect(guard.capTimeoutMs(10_000)).toBe(10_000);
    expect(guard.capTimeoutMs(1)).toBe(1);
    expect(() => guard.capTimeoutMs(0)).toThrow(RangeError);
    expect(() => guard.capTimeoutMs(-1)).toThrow(RangeError);
    expect(() => guard.capTimeoutMs(Number.NaN)).toThrow(RangeError);
    expect(() => guard.capTimeoutMs(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it.each([
    ["a negative deadline", -1, 100],
    ["a fractional deadline", 100.5, 100],
    ["a NaN deadline", Number.NaN, 100],
    ["an infinite deadline", Number.POSITIVE_INFINITY, 100],
    ["a deadline beyond u32", 4_294_967_296, 100],
    ["a negative ledger", 100, -1],
    ["a fractional ledger", 100, 1.5],
    ["a NaN ledger", 100, Number.NaN],
    ["an infinite ledger", 100, Number.NEGATIVE_INFINITY],
    ["a ledger beyond u32", 100, 4_294_967_296],
    ["a string deadline", "100" as unknown as number, 100],
  ])("fails closed on %s", (_name, deadline, current) => {
    expect(() => remainingSeconds(deadline, current)).toThrow(RangeError);
    expect(() => new DeadlineGuard(deadline, current)).toThrow(RangeError);
  });
});

describe("deadline-bounded AbortSignal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts with DeadlineExpiredError exactly when the headroom elapses", async () => {
    const guard = new DeadlineGuard(102, 100);
    const deadline = guard.createSignal();
    expect(deadline.timeoutMs).toBe(10_000);
    expect(deadline.signal.aborted).toBe(false);

    const outcome = awaitWithDeadline(new Promise<never>(() => undefined), deadline.signal).then(
      () => "resolved" as const,
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(9_999);
    expect(deadline.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(DeadlineExpiredError);
    expect((error as DeadlineExpiredError).verdictDeadline).toBe(102);
    expect(deadline.signal.aborted).toBe(true);
    expect(deadline.signal.reason).toBe(error);
    deadline.dispose();
  });

  it("disposes its timer idempotently so a finished call never aborts later", async () => {
    const deadline = new DeadlineGuard(102, 100).createSignal();
    deadline.dispose();
    deadline.dispose();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(deadline.signal.aborted).toBe(false);
  });
});

describe("awaitWithDeadline", () => {
  it("returns the model reading when it settles first", async () => {
    const controller = new AbortController();
    await expect(awaitWithDeadline(Promise.resolve(42), controller.signal)).resolves.toBe(42);
  });

  it("rejects with the caller's reason when the deadline fires first", async () => {
    const controller = new AbortController();
    const outcome = awaitWithDeadline(new Promise<never>(() => undefined), controller.signal).then(
      () => "resolved" as const,
      (error: unknown) => error,
    );
    controller.abort(new Error("deadline fired"));
    expect(await outcome).toBeInstanceOf(Error);
    await expect(outcome).resolves.toMatchObject({ message: "deadline fired" });
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already too late"));
    await expect(awaitWithDeadline(Promise.resolve(1), controller.signal)).rejects.toThrow(
      "already too late",
    );
  });

  it("passes through a model failure unchanged", async () => {
    const controller = new AbortController();
    await expect(awaitWithDeadline(Promise.reject(new Error("model exploded")), controller.signal)).rejects.toThrow(
      "model exploded",
    );
  });
});

describe("runPipeline deadline integration", () => {
  beforeEach(() => {
    clearIssuedAttestations();
  });

  it("rejects an expired pact before any model call or signing", async () => {
    const terms = termsFor({ mode: "escrow", verdictDeadline: 100 });
    const spy = spyModel();
    await expect(runWith(terms, 100, spy.model)).rejects.toBeInstanceOf(DeadlineExpiredError);
    expect(spy.calls).toHaveLength(0);
    expect(hasIssuedAttestation(terms.pactId)).toBe(false);
  });

  it("rejects a pact whose deadline was already passed by several ledgers", async () => {
    const terms = termsFor({ mode: "escrow", verdictDeadline: 100 });
    const spy = spyModel();
    await expect(runWith(terms, 103, spy.model)).rejects.toMatchObject({
      name: "DeadlineExpiredError",
      remainingSeconds: -15,
    });
    expect(spy.calls).toHaveLength(0);
  });

  it("enforces the on-chain deadline when the terms omit it or claim a later one", async () => {
    for (const verdictDeadline of [undefined, 10_000]) {
      const terms = termsFor({ mode: "escrow", verdictDeadline });
      const spy = spyModel();
      await expect(
        runPipeline(
          { terms, evidence, deliveryReceipt: receiptFor(terms), milestone: "delivery" },
          { verifierKey, modelAdapter: spy.model, evidenceLoader: async () => evidenceBytes, ledgerSeq: 101, verdictDeadline: 100 },
        ),
      ).rejects.toBeInstanceOf(DeadlineExpiredError);
      expect(spy.calls).toHaveLength(0);
    }
  });

  it("still judges a dispute after the verdict deadline", async () => {
    const terms = termsFor({ verdictDeadline: 100 });
    const spy = spyModel();
    const result = await runPipeline(
      { terms, evidence, deliveryReceipt: receiptFor(terms), milestone: "dispute-1" },
      { verifierKey, modelAdapter: spy.model, evidenceLoader: async () => evidenceBytes, ledgerSeq: 500 },
    );
    expect(result).toMatchObject({ envelope: expect.anything() });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]?.signal).toBeUndefined();
  });

  it("requires the current ledger when the terms carry a deadline", async () => {
    const spy = spyModel();
    await expect(runWith(termsFor(), undefined, spy.model)).rejects.toThrow(
      /ledgerSeq is required to check verdictDeadline/,
    );
    expect(spy.calls).toHaveLength(0);
  });

  it.each([
    ["a NaN deadline", termsFor({ verdictDeadline: Number.NaN }), 100],
    ["an infinite ledger", termsFor(), Number.POSITIVE_INFINITY],
    ["a negative ledger", termsFor(), -1],
    ["a fractional ledger", termsFor(), 100.5],
  ])("fails closed on %s before any model call", async (_name, terms, ledgerSeq) => {
    const spy = spyModel();
    await expect(runWith(terms, ledgerSeq, spy.model)).rejects.toBeInstanceOf(RangeError);
    expect(spy.calls).toHaveLength(0);
  });

  it("passes the remaining headroom and deadline signal to the model adapter", async () => {
    const terms = termsFor({ verdictDeadline: 102 });
    const spy = spyModel();
    const result = await runWith(terms, 100, spy.model);
    expect(result).not.toBe("no-verdict");
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]?.timeoutMs).toBe(10_000);
    expect(spy.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(spy.calls[0]?.signal?.aborted).toBe(false);
  });

  it("caps a one-ledger headroom to five seconds", async () => {
    const terms = termsFor({ verdictDeadline: 101 });
    const spy = spyModel();
    await runWith(terms, 100, spy.model);
    expect(spy.calls[0]?.timeoutMs).toBe(5_000);
  });

  it("fails closed on the deadline even when the adapter ignores its signal", async () => {
    vi.useFakeTimers();
    try {
      const terms = termsFor({ mode: "escrow", verdictDeadline: 101 });
      const model: ModelAdapter = {
        name: "hung-model",
        read: async () => new Promise<never>(() => undefined),
      };
      const outcome = runWith(terms, 100, model).then(
        () => "resolved" as const,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      const error = await outcome;
      expect(error).toBeInstanceOf(DeadlineExpiredError);
      expect(hasIssuedAttestation(terms.pactId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("model adapters honour caller deadlines", () => {
  it("refuses a read whose caller signal is already aborted", async () => {
    const adapter = new ProviderNeutralLLMAdapter({ mockReading: translationReading });
    const controller = new AbortController();
    controller.abort(new Error("deadline already passed"));
    await expect(
      adapter.read(z.object({ ok: z.boolean() }), "instructions", [], { signal: controller.signal }),
    ).rejects.toThrow("deadline already passed");
  });

  it("rejects a non-positive per-read timeout instead of using it", async () => {
    const adapter = new ProviderNeutralLLMAdapter({ mockReading: translationReading });
    await expect(
      adapter.read(z.object({ ok: z.boolean() }), "instructions", [], { timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe("server reports an expired deadline without counting a failure", () => {
  it("answers 410 with the deadline, ledger and headroom", async () => {
    const terms = termsFor({ verdictDeadline: 10 });
    const app = createApp({
      verifierKey,
      store: new MemoryVerdictStore(),
      checkTerms: async () => [],
      pipeline: async () => {
        throw new DeadlineExpiredError(10, 10);
      },
    });
    const res = await app.request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terms, evidence }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      error: "verdict_deadline_passed",
      verdictDeadline: 10,
      currentLedger: 10,
      remainingSeconds: 0,
    });
    const health = (await (await app.request("/health")).json()) as {
      verdictRequests: number;
      verdictFailures: number;
    };
    expect(health).toMatchObject({ verdictRequests: 1, verdictFailures: 0 });
  });
});

describe("the on-chain verdict deadline is part of the terms check", () => {
  const PACT = "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6";
  const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
  const condition = { kind: "document.translation", lang: "es", minPages: 1 };
  const condHash = conditionHash(condition);
  const id = derivePactId(PACT, buyer.publicKey(), deliveryKey.publicKey(), 7n, condHash);
  const terms: PactTerms = {
    pactId: id,
    mode: "escrow",
    buyer: buyer.publicKey(),
    seller: deliveryKey.publicKey(),
    resourceUrl: "https://seller.test/translate",
    cap: "1.00",
    nonce: "7",
    conditionHash: condHash,
    condition,
    verifier: "03".repeat(32),
    deliveryKey: deliveryKey.rawPublicKey().toString("hex"),
    metered: false,
    refundWindowLedgers: 0,
    verdictDeadline: 100,
    settleDeadline: 200,
  };

  function reader(verdictDeadline?: number): ChainReader {
    const pact: OnChainPact = {
      buyer: buyer.publicKey(),
      seller: deliveryKey.publicKey(),
      cap: toStroops("1.00"),
      conditionHash: condHash,
      state: 1,
      ...(verdictDeadline === undefined ? {} : { verdictDeadline }),
    };
    return {
      pactContract: PACT,
      tokenContract: async () => USDC,
      getPact: async () => pact,
      sellerDeliveryKey: async () => null,
    };
  }

  it("accepts terms whose deadline matches the pact", async () => {
    expect(await checkTermsAgainstChain(terms, "delivery", reader(100))).toEqual([]);
  });

  it("accepts terms without a deadline, as the agent SDK sends them, and takes it from the pact", async () => {
    const { verdictDeadline: _dropped, ...withoutDeadline } = terms;
    expect(await checkTermsAgainstChain(withoutDeadline as PactTerms, "delivery", reader(100))).toEqual([]);
    const input = { terms: withoutDeadline as PactTerms, milestone: "delivery" as const };
    expect(await verdictDeadlineFor(reader(100), input)).toEqual({ verdictDeadline: 100 });
    expect(await verdictDeadlineFor(reader(100), { ...input, milestone: "dispute-1" })).toEqual({});
    expect(await verdictDeadlineFor(reader(100), { ...input, terms: { ...terms, mode: "exact-refund" } })).toEqual({});
  });

  it("refuses an inflated deadline", async () => {
    expect(await checkTermsAgainstChain({ ...terms, verdictDeadline: 101 }, "delivery", reader(100))).toContain(
      "verdictDeadline does not match the pact on-chain",
    );
  });
});
