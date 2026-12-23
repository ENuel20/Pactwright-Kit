import { describe, it, expect, vi } from "vitest";
import { toStroops } from "@pactwright-kit/core";
import {
  checkVaultFloat,
  createVaultMonitor,
  VaultMonitorError,
  type LowFloatAlert,
  type VaultMonitorOptions,
} from "../src/hooks/vault-monitor.ts";

const VALID_VAULT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

describe("RefundVault low-float monitor (#245)", () => {
  it("treats balance exactly equal to minFloatUsdc as healthy and does not alert", async () => {
    const onLowFloat = vi.fn();
    const minFloatStroops = toStroops("50.00");

    const result = await checkVaultFloat({
      vaultId: VALID_VAULT_ID,
      minFloatUsdc: "50.00",
      readBalance: async () => minFloatStroops,
      onLowFloat,
      now: () => 1_700_000_000_000,
    });

    expect(result.healthy).toBe(true);
    expect(result.lowFloat).toBe(false);
    expect(result.balanceStroops).toBe(500_000_000n);
    expect(result.balanceUsdc).toBe("50");
    expect(result.minFloatUsdc).toBe("50");
    expect(result.deficitStroops).toBe(0n);
    expect(result.deficitUsdc).toBe("0");
    expect(onLowFloat).not.toHaveBeenCalled();
  });

  it("triggers alert when balance is exactly 1 stroop below minFloatUsdc", async () => {
    const alerts: LowFloatAlert[] = [];
    const minFloatStroops = toStroops("50.00");

    const result = await checkVaultFloat({
      vaultId: VALID_VAULT_ID,
      minFloatUsdc: "50.00",
      readBalance: async () => minFloatStroops - 1n,
      onLowFloat: (alert) => {
        alerts.push(alert);
      },
      now: () => 1_700_000_000_123,
    });

    expect(result.healthy).toBe(false);
    expect(result.lowFloat).toBe(true);
    expect(result.balanceStroops).toBe(499_999_999n);
    expect(result.balanceUsdc).toBe("49.9999999");
    expect(result.deficitStroops).toBe(1n);
    expect(result.deficitUsdc).toBe("0.0000001");

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toEqual({
      vaultId: VALID_VAULT_ID,
      balanceStroops: 499_999_999n,
      balanceUsdc: "49.9999999",
      minFloatStroops: 500_000_000n,
      minFloatUsdc: "50",
      deficitStroops: 1n,
      deficitUsdc: "0.0000001",
      checkedAt: 1_700_000_000_123,
    });
  });

  it("fails closed when the injected RPC balance reader throws", async () => {
    const onLowFloat = vi.fn();
    const onError = vi.fn();

    const monitor = createVaultMonitor({
      vaultId: VALID_VAULT_ID,
      minFloatUsdc: "10",
      readBalance: async () => {
        throw new Error("RPC connection refused");
      },
      onLowFloat,
      onError,
    });

    await expect(monitor.check()).rejects.toThrow(VaultMonitorError);
    expect(onLowFloat).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(VaultMonitorError);
  });

  it("fails closed when readBalance returns negative or non-bigint values", async () => {
    const onLowFloat = vi.fn();

    await expect(
      checkVaultFloat({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "10",
        readBalance: async () => -1n,
        onLowFloat,
      }),
    ).rejects.toThrow(VaultMonitorError);

    await expect(
      checkVaultFloat({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "10",
        readBalance: async () => 100 as unknown as bigint,
        onLowFloat,
      }),
    ).rejects.toThrow(VaultMonitorError);

    expect(onLowFloat).not.toHaveBeenCalled();
  });

  it("supports createVaultMonitor lifecycle (check, start, stop)", async () => {
    let balance = toStroops("20");
    const onLowFloat = vi.fn();

    const monitor = createVaultMonitor({
      vaultId: VALID_VAULT_ID,
      minFloatUsdc: "15.5",
      readBalance: async () => balance,
      onLowFloat,
      pollIntervalMs: 60_000,
    });

    const ok = await monitor.check();
    expect(ok.healthy).toBe(true);
    expect(onLowFloat).not.toHaveBeenCalled();

    balance = toStroops("10");
    const low = await monitor.check();
    expect(low.healthy).toBe(false);
    expect(low.deficitUsdc).toBe("5.5");
    expect(onLowFloat).toHaveBeenCalledTimes(1);

    expect(monitor.isRunning()).toBe(false);
    monitor.start();
    expect(monitor.isRunning()).toBe(true);
    monitor.stop();
    expect(monitor.isRunning()).toBe(false);
  });

  it("fails closed on invalid configuration inputs", () => {
    const noopRead = async () => 100n;
    const noopAlert = () => {};

    expect(() =>
      createVaultMonitor({
        vaultId: "invalid-address",
        minFloatUsdc: "10",
        readBalance: noopRead,
        onLowFloat: noopAlert,
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "0",
        readBalance: noopRead,
        onLowFloat: noopAlert,
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "-5",
        readBalance: noopRead,
        onLowFloat: noopAlert,
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "1.12345678",
        readBalance: noopRead,
        onLowFloat: noopAlert,
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "10",
        readBalance: null as unknown as VaultMonitorOptions["readBalance"],
        onLowFloat: noopAlert,
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "10",
        readBalance: noopRead,
        onLowFloat: null as unknown as VaultMonitorOptions["onLowFloat"],
      }),
    ).toThrow(VaultMonitorError);

    expect(() =>
      createVaultMonitor({
        vaultId: VALID_VAULT_ID,
        minFloatUsdc: "10",
        readBalance: noopRead,
        onLowFloat: noopAlert,
        pollIntervalMs: 0,
      }),
    ).toThrow(VaultMonitorError);
  });
});
