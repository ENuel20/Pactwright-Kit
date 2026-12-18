/** Structural NestJS guard, delivery interceptor and exception without a @nestjs/common dependency. */
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export interface NestRequestLike {
  url?: string;
  originalUrl?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  [key: string]: unknown;
}

export interface NestResponseLike {
  statusCode?: number;
  setHeader?(name: string, value: string): unknown;
  header?(name: string, value: string): unknown;
}

export interface NestExecutionContextLike {
  switchToHttp(): {
    getRequest(): NestRequestLike;
    getResponse(): NestResponseLike;
  };
}

export interface NestCallHandlerLike {
  handle(): Promise<unknown> | unknown;
}

export class PactwrightHttpException extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Record<string, string>;
  constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
    super(typeof body === "object" && body !== null && "error" in body ? String((body as { error: unknown }).error) : `Pactwright HTTP ${status}`);
    this.name = "PactwrightHttpException";
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

interface PaidContext {
  pactId: string;
  cfg: ReturnType<typeof resolveSellerConfig>;
  headers: Record<string, string>;
}

const PAID = new WeakMap<object, PaidContext>();

function headerValue(request: NestRequestLike, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() !== target) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function requestUrl(request: NestRequestLike): string {
  const raw = request.url ?? request.originalUrl ?? "/";
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://nest.local${raw.startsWith("/") ? raw : `/${raw}`}`;
}

export interface PactwrightGuardOptions<Req = NestRequestLike> {
  route: PactRouteOptions<Req>;
  config?: Partial<SellerConfig>;
  facilitator?: FacilitatorClient;
}

export class PactwrightGuard<Req = NestRequestLike> {
  private readonly route: PactRouteOptions<Req>;
  private readonly config: Partial<SellerConfig> | undefined;
  private readonly facilitator: FacilitatorClient | undefined;

  constructor(options: PactwrightGuardOptions<Req>) {
    this.route = options.route;
    this.config = options.config;
    this.facilitator = options.facilitator;
  }

  async canActivate(context: NestExecutionContextLike): Promise<boolean> {
    const cfg = resolveSellerConfig(this.config);
    const fac = this.facilitator ?? facilitatorFor(cfg);
    const http = context.switchToHttp();
    const request = http.getRequest();
    const outcome = await processPayment(
      this.route,
      request as Req,
      { url: requestUrl(request), header: (name) => headerValue(request, name) },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") {
      throw new PactwrightHttpException(outcome.status, outcome.body, outcome.headers);
    }
    const paid: PaidContext = { pactId: outcome.pactId, cfg, headers: outcome.headers };
    PAID.set(request, paid);
    return true;
  }
}

export function nestResultBytes(value: unknown): Buffer {
  if (typeof value === "string") return Buffer.from(value, "utf8");
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value === undefined) return Buffer.alloc(0);
  return Buffer.from(JSON.stringify(value), "utf8");
}

export class PactwrightDeliveryInterceptor {
  async intercept(context: NestExecutionContextLike, next: NestCallHandlerLike): Promise<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const paid = PAID.get(request);
    const result = await next.handle();
    if (!paid) return result;
    const response = http.getResponse();
    const setHeader = (name: string, value: string) => {
      if (typeof response.setHeader === "function") response.setHeader(name, value);
      else if (typeof response.header === "function") response.header(name, value);
    };
    for (const [name, value] of Object.entries(paid.headers)) setHeader(name, value);
    const status = typeof response.statusCode === "number" ? response.statusCode : 200;
    if (status < 200 || status >= 300) {
      await recordDelivery(paid.cfg.deliveryLedger, paid.pactId, status, null);
      return result;
    }
    const receipt = signDelivery(paid.pactId, nestResultBytes(result), paid.cfg.deliverySecret);
    setHeader(DELIVERY_HEADER, receipt);
    markPactTerminal(paid.pactId);
    await recordDelivery(paid.cfg.deliveryLedger, paid.pactId, status, receipt);
    return result;
  }
}
