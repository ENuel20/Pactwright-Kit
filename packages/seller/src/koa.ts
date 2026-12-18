/** Koa middleware: createKoaPactwrightMiddleware. Structural types, no koa dependency. */
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export interface KoaRequestLike {
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  header?: Record<string, string | string[] | undefined>;
  get?(name: string): string | undefined;
}

export interface KoaContextLike {
  request?: KoaRequestLike;
  req?: KoaRequestLike & { url?: string };
  url?: string;
  method?: string;
  status: number;
  body?: unknown;
  set(name: string, value: string): void;
  get?(name: string): string | undefined;
}

export type KoaNext = () => Promise<unknown> | unknown;

function headerOf(ctx: KoaContextLike, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const source of [ctx.req, ctx.request]) {
    if (!source) continue;
    const hdrs = source.headers ?? source.header;
    const value = hdrs?.[lower] ?? hdrs?.[name];
    if (Array.isArray(value)) return value[0];
    if (typeof value === "string") return value;
    if (source.get) {
      const got = source.get.call(source, name);
      if (got !== undefined) return got;
    }
  }
  return ctx.get?.(name);
}

function requestUrl(ctx: KoaContextLike): string {
  const url = ctx.url ?? ctx.request?.url ?? ctx.req?.url ?? "/";
  return /^https?:\/\//i.test(url) ? url : `http://localhost${url.startsWith("/") ? "" : "/"}${url}`;
}

function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined) return new Uint8Array();
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return Buffer.from(body);
  return Buffer.from(JSON.stringify(body));
}

export function createKoaPactwrightMiddleware(
  options: PactRouteOptions<KoaContextLike>,
  config?: Partial<SellerConfig>,
  facilitator?: FacilitatorClient,
) {
  const cfg = resolveSellerConfig(config);
  const fac = facilitator ?? facilitatorFor(cfg);

  return async (ctx: KoaContextLike, next: KoaNext): Promise<void> => {
    const outcome = await processPayment(
      options,
      ctx,
      { url: requestUrl(ctx), header: (name) => headerOf(ctx, name) },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") {
      ctx.status = outcome.status;
      for (const [name, value] of Object.entries(outcome.headers)) ctx.set(name, value);
      ctx.body = outcome.body;
      return;
    }
    for (const [name, value] of Object.entries(outcome.headers)) ctx.set(name, value);
    await next();
    if (ctx.status >= 200 && ctx.status < 300) {
      const receipt = signDelivery(outcome.pactId, bodyBytes(ctx.body), cfg.deliverySecret);
      ctx.set(DELIVERY_HEADER, receipt);
      markPactTerminal(outcome.pactId);
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, ctx.status, receipt);
    } else {
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, ctx.status, null);
    }
  };
}
