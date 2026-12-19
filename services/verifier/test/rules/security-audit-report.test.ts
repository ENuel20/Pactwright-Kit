import { describe, expect, it } from "vitest";
import { toStroops } from "@pactwright-kit/core";
import { decideSecurityAuditReport } from "../../src/rules/security-audit-report.ts";

const cap = toStroops("1.00");

const condition = {
  kind: "security-audit-report",
  requiredSections: ["scope", "methodology", "findings"],
  minFindings: 0,
  maxCriticalIssues: 0,
  expectedCommit: "abc1234",
  requireVerifiedCommit: true,
};

const reading = {
  sections: ["scope", "methodology", "findings"],
  findingsCount: 0,
  criticalIssues: 0,
  commitHash: "abc1234",
  verifiedCommit: true,
  notes: "clean",
};

describe("security-audit-report", () => {
  it("allows a clean audit with 0 findings when sections, methodology and commit are verified", () => {
    const d = decideSecurityAuditReport(reading, condition, cap);
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
    expect(d.reasons).toEqual(["OK"]);
  });

  it("matches section names and commit hashes case-insensitively", () => {
    const d = decideSecurityAuditReport(
      {
        ...reading,
        sections: ["Scope", " METHODOLOGY ", "Findings"],
        commitHash: "ABC1234",
      },
      condition,
      cap,
    );
    expect(d.verdict).toBe("ALLOW");
    expect(d.amount).toBe(cap);
  });

  it("allows findings above the minimum when no critical issues remain", () => {
    const d = decideSecurityAuditReport(
      { ...reading, findingsCount: 5, criticalIssues: 0 },
      { ...condition, minFindings: 2 },
      cap,
    );
    expect(d.verdict).toBe("ALLOW");
  });

  it("denies a missing required section", () => {
    const d = decideSecurityAuditReport({ ...reading, sections: ["scope", "findings"] }, condition, cap);
    expect(d.verdict).toBe("DENY");
    expect(d.amount).toBe(0n);
    expect(d.reasons).toContain("TASK_NOT_DONE");
    expect(d.criteria.find((c) => c.id === "sections")?.reason).toMatch(/methodology/);
  });

  it("denies when the report targets a different commit", () => {
    const d = decideSecurityAuditReport({ ...reading, commitHash: "def5678" }, condition, cap);
    expect(d.verdict).toBe("DENY");
    expect(d.amount).toBe(0n);
    expect(d.criteria.find((c) => c.id === "commit")?.result).toBe("FAIL");
  });

  it("denies when the commit is not independently verified or the hash is empty", () => {
    expect(decideSecurityAuditReport({ ...reading, verifiedCommit: false }, condition, cap).verdict).toBe("DENY");
    expect(decideSecurityAuditReport({ ...reading, commitHash: "  " }, condition, cap).verdict).toBe("DENY");
  });

  it("denies when a required commit does not need independent verification but still matches", () => {
    const relaxed = { ...condition, requireVerifiedCommit: false };
    expect(decideSecurityAuditReport({ ...reading, verifiedCommit: false }, relaxed, cap).verdict).toBe("ALLOW");
    expect(decideSecurityAuditReport({ ...reading, verifiedCommit: false, commitHash: "def5678" }, relaxed, cap).verdict).toBe("DENY");
  });

  it("denies too few findings or too many critical issues", () => {
    const tooFew = decideSecurityAuditReport({ ...reading, findingsCount: 1 }, { ...condition, minFindings: 2 }, cap);
    expect(tooFew.verdict).toBe("DENY");
    expect(tooFew.amount).toBe(0n);
    const critical = decideSecurityAuditReport({ ...reading, criticalIssues: 1 }, condition, cap);
    expect(critical.verdict).toBe("DENY");
    expect(critical.amount).toBe(0n);
  });

  it("uses default required sections when the condition omits them", () => {
    const d = decideSecurityAuditReport(
      { ...reading, sections: ["scope", "findings", "remediation"] },
      { kind: "security-audit-report", minFindings: 0 },
      cap,
    );
    expect(d.verdict).toBe("ALLOW");
  });

  it("fails closed on invalid readings, conditions and non-positive caps", () => {
    expect(decideSecurityAuditReport({ ...reading, criticalIssues: -1 }, condition, cap).verdict).toBe("DENY");
    expect(decideSecurityAuditReport({ ...reading, findingsCount: 1.5 }, condition, cap).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(reading, { ...condition, requiredSections: [] }, cap).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(reading, { ...condition, expectedCommit: "not-a-sha" }, cap).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(reading, condition, 0n).verdict).toBe("DENY");
    expect(decideSecurityAuditReport(reading, condition, -1n).verdict).toBe("DENY");
  });
});
