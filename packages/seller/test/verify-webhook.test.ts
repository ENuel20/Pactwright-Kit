import { describe, expect, it } from "vitest";
import express from "express";
import http from "node:http";
import {
  DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  signVerdictWebhook,
  verifyWebhookMiddleware,
  verifyWebhookRequest,
  verifyWebhookSignature,
  type ExpressWebhookRequest,
} from "../src/hooks/verify-webhook.ts";

const SECRET = "seller-verdict-webhook-secret-32bytes";
const NOW_MS = 1_750_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const SAMPLE_BODY = JSON.stringify({
  pactId: "ab".repeat(32),
  verdict: "allow",
  allowedAmount: "0.50",
});

function postToApp(
  app: express.Express,
  path: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        return reject(new Error("failed to bind test server"));
      }
      const req = http.request(
        `http://127.0.0.1:${addr.port}${path}`,
        { method: "POST", headers: { "content-type": "application/json", ...headers } },
        (res) => {
          let raw = "";
          res.on("data", (chunk) => {
            raw += chunk;
          });
          res.on("end", () => {
            server.close();
            resolve({
              status: res.statusCode ?? 0,
              body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
            });
          });
        },
      );
      req.on("error", (err) => {
        server.close();
        reject(err);
      });
      req.write(body);
      req.end();
    });
  });
}

