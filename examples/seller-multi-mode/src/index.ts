/**
 * Multi-mode Pactwright seller reference server demonstrating:
 *  - GET  /m0/ping        — M0 (`exact-refund`, seller-cooperative), sub-$0.10 receipt-only below `verify.minAmount`
 *  - POST /m2/translate   — M2 (`escrow`, escrowed), full verifier-eligible task
 *  - POST /metered/stream — Metered (`escrow` + `meter`, escrowed), streaming voucher session
 *    with voucher ingestion (`POST /metered/stream/voucher`) and close (`POST /metered/stream/close`).
 */
import express, { type NextFunction, type Request, type Response } from "express";
import type { FacilitatorClient } from "@x402/core/server";
import { toStroops } from "@pactwright-kit/core";
import {
  createMeterHook,
  pact,
  resolveSellerConfig,
  runStartupChecks,
  validateSellerAccountAddress,
  type MeterHook,
  type SellerConfig,
} from "@pactwright-kit/seller";

export const M0_PING_PRICE = "0.05";
export const M2_TRANSLATE_PRICE = "0.50";
export const METERED_STREAM_CAP = "2.00";
export const METERED_UNIT_PRICE = "0.10";
export const VERIFY_MIN_AMOUNT = "0.10";

const PACT_ID_HEX = /^[0-9a-f]{64}$/i;
const LANG_CODE = /^[a-z]{2}(?:-[A-Z]{2})?$/;

export interface MultiModeAppOptions {
  facilitator?: FacilitatorClient;
  meterHook?: MeterHook;
  /** Optional callback invoked only when a route's price meets or exceeds `verify.minAmount`. */
  onVerifierDispatch?: (event: { pactId: string; route: string; price: string }) => void;
}

export interface MultiModeAppInstance {
  app: express.Express;
  meterHook: MeterHook;
}

/**
 * Returns true if the route's price meets or exceeds `verify.minAmount` (using exact stroops).
 * Routes strictly below `verify.minAmount` emit a signed delivery receipt without invoking the verifier.
 */
export function shouldInvokeVerifier(price: string, verify?: { minAmount: string }): boolean {
  if (!verify) return true;
  return toStroops(price) >= toStroops(verify.minAmount);
}

function validateTranslateInput(req: Request, res: Response, next: NextFunction): void {
  const body = (req.body ?? {}) as { text?: unknown; to?: unknown };
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (!text) {
    res.status(400).json({ error: "text must be a non-empty string" });
    return;
  }
  if (!LANG_CODE.test(to)) {
    res.status(400).json({ error: "to must be a valid ISO language code (e.g. 'es', 'fr')" });
    return;
  }
  next();
}

