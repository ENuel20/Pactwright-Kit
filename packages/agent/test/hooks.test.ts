import { describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-base";
import {
  emitAgentHook,
  type AgentHookErrorEvent,
  type AgentHookName,
  type AgentHooks,
  type DeliveredEvent,
  type FundedEvent,
  type OfferEvent,
  type SettledEvent,
  type VerdictEvent,
} from "../src/hooks.ts";

describe("agent lifecycle hooks (issue #278)", () => {
  const pactId = "ab".repeat(32);
  const buyer = Keypair.random().publicKey();
  const seller = Keypair.random().publicKey();
  const timestamp = "2026-12-18T00:00:00.000Z";

  const offerPayload: OfferEvent = {
    pactId,
    resourceUrl: "https://seller.test/translate",
    seller,
    mode: "escrow",
    amount: "1.50",
    conditionHash: "cd".repeat(32),
    timestamp,
  };

  const fundedPayload: FundedEvent = {
    pactId,
    buyer,
    seller,
    mode: "escrow",
    amount: "1.50",
    paymentTx: "ef".repeat(32),
    timestamp,
  };

  const deliveredPayload: DeliveredEvent = {
    pactId,
    bodySha256: "12".repeat(32),
    deliveryReceipt: "sha256=" + "12".repeat(32) + "; sig=abc",
    bodyBytes: 256,
    timestamp,
  };

  const verdictPayload: VerdictEvent = {
    pactId,
    verdict: "ALLOW",
    amount: "1.50",
    milestone: "initial",
    envelopeRef: "verdict-v1 sha256=" + "34".repeat(32),
    timestamp,
  };

  const settledPayload: SettledEvent = {
    pactId,
    state: "settled",
    toSeller: "1.50",
    toBuyer: "0",
    txHash: "56".repeat(32),
    timestamp,
  };

  it("delivers all five typed lifecycle hooks in sequence", async () => {
    const order: AgentHookName[] = [];
    const hooks: AgentHooks = {
      onOffer: vi.fn((e) => {
        order.push("onOffer");
        expect(e.resourceUrl).toBe("https://seller.test/translate");
      }),
      onFunded: vi.fn((e) => {
        order.push("onFunded");
        expect(e.buyer).toBe(buyer);
      }),
      onDelivered: vi.fn(async (e) => {
        order.push("onDelivered");
        expect(e.bodyBytes).toBe(256);
      }),
      onVerdict: vi.fn((e) => {
        order.push("onVerdict");
        expect(e.verdict).toBe("ALLOW");
      }),
      onSettled: vi.fn((e) => {
        order.push("onSettled");
        expect(e.state).toBe("settled");
      }),
    };

    expect((await emitAgentHook(hooks, "onOffer", offerPayload)).delivered).toBe(true);
    expect((await emitAgentHook(hooks, "onFunded", fundedPayload)).delivered).toBe(true);
    expect((await emitAgentHook(hooks, "onDelivered", deliveredPayload)).delivered).toBe(true);
    expect((await emitAgentHook(hooks, "onVerdict", verdictPayload)).delivered).toBe(true);
    expect((await emitAgentHook(hooks, "onSettled", settledPayload)).delivered).toBe(true);

    expect(order).toEqual(["onOffer", "onFunded", "onDelivered", "onVerdict", "onSettled"]);
  });

  it("returns delivered: false when hooks or the specific callback is not registered", async () => {
    expect(await emitAgentHook(undefined, "onOffer", offerPayload)).toEqual({ delivered: false });
    expect(await emitAgentHook({}, "onSettled", settledPayload)).toEqual({ delivered: false });
  });

  it("isolates synchronous callback throws and reports them via onHookError without aborting flow", async () => {
    const reported: AgentHookErrorEvent[] = [];
    const hooks: AgentHooks = {
      onFunded: () => {
        throw new Error("observer crashed synchronously");
      },
      onHookError: (info) => {
        reported.push(info);
      },
    };

    const res = await emitAgentHook(hooks, "onFunded", fundedPayload);
    expect(res.delivered).toBe(false);
    expect(res.error?.message).toBe("observer crashed synchronously");
    expect(reported).toHaveLength(1);
    expect(reported[0]?.hook).toBe("onFunded");
    expect(reported[0]?.error.message).toBe("observer crashed synchronously");
  });

  it("isolates asynchronous callback rejections and non-Error throws", async () => {
    const reported: AgentHookErrorEvent[] = [];
    const hooks: AgentHooks = {
      onVerdict: async () => {
        throw "string rejection";
      },
      onHookError: async (info) => {
        reported.push(info);
      },
    };

    const res = await emitAgentHook(hooks, "onVerdict", verdictPayload);
    expect(res.delivered).toBe(false);
    expect(res.error).toBeInstanceOf(Error);
    expect(res.error?.message).toBe("string rejection");
    expect(reported).toHaveLength(1);
    expect(reported[0]?.hook).toBe("onVerdict");
  });

  it("swallows errors thrown by onHookError itself so settlement is never aborted", async () => {
    const hooks: AgentHooks = {
      onSettled: () => {
        throw new Error("primary failure");
      },
      onHookError: () => {
        throw new Error("error handler also failed");
      },
    };

    const res = await emitAgentHook(hooks, "onSettled", settledPayload);
    expect(res.delivered).toBe(false);
    expect(res.error?.message).toBe("primary failure");
  });

  it("freezes the payload delivered to observers so callbacks cannot mutate caller state", async () => {
    const original: SettledEvent = { ...settledPayload };
    let receivedFrozen = false;
    const hooks: AgentHooks = {
      onSettled: (event) => {
        receivedFrozen = Object.isFrozen(event);
      },
    };

    await emitAgentHook(hooks, "onSettled", original);
    expect(receivedFrozen).toBe(true);
    expect(Object.isFrozen(original)).toBe(false);
  });

  describe("negative / fail-closed validation", () => {
    it("fails closed if a payload contains a raw Stellar secret key value", async () => {
      const secret = Keypair.random().secret();
      const onOffer = vi.fn();
      const onHookError = vi.fn();

      await expect(
        emitAgentHook({ onOffer, onHookError }, "onOffer", {
          ...offerPayload,
          resourceUrl: `https://seller.test/?key=${secret}`,
        }),
      ).rejects.toThrow(/must not contain a raw secret key/);

      expect(onOffer).not.toHaveBeenCalled();
      expect(onHookError).not.toHaveBeenCalled();
    });

    it("fails closed if a payload includes a forbidden secret field name", async () => {
      const onFunded = vi.fn();
      const badPayload = { ...fundedPayload, secretKey: "not-even-a-strkey" } as FundedEvent;

      await expect(emitAgentHook({ onFunded }, "onFunded", badPayload)).rejects.toThrow(
        /must not include secret field "secretKey"/,
      );
      expect(onFunded).not.toHaveBeenCalled();
    });

    it("fails closed on unknown hook names", async () => {
      await expect(
        emitAgentHook({}, "onUnknown" as AgentHookName, offerPayload as never),
      ).rejects.toThrow(/Unknown agent lifecycle hook/);
    });

    it("fails closed on null or non-object payloads", async () => {
      await expect(emitAgentHook({}, "onOffer", null as unknown as OfferEvent)).rejects.toThrow(
        /must be a non-null object/,
      );
      await expect(emitAgentHook({}, "onOffer", [] as unknown as OfferEvent)).rejects.toThrow(
        /must be a non-null object/,
      );
    });

    it("fails closed on missing or invalid 64-hex pactId and empty timestamp", async () => {
      await expect(
        emitAgentHook({}, "onFunded", { ...fundedPayload, pactId: "not-hex" }),
      ).rejects.toThrow(/valid 64-hex pactId/);

      await expect(
        emitAgentHook({}, "onOffer", { ...offerPayload, pactId: "1234" }),
      ).rejects.toThrow(/invalid pactId/);

      await expect(
        emitAgentHook({}, "onDelivered", { ...deliveredPayload, timestamp: "   " }),
      ).rejects.toThrow(/non-empty timestamp/);
    });
  });
});
