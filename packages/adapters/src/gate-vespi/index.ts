/** Vespi human gate approves the budget (v1). ROADMAP P7-12, FR-A4. */
import type { Gate, BudgetRequest, BudgetResult } from "../types.ts";

export interface GateVespiOptions {
  vespiApiUrl?: string;
  apiKey?: string;
  autoApproveBelow?: string;
  fetchImpl?: typeof fetch;
}

export class GateVespi implements Gate {
  private vespiApiUrl: string;
  private apiKey?: string;
  private autoApproveBelow?: number;
  private fetchImpl: typeof fetch;

  constructor(options?: GateVespiOptions) {
    this.vespiApiUrl = options?.vespiApiUrl ?? process.env.VESPI_API_URL ?? "https://api.vespi.org";
    this.apiKey = options?.apiKey ?? process.env.VESPI_API_KEY;
    this.autoApproveBelow = options?.autoApproveBelow
      ? parseFloat(options.autoApproveBelow)
      : undefined;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  async approveBudget(request: BudgetRequest): Promise<BudgetResult> {
    if (!request.agent || request.agent.trim().length === 0) {
      return { approved: false };
    }

    const amountNum = Number(request.amount);
    if (!request.amount || !Number.isFinite(amountNum) || amountNum <= 0) {
      return { approved: false };
    }

    if (request.expiresAt !== undefined) {
      const reqExp = Date.parse(request.expiresAt);
      if (Number.isNaN(reqExp) || reqExp <= Date.now()) {
        return { approved: false };
      }
    }

    // Auto-approve if amount is below configured threshold
    if (
      this.autoApproveBelow !== undefined &&
      Number.isFinite(this.autoApproveBelow) &&
      amountNum <= this.autoApproveBelow
    ) {
      // Auto-approval moves no money, so there is no funding transaction.
      return { approved: true };
    }

    // Call Vespi kernel API
    const url = `${this.vespiApiUrl.replace(/\/$/, "")}/v1/budget-approvals`;
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          agent: request.agent,
          amount: request.amount,
          asset: request.asset,
          expires_at: request.expiresAt,
        }),
      });

      if (!res.ok) {
        return { approved: false };
      }

      const raw: unknown = await res.json();
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { approved: false };
      }

      const data = raw as {
        approved?: boolean;
        funding_tx?: string;
        status?: string;
        amount?: string;
        approved_amount?: string;
        expires_at?: string;
      };
      const isApproved = data.approved === true || data.status === "approved";
      if (!isApproved) {
        return { approved: false };
      }

      // Fail closed if Vespi approved a lower or invalid amount than requested.
      const grantedRaw = data.approved_amount ?? data.amount;
      if (grantedRaw !== undefined) {
        const grantedNum = Number(grantedRaw);
        if (!Number.isFinite(grantedNum) || grantedNum < amountNum) {
          return { approved: false };
        }
      }

      // Fail closed if the returned grant is already expired or has an invalid timestamp.
      if (data.expires_at !== undefined) {
        const grantExp = Date.parse(data.expires_at);
        if (Number.isNaN(grantExp) || grantExp <= Date.now()) {
          return { approved: false };
        }
      }

      return {
        approved: true,
        ...(typeof data.funding_tx === "string" && data.funding_tx.length > 0
          ? { fundingTx: data.funding_tx }
          : {}),
      };
    } catch {
      // Fail closed: if Vespi can't be reached, the budget is not approved.
      return { approved: false };
    }
  }
}
