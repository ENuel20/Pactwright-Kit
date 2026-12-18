import { Hono } from "hono";
import type { FacilitatorClient } from "@x402/core/server";
import {
  challengeHandlerHono,
  createSettleHook,
  defaultDeliveryLedger,
  handleAutoSettle,
  pactHono,
  resolveSellerConfig,
  type SellerConfig,
} from "@pactwright-kit/seller";

// Accensa settlement reporting is optional: it runs only when both variables are set.
const indexerUrl = process.env.ACCENSA_INDEXER_URL;
const privateKeyHex = process.env.ACCENSA_PRIVATE_KEY_HEX;
export const settleHook = indexerUrl && privateKeyHex ? createSettleHook({ method: "GET", indexerUrl, privateKeyHex }) : undefined;

export function createApp(overrides?: Partial<SellerConfig>, facilitator?: FacilitatorClient): Hono {
  const config = resolveSellerConfig(overrides);
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, seller: config.sellerAddress }));
  app.get(
    "/translate",
    pactHono(
      {
        mode: "exact-refund",
        price: "0.25",
        asset: "USDC",
        condition: (req) => {
          const url = new URL(req.url);
          return { kind: "document.translation", lang: url.searchParams.get("to") || "es", minPages: 1 };
        },
        verify: { minAmount: "0.10" },
        refundWindowLedgers: 17280,
      },
      config,
      facilitator,
    ),
    (c) => {
      const url = new URL(c.req.url);
      const targetLang = url.searchParams.get("to") || "es";
      const text = url.searchParams.get("text") || "Hello world";
      const translated = targetLang === "es" ? "Hola mundo" : `[Translated to ${targetLang}]: ${text}`;
      return c.json({ text, targetLang, translated, pages: 1 });
    },
  );
  app.post("/webhooks/verifier/challenge", challengeHandlerHono(defaultDeliveryLedger));
  app.post("/webhooks/settle", async (c) => {
    const event = await c.req.json().catch(() => null);
    if (!event || typeof event !== "object") return c.json({ error: "invalid event" }, 400);
    const result = await handleAutoSettle(event as never);
    await settleHook?.({ result: { success: true } as never, paymentPayload: { resource: { url: c.req.url } } });
    return c.json(result);
  });
  return app;
}
