import type { FacilitatorClient } from "@x402/core/server";
import {
  DELIVERY_HEADER,
  clearTerminalPacts,
  facilitatorFor,
  isPactTerminal,
  markPactTerminal,
  processPayment,
  resolveSellerConfig,
  signDelivery,
  type SellerConfig,
} from "@pactwright-kit/seller";

export interface NextRouteOptions {
  config?: Partial<SellerConfig>;
  facilitator?: FacilitatorClient;
}

export function createRoute(overrides?: Partial<SellerConfig>, facilitator?: FacilitatorClient) {
  const cfg = resolveSellerConfig(overrides);
  const fac = facilitator ?? facilitatorFor(cfg);
  const options = {
    mode: "exact-refund" as const,
    price: "0.25",
    asset: "USDC" as const,
    condition: (req: Request) => {
      const url = new URL(req.url);
      return { kind: "document.translation", lang: url.searchParams.get("to") || "es", minPages: 1 };
    },
    refundWindowLedgers: 17280,
  };

  return async function handler(req: Request): Promise<Response> {
    const outcome = await processPayment(
      options,
      req,
      { url: req.url, header: (name) => req.headers.get(name) ?? undefined },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") {
      return new Response(JSON.stringify(outcome.body), {
        status: outcome.status,
        headers: { "content-type": "application/json", ...outcome.headers },
      });
    }
    const url = new URL(req.url);
    const targetLang = url.searchParams.get("to") || "es";
    const text = url.searchParams.get("text") || "Hello world";
    const translated = targetLang === "es" ? "Hola mundo" : `[Translated to ${targetLang}]: ${text}`;
    const body = JSON.stringify({ text, targetLang, translated, pages: 1 });
    const receipt = signDelivery(outcome.pactId, Buffer.from(body), cfg.deliverySecret);
    markPactTerminal(outcome.pactId);
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json", ...outcome.headers, [DELIVERY_HEADER]: receipt },
    });
  };
}

export { clearTerminalPacts };
