import { describe, expect, it } from "vitest";
import {
  NotImplementedError,
  notImplemented,
  PACTWRIGHT_ERROR_CODES,
  PactwrightBudgetError,
  PactwrightCryptoError,
  PactwrightError,
  PactwrightNetworkError,
  PactwrightSchemaError,
  isPactwrightError,
  isPactwrightErrorCode,
} from "../src/index.ts";

describe("PactwrightError hierarchy", () => {
  it("preserves NotImplementedError and notImplemented helper", () => {
    expect(() => notImplemented("K-99")).toThrow(NotImplementedError);
    try {
      notImplemented("K-99");
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(NotImplementedError);
      expect((err as NotImplementedError).task).toBe("K-99");
      expect((err as NotImplementedError).name).toBe("NotImplementedError");
    }
  });

  it("constructs PactwrightError with defaults, instanceof, and Error.cause", () => {
    const rootCause = new Error("socket hang up");
    const err = new PactwrightError("Upstream verifier timed out", {
      code: "NETWORK_TIMEOUT",
      cause: rootCause,
      details: { url: "https://verifier.test/v1/verdicts", timeoutMs: 5000 },
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PactwrightError);
    expect(isPactwrightError(err)).toBe(true);
    expect(err.name).toBe("PactwrightError");
    expect(err.code).toBe("NETWORK_TIMEOUT");
    expect(err.retryable).toBe(true);
    expect(err.cause).toBe(rootCause);
    expect(err.details).toEqual({ url: "https://verifier.test/v1/verdicts", timeoutMs: 5000 });
  });

  it("allows overriding retryable explicitly", () => {
    const err = new PactwrightError("Permanent network misconfiguration", {
      code: "NETWORK_ERROR",
      retryable: false,
    });
    expect(err.retryable).toBe(false);
  });

  it("supports typed subclasses preserving instanceof hierarchy", () => {
    const netErr = new PactwrightNetworkError("Timed out", { code: "NETWORK_TIMEOUT" });
    const defaultNetErr = new PactwrightNetworkError("Connection refused");
    const budgetErr = new PactwrightBudgetError("Exceeds daily cap", { details: { cap: "5.00" } });
    const schemaErr = new PactwrightSchemaError("Invalid PactwrightExtra");
    const cryptoErr = new PactwrightCryptoError("Digest mismatch");
    const receiptErr = new PactwrightCryptoError("Bad receipt signature", {
      code: "RECEIPT_INVALID",
    });

    expect(netErr).toBeInstanceOf(PactwrightNetworkError);
    expect(netErr).toBeInstanceOf(PactwrightError);
    expect(netErr).toBeInstanceOf(Error);
    expect(netErr.name).toBe("PactwrightNetworkError");
    expect(netErr.code).toBe("NETWORK_TIMEOUT");
    expect(netErr.retryable).toBe(true);

    expect(defaultNetErr.code).toBe("NETWORK_ERROR");
    expect(defaultNetErr.retryable).toBe(true);

    expect(budgetErr).toBeInstanceOf(PactwrightBudgetError);
    expect(budgetErr).toBeInstanceOf(PactwrightError);
    expect(budgetErr.code).toBe("BUDGET_DENIED");
    expect(budgetErr.retryable).toBe(false);

    expect(schemaErr).toBeInstanceOf(PactwrightSchemaError);
    expect(schemaErr.code).toBe("SCHEMA_INVALID");
    expect(schemaErr.retryable).toBe(false);

    expect(cryptoErr).toBeInstanceOf(PactwrightCryptoError);
    expect(cryptoErr.code).toBe("CRYPTO_MISMATCH");
    expect(cryptoErr.retryable).toBe(false);

    expect(receiptErr.code).toBe("RECEIPT_INVALID");
    expect(receiptErr.retryable).toBe(false);

    expect(isPactwrightError(new Error("plain"))).toBe(false);
    expect(isPactwrightError(null)).toBe(false);
  });

  it("strips secret and authorization metadata keys in toJSON()", () => {
    const err = new PactwrightError("Request failed", {
      code: "FACILITATOR_ERROR",
      details: {
        status: 401,
        secret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        authorization: "Bearer super-secret-token",
        headers: {
          Authorization: "Bearer nested-token",
          "X-Api-Key": "sk_live_123",
          accept: "application/json",
        },
        items: [{ password: "pw", publicId: "ok-1" }],
      },
    });

    // Simulate accidentally attached properties directly on the Error object
    const mutable = err as unknown as Record<string, unknown>;
    mutable.secret = "top-level-secret";
    mutable.authorization = "Bearer top-level-auth";

    const json = err.toJSON();
    expect(json).toEqual({
      name: "PactwrightError",
      code: "FACILITATOR_ERROR",
      message: "Request failed",
      retryable: true,
      details: {
        status: 401,
        headers: { accept: "application/json" },
        items: [{ publicId: "ok-1" }],
      },
    });

    const serialized = JSON.stringify(err);
    expect(serialized).not.toContain("super-secret-token");
    expect(serialized).not.toContain("nested-token");
    expect(serialized).not.toContain("sk_live_123");
    expect(serialized).not.toContain("top-level-secret");
    expect(serialized).not.toContain("top-level-auth");
    expect(serialized).not.toContain("SAAAAA");
  });

  it("omits details in toJSON() when all metadata keys were sensitive", () => {
    const err = new PactwrightError("Auth failure", {
      code: "CONFIG_INVALID",
      details: { secret: "hidden", authorization: "Bearer x", apiKey: "k" },
    });
    expect(err.toJSON()).toEqual({
      name: "PactwrightError",
      code: "CONFIG_INVALID",
      message: "Auth failure",
      retryable: false,
    });
  });

  it("serializes nested PactwrightError, Error, primitive, object, and circular metadata safely", () => {
    const inner = new PactwrightSchemaError("Bad field", {
      details: { field: "cap", secret: "nope" },
    });
    const outer = new PactwrightError("Validation failed", {
      code: "VALIDATION_ERROR",
      cause: inner,
    });
    expect(outer.toJSON().cause).toEqual({
      name: "PactwrightSchemaError",
      code: "SCHEMA_INVALID",
      message: "Bad field",
      retryable: false,
      details: { field: "cap" },
    });

    const withStdCause = new PactwrightError("Wrapped", {
      code: "INTERNAL_ERROR",
      cause: new RangeError("out of bounds"),
    });
    expect(withStdCause.toJSON().cause).toEqual({
      name: "RangeError",
      message: "out of bounds",
    });

    const withPrimitiveCause = new PactwrightError("Primitive cause", {
      code: "INTERNAL_ERROR",
      cause: "upstream_reset",
    });
    expect(withPrimitiveCause.toJSON().cause).toBe("upstream_reset");

    const withOpaqueObjectCause = new PactwrightError("Opaque cause", {
      code: "INTERNAL_ERROR",
      cause: { secret: "must-not-leak" },
    });
    expect(withOpaqueObjectCause.toJSON().cause).toBeUndefined();

    const circular: Record<string, unknown> = { label: "loop" };
    circular.self = circular;
    const withCircular = new PactwrightError("Circular details", {
      code: "INTERNAL_ERROR",
      details: circular,
    });
    expect(withCircular.toJSON().details).toEqual({
      label: "loop",
      self: "[Circular]",
    });
  });

  it("validates error codes with isPactwrightErrorCode", () => {
    for (const code of PACTWRIGHT_ERROR_CODES) {
      expect(isPactwrightErrorCode(code)).toBe(true);
    }
    expect(isPactwrightErrorCode("UNKNOWN_CODE")).toBe(false);
    expect(isPactwrightErrorCode(42)).toBe(false);
    expect(isPactwrightErrorCode(null)).toBe(false);
  });

  it("fails closed on invalid constructor inputs", () => {
    expect(() => new PactwrightError("", { code: "INTERNAL_ERROR" })).toThrow(TypeError);
    expect(() => new PactwrightError("   ", { code: "INTERNAL_ERROR" })).toThrow(TypeError);
    expect(() => new PactwrightError("bad code", { code: "NOT_A_CODE" as never })).toThrow(
      TypeError,
    );
    expect(() => new PactwrightError("missing options", null as never)).toThrow(TypeError);
    expect(
      () =>
        new PactwrightError("bad retryable", {
          code: "INTERNAL_ERROR",
          retryable: "yes" as never,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new PactwrightError("bad details array", {
          code: "INTERNAL_ERROR",
          details: [] as never,
        }),
    ).toThrow(TypeError);
    expect(
      () =>
        new PactwrightError("bad details null", {
          code: "INTERNAL_ERROR",
          details: null as never,
        }),
    ).toThrow(TypeError);
  });
});
