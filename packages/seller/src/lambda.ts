/** AWS Lambda adapter for API Gateway HTTP API v2 events and results. */
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export interface LambdaHttpEvent {
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string; sourceIp?: string } };
}

export interface LambdaHttpResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
  isBase64Encoded?: boolean;
  cookies?: string[];
}

export type LambdaRouteHandler = (event: LambdaHttpEvent) => LambdaHttpResult | Promise<LambdaHttpResult>;

/** Case-insensitive header lookup for API Gateway v2 events. */
function header(event: LambdaHttpEvent, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function eventUrl(event: LambdaHttpEvent): string {
  const host = header(event, "host") ?? "lambda.local";
  const path = event.rawPath ?? "/";
  const query = event.rawQueryString;
  return `https://${host}${path.startsWith("/") ? path : `/${path}`}${query ? `?${query}` : ""}`;
}

function jsonResult(statusCode: number, body: unknown, headers: Record<string, string> = {}): LambdaHttpResult {
  return {
    statusCode,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  };
}

export function createLambdaPactwrightHandler(
  options: PactRouteOptions<LambdaHttpEvent>,
  handler: LambdaRouteHandler,
  config?: Partial<SellerConfig>,
  facilitator?: FacilitatorClient,
): (event: LambdaHttpEvent) => Promise<LambdaHttpResult> {
  const cfg = resolveSellerConfig(config);
  const fac = facilitator ?? facilitatorFor(cfg);

  return async (event: LambdaHttpEvent): Promise<LambdaHttpResult> => {
    const outcome = await processPayment(
      options,
      event,
      { url: eventUrl(event), header: (name) => header(event, name) },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") return jsonResult(outcome.status, outcome.body, outcome.headers);

    let result: LambdaHttpResult;
    try {
      result = await handler(event);
    } catch {
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, 500, null);
      return jsonResult(500, { error: "route handler failed" });
    }
    const headers = { ...(result.headers ?? {}) };
    const lower = new Map(Object.entries(headers).map(([k]) => [k.toLowerCase(), k]));
    const setHeader = (name: string, value: string) => {
      const existing = lower.get(name.toLowerCase());
      if (existing && existing !== name) delete headers[existing];
      headers[name] = value;
      lower.set(name.toLowerCase(), name);
    };
    for (const [name, value] of Object.entries(outcome.headers)) setHeader(name, value);
    const statusCode = result.statusCode;
    const rawBytes = result.isBase64Encoded
      ? Buffer.from(result.body ?? "", "base64")
      : Buffer.from(result.body ?? "", "utf8");

    if (statusCode < 200 || statusCode >= 300) {
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, statusCode, null);
      return { ...result, headers };
    }
    const receipt = signDelivery(outcome.pactId, rawBytes, cfg.deliverySecret);
    setHeader(DELIVERY_HEADER, receipt);
    markPactTerminal(outcome.pactId);
    await recordDelivery(cfg.deliveryLedger, outcome.pactId, statusCode, receipt);
    return { ...result, headers };
  };
}
