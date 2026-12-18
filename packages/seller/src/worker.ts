/** Cloudflare Workers (Fetch API) adapter: createWorkerPactwrightHandler. */
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export type WorkerRouteHandler = (request: Request) => Response | Promise<Response>;

export function createWorkerPactwrightHandler(
  options: PactRouteOptions<Request>,
  route: WorkerRouteHandler,
  config?: Partial<SellerConfig>,
  facilitator?: FacilitatorClient,
): (request: Request) => Promise<Response> {
  const cfg = resolveSellerConfig(config);
  const fac = facilitator ?? facilitatorFor(cfg);

  return async (request: Request): Promise<Response> => {
    const outcome = await processPayment(
      options,
      request,
      { url: request.url, header: (name) => request.headers.get(name) ?? undefined },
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
    const response = await route(request);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(outcome.headers)) headers.set(name, value);
    if (response.status < 200 || response.status >= 300) {
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, response.status, null);
      return new Response(await response.arrayBuffer(), { status: response.status, headers });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const receipt = signDelivery(outcome.pactId, bytes, cfg.deliverySecret);
    headers.set(DELIVERY_HEADER, receipt);
    markPactTerminal(outcome.pactId);
    await recordDelivery(cfg.deliveryLedger, outcome.pactId, response.status, receipt);
    return new Response(bytes, { status: response.status, headers });
  };
}
