/**
 * A seller endpoint protected by a Pactwright pact.
 *
 * A buyer that calls the route without paying gets `402 Payment Required` with the pact terms: the price,
 * the condition the delivery will be judged against, and the verifier. A buyer that pays gets the content
 * and a signed delivery receipt in `X-Pactwright-Delivery`.
 *
 * Replace `deliver()` with what you actually sell, and `condition()` with what "delivered correctly" means
 * for it.
 */
import express, { type Request, type Response } from "express";
import type { FacilitatorClient } from "@x402/core/server";
import { pact, resolveSellerConfig, runStartupChecks, type SellerConfig } from "@pactwright-kit/seller";
import { settings } from "./settings.ts";

/** What "delivered correctly" means for one request. Frozen into the pact before the buyer pays. */
function condition(req: Request) {
  return {
    kind: "document.translation",
    lang: typeof req.query.to === "string" ? req.query.to : "es",
    minPages: 1,
  };
}

/** What you sell. This stand-in returns a fixed translation. */
function deliver(req: Request) {
  const targetLang = typeof req.query.to === "string" ? req.query.to : "es";
  const text = typeof req.query.text === "string" ? req.query.text : "Hello world";
  return { text, targetLang, translated: targetLang === "es" ? "Hola mundo" : `[${targetLang}] ${text}`, pages: 1 };
}

export function createApp(overrides?: Partial<SellerConfig>, facilitator?: FacilitatorClient): express.Express {
  const config = resolveSellerConfig(overrides);
  const app = express();
  app.use(express.json());

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, seller: config.sellerAddress, route: settings.route, mode: settings.mode, price: settings.price });
  });

  app.get(
    settings.route,
    pact(
      {
        mode: settings.mode,
        price: settings.price,
        asset: "USDC",
        condition,
        // Below this amount the purchase gets a receipt and no verdict.
        verify: { minAmount: "0.10" },
        // How long a buyer may claim a refund in exact-refund mode: about one day of ledgers.
        refundWindowLedgers: 17280,
      },
      config,
      facilitator,
    ),
    (req: Request, res: Response) => {
      res.json(deliver(req));
    },
  );

  return app;
}

const port = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : 4000;
const isMain = Boolean(process.argv[1]) && /index\.(ts|js)$/.test(process.argv[1]!);

if (process.env.NODE_ENV !== "test" && isMain) {
  let app: express.Express;
  try {
    app = createApp();
  } catch (err) {
    // Missing configuration is the usual first-run failure; say which file fixes it.
    console.error(`Could not start: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Copy .env.example to .env, fill it in, and start with: node --env-file=.env src/index.ts");
    process.exit(1);
  }
  runStartupChecks()
    .catch((err: unknown) => {
      console.warn(`Startup check: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      app.listen(port, () => {
        console.log(`Selling ${settings.route} for ${settings.price} USDC (${settings.mode}) on http://localhost:${port}`);
      });
    });
}
