/** Node.js built-in `http` adapter: wraps an `(IncomingMessage, ServerResponse)` handler. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export type NodeHttpRouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

function requestUrl(req: IncomingMessage): string {
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() || "http";
  const host = req.headers.host || "localhost";
  const url = req.url || "/";
  return /^https?:\/\//i.test(url) ? url : `${proto}://${host}${url.startsWith("/") ? "" : "/"}${url}`;
}

export function createNodeHttpPactwrightHandler(
  options: PactRouteOptions<IncomingMessage>,
  handler: NodeHttpRouteHandler,
  config?: Partial<SellerConfig>,
  facilitator?: FacilitatorClient,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const cfg = resolveSellerConfig(config);
  const fac = facilitator ?? facilitatorFor(cfg);

  return async (req, res) => {
    const outcome = await processPayment(
      options,
      req,
      { url: requestUrl(req), header: (name) => {
        const value = req.headers[name.toLowerCase()];
        return Array.isArray(value) ? value[0] : value;
      } },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") {
      res.statusCode = outcome.status;
      for (const [name, value] of Object.entries(outcome.headers)) res.setHeader(name, value);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(outcome.body));
      return;
    }
    for (const [name, value] of Object.entries(outcome.headers)) res.setHeader(name, value);

    // Buffer the route's response until end() so the receipt can cover the exact bytes.
    const chunks: Buffer[] = [];
    let finished = false;
    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (res as any).write = function (chunk: any, ...args: any[]): boolean {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      void args;
      return true;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (res as any).end = function (chunk?: any, ...args: any[]): ServerResponse {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (!finished) {
        finished = true;
        const body = Buffer.concat(chunks);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const receipt = signDelivery(outcome.pactId, body, cfg.deliverySecret);
          res.setHeader(DELIVERY_HEADER, receipt);
          markPactTerminal(outcome.pactId);
          void recordDelivery(cfg.deliveryLedger, outcome.pactId, res.statusCode, receipt);
        } else {
          void recordDelivery(cfg.deliveryLedger, outcome.pactId, res.statusCode, null);
        }
        if (body.length > 0) originalWrite(body);
        originalEnd();
      }
      void args;
      return res;
    };

    try {
      await handler(req, res);
    } catch {
      if (!finished) {
        finished = true;
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          originalEnd(JSON.stringify({ error: "internal_error" }));
        } else {
          originalEnd();
        }
      }
    }
  };
}