export function createMultiModeApp(
  overrides?: Partial<SellerConfig>,
  options?: MultiModeAppOptions,
): MultiModeAppInstance {
  const config = resolveSellerConfig(overrides);
  if (!config.pactContractId) {
    throw new Error("multi-mode seller requires PACT_CONTRACT_ID for M2 and Metered escrow routes");
  }

  const meterHook = options?.meterHook ?? createMeterHook({ facilitatorUrl: config.facilitatorUrl });
  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.json({
      ok: true,
      seller: config.sellerAddress,
      routes: {
        "/m0/ping": { mode: "exact-refund", trustModel: "seller-cooperative", price: M0_PING_PRICE },
        "/m2/translate": { mode: "escrow", trustModel: "escrowed", price: M2_TRANSLATE_PRICE },
        "/metered/stream": {
          mode: "escrow",
          trustModel: "escrowed",
          cap: METERED_STREAM_CAP,
          meter: { unit: "minute", unitPrice: METERED_UNIT_PRICE },
        },
      },
    });
  });

  // 1. M0 exact-refund (seller-cooperative), sub-$0.10 -> receipt-only below verify.minAmount
  const m0Verify = { minAmount: VERIFY_MIN_AMOUNT };
  app.get(
    "/m0/ping",
    pact(
      {
        mode: "exact-refund",
        price: M0_PING_PRICE,
        asset: "USDC",
        condition: () => ({ kind: "http.ok" }),
        verify: m0Verify,
        refundWindowLedgers: 17280,
      },
      config,
      options?.facilitator,
    ),
    (_req: Request, res: Response) => {
      const pactId = String(res.getHeader("X-Pactwright-Pact") ?? "");
      const invokesVerifier = shouldInvokeVerifier(M0_PING_PRICE, m0Verify);
      if (invokesVerifier) {
        options?.onVerifierDispatch?.({ pactId, route: "/m0/ping", price: M0_PING_PRICE });
      }
      res.json({
        ok: true,
        pong: true,
        mode: "exact-refund",
        trustModel: "seller-cooperative",
        verification: invokesVerifier ? "verifier-eligible" : "receipt-only",
        price: M0_PING_PRICE,
      });
    },
  );

  // 2. M2 escrow (escrowed), high-value translation task -> verifier-eligible
  const m2Verify = { minAmount: VERIFY_MIN_AMOUNT };
  app.post(
    "/m2/translate",
    validateTranslateInput,
    pact(
      {
        mode: "escrow",
        price: M2_TRANSLATE_PRICE,
        asset: "USDC",
        condition: (req: Request) => ({
          kind: "document.translation",
          lang: ((req.body as { to?: string })?.to ?? "es").trim(),
          minPages: 1,
        }),
        verify: m2Verify,
        deadlines: { verdictLedgers: 120, settleLedgers: 720 },
        refundWindowLedgers: 17280,
      },
      config,
      options?.facilitator,
    ),
    (req: Request, res: Response) => {
      const { text, to } = req.body as { text: string; to: string };
      const pactId = String(res.getHeader("X-Pactwright-Pact") ?? "");
      const invokesVerifier = shouldInvokeVerifier(M2_TRANSLATE_PRICE, m2Verify);
      if (invokesVerifier) {
        options?.onVerifierDispatch?.({ pactId, route: "/m2/translate", price: M2_TRANSLATE_PRICE });
      }
      const translated =
        to === "es" && text === "Hello world" ? "Hola mundo" : `[Translated to ${to}]: ${text}`;
      res.json({
        mode: "escrow",
        trustModel: "escrowed",
        verification: invokesVerifier ? "verifier-eligible" : "receipt-only",
        text,
        targetLang: to,
        translated,
        pages: 1,
      });
    },
  );

  // 3. Metered escrow (escrowed), streaming session opened via M2 + meter terms
  app.post(
    "/metered/stream",
    pact(
      {
        mode: "escrow",
        price: METERED_STREAM_CAP,
        asset: "USDC",
        condition: () => ({ kind: "http.ok" }),
        meter: { unit: "minute", unitPrice: METERED_UNIT_PRICE },
        deadlines: { verdictLedgers: 120, settleLedgers: 720 },
        refundWindowLedgers: 17280,
      },
      config,
      options?.facilitator,
    ),
    (_req: Request, res: Response) => {
      const pactId = String(res.getHeader("X-Pactwright-Pact") ?? "");
      res.json({
        mode: "escrow",
        trustModel: "escrowed",
        streamStatus: "open",
        pactId,
        cap: METERED_STREAM_CAP,
        meter: { unit: "minute", unitPrice: METERED_UNIT_PRICE },
      });
    },
  );

  // Receive monotonically increasing buyer-signed usage vouchers for an escrowed metered stream
  app.post("/metered/stream/voucher", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as {
      pactId?: unknown;
      buyer?: unknown;
      units?: unknown;
      signature?: unknown;
    };
    const pactId = typeof body.pactId === "string" ? body.pactId.trim() : "";
    const buyer = typeof body.buyer === "string" ? body.buyer.trim() : "";
    const units = body.units;
    const signature = typeof body.signature === "string" ? body.signature.trim() : "";

    if (!PACT_ID_HEX.test(pactId)) {
      res.status(400).json({ error: "pactId must be 64 hexadecimal characters" });
      return;
    }
    try {
      validateSellerAccountAddress(buyer);
    } catch {
      res.status(400).json({ error: "buyer must be a valid Stellar G... public key" });
      return;
    }
    if (typeof units !== "number" || !Number.isInteger(units) || units <= 0) {
      res.status(400).json({ error: "units must be a positive integer" });
      return;
    }
    if (!signature) {
      res.status(400).json({ error: "signature is required" });
      return;
    }

    try {
      const stored = await meterHook.onUsageVoucher(pactId, { units, signature }, buyer);
      res.json({
        ok: true,
        mode: "escrow",
        trustModel: "escrowed",
        pactId: stored.pactId,
        units: stored.units,
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Close an escrowed metered stream against its latest verified usage voucher
  app.post("/metered/stream/close", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { pactId?: unknown };
    const pactId = typeof body.pactId === "string" ? body.pactId.trim() : "";
    if (!PACT_ID_HEX.test(pactId)) {
      res.status(400).json({ error: "pactId must be 64 hexadecimal characters" });
      return;
    }

    try {
      const result = await meterHook.closeMeter(pactId);
      if (!result.closed) {
        res.status(502).json(result);
        return;
      }
      res.json({
        ...result,
        mode: "escrow",
        trustModel: "escrowed",
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return { app, meterHook };
}

const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 4002;
const isMain =
  process.argv[1] && (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));
if (process.env.NODE_ENV !== "test" && isMain) {
  runStartupChecks()
    .catch((err: unknown) => {
      console.warn("Startup check warning:", err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      createMultiModeApp().app.listen(port, () => {
        console.log(`Seller multi-mode example listening on http://localhost:${port}`);
      });
    });
}