describe("verify-webhook (#252)", () => {
  it("accepts a valid HMAC-SHA256 signature within the default 300s drift window", () => {
    const sig = signVerdictWebhook(SECRET, NOW_SEC, SAMPLE_BODY);
    const res = verifyWebhookSignature(
      { rawBody: SAMPLE_BODY, signature: sig, timestamp: String(NOW_SEC) },
      { secret: SECRET, now: () => NOW_MS },
    );
    expect(res).toEqual({ valid: true, timestamp: NOW_SEC, driftSeconds: 0 });
  });

  it("accepts sha256= prefixed signature and exact +/-300s boundary timestamps", () => {
    const pastTs = NOW_SEC - DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS;
    const pastSig = `sha256=${signVerdictWebhook(SECRET, pastTs, Buffer.from(SAMPLE_BODY, "utf8"))}`;
    expect(
      verifyWebhookSignature(
        { rawBody: Buffer.from(SAMPLE_BODY, "utf8"), signature: pastSig, timestamp: String(pastTs) },
        { secret: SECRET, now: () => NOW_MS },
      ),
    ).toEqual({ valid: true, timestamp: pastTs, driftSeconds: 300 });

    const futureTs = NOW_SEC + DEFAULT_WEBHOOK_MAX_DRIFT_SECONDS;
    const futureSig = signVerdictWebhook(SECRET, futureTs, SAMPLE_BODY);
    expect(
      verifyWebhookSignature(
        { rawBody: SAMPLE_BODY, signature: futureSig, timestamp: String(futureTs) },
        { secret: SECRET, now: () => NOW_MS },
      ),
    ).toEqual({ valid: true, timestamp: futureTs, driftSeconds: -300 });
  });

  it("rejects timestamps >300s in the past or >300s in the future as replay", () => {
    const staleTs = NOW_SEC - 301;
    const staleSig = signVerdictWebhook(SECRET, staleTs, SAMPLE_BODY);
    const staleRes = verifyWebhookSignature(
      { rawBody: SAMPLE_BODY, signature: staleSig, timestamp: String(staleTs) },
      { secret: SECRET, now: () => NOW_MS },
    );
    expect(staleRes.valid).toBe(false);
    if (!staleRes.valid) expect(staleRes.code).toBe("timestamp_out_of_window");

    const futureTs = NOW_SEC + 301;
    const futureSig = signVerdictWebhook(SECRET, futureTs, SAMPLE_BODY);
    const futureRes = verifyWebhookSignature(
      { rawBody: SAMPLE_BODY, signature: futureSig, timestamp: String(futureTs) },
      { secret: SECRET, now: () => NOW_MS },
    );
    expect(futureRes.valid).toBe(false);
    if (!futureRes.valid) expect(futureRes.code).toBe("timestamp_out_of_window");
  });

  it("rejects a modified body byte with the original signature", () => {
    const sig = signVerdictWebhook(SECRET, NOW_SEC, SAMPLE_BODY);
    const tampered = SAMPLE_BODY.replace("0.50", "0.51");
    const res = verifyWebhookSignature(
      { rawBody: tampered, signature: sig, timestamp: String(NOW_SEC) },
      { secret: SECRET, now: () => NOW_MS },
    );
    expect(res.valid).toBe(false);
    if (!res.valid) expect(res.code).toBe("signature_mismatch");
  });

  it("fails closed on missing/invalid headers, wrong secret, or invalid config", () => {
    const validSig = signVerdictWebhook(SECRET, NOW_SEC, SAMPLE_BODY);

    expect(
      verifyWebhookSignature({ rawBody: SAMPLE_BODY, signature: validSig, timestamp: String(NOW_SEC) }, { secret: "" }),
    ).toMatchObject({ valid: false, code: "missing_secret" });

    expect(
      verifyWebhookSignature(
        { rawBody: SAMPLE_BODY, signature: validSig, timestamp: String(NOW_SEC) },
        { secret: SECRET, maxDriftSeconds: -5, now: () => NOW_MS },
      ),
    ).toMatchObject({ valid: false, code: "invalid_config" });

    expect(
      verifyWebhookSignature({ rawBody: SAMPLE_BODY, signature: undefined, timestamp: String(NOW_SEC) }, { secret: SECRET, now: () => NOW_MS }),
    ).toMatchObject({ valid: false, code: "missing_signature" });

    expect(
      verifyWebhookSignature({ rawBody: SAMPLE_BODY, signature: validSig, timestamp: undefined }, { secret: SECRET, now: () => NOW_MS }),
    ).toMatchObject({ valid: false, code: "missing_timestamp" });

    for (const badTs of ["not-a-number", "123.45", "-100", "1e10"]) {
      expect(
        verifyWebhookSignature({ rawBody: SAMPLE_BODY, signature: validSig, timestamp: badTs }, { secret: SECRET, now: () => NOW_MS }),
      ).toMatchObject({ valid: false, code: "invalid_timestamp" });
    }

    for (const badSig of ["short", "zz".repeat(32), "ab".repeat(31), "ab".repeat(33)]) {
      expect(
        verifyWebhookSignature({ rawBody: SAMPLE_BODY, signature: badSig, timestamp: String(NOW_SEC) }, { secret: SECRET, now: () => NOW_MS }),
      ).toMatchObject({ valid: false, code: "invalid_signature_format" });
    }

    expect(
      verifyWebhookSignature(
        { rawBody: SAMPLE_BODY, signature: validSig, timestamp: String(NOW_SEC) },
        { secret: "different-secret", now: () => NOW_MS },
      ),
    ).toMatchObject({ valid: false, code: "signature_mismatch" });
  });

  it("verifies Fetch Request payloads via verifyWebhookRequest", async () => {
    const sig = signVerdictWebhook(SECRET, NOW_SEC, SAMPLE_BODY);
    const req = new Request("https://seller.example/webhooks/verdict", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [WEBHOOK_SIGNATURE_HEADER]: sig,
        [WEBHOOK_TIMESTAMP_HEADER]: String(NOW_SEC),
      },
      body: SAMPLE_BODY,
    });
    const ok = await verifyWebhookRequest(req, { secret: SECRET, now: () => NOW_MS });
    expect(ok).toEqual({ valid: true, rawBody: SAMPLE_BODY, timestamp: NOW_SEC, driftSeconds: 0 });
  });

  it("authenticates Express routes and rejects tampered or missing rawBody fail-closed", async () => {
    expect(() => verifyWebhookMiddleware({ secret: "" })).toThrow("non-empty secret");
    expect(() => verifyWebhookMiddleware({ secret: SECRET, maxDriftSeconds: -1 })).toThrow("non-negative");

    const app = express();
    const seen: ExpressWebhookRequest["webhookVerified"][] = [];
    const guard = verifyWebhookMiddleware({ secret: SECRET, now: () => NOW_MS });
    const accept: express.RequestHandler = (req, res) => {
      seen.push((req as ExpressWebhookRequest).webhookVerified);
      res.json({ ok: true });
    };
    app.post("/raw", express.raw({ type: "application/json" }), guard, accept);
    // express.json() alone drops the signed bytes, so the middleware must refuse.
    app.post("/parsed", express.json(), guard, accept);

    const headers = {
      [WEBHOOK_SIGNATURE_HEADER]: signVerdictWebhook(SECRET, NOW_SEC, SAMPLE_BODY),
      [WEBHOOK_TIMESTAMP_HEADER]: String(NOW_SEC),
    };
    expect(await postToApp(app, "/raw", SAMPLE_BODY, headers)).toEqual({ status: 200, body: { ok: true } });
    expect(seen).toEqual([{ timestamp: NOW_SEC, driftSeconds: 0 }]);

    const tampered = await postToApp(app, "/raw", SAMPLE_BODY.replace("allow", "deny"), headers);
    expect(tampered).toMatchObject({ status: 401, body: { code: "signature_mismatch" } });

    const parsed = await postToApp(app, "/parsed", SAMPLE_BODY, headers);
    expect(parsed).toMatchObject({ status: 401, body: { code: "missing_raw_body" } });
    expect(seen).toHaveLength(1);
  });
});
