import { describe, expect, it } from "vitest";

import {
  evaluateReviewGate,
  parseReviewCandidate,
  renderReviewMarkdown,
} from "../../src/review/report.js";
import type { ReviewFinalReport } from "../../src/review/types.js";

describe("review report contract and gate", () => {
  it("accepts a single JSON fence but computes the gate outside the Agent", () => {
    const candidate = parseReviewCandidate(`\`\`\`json
{
  "summary": "One blocking correctness defect.",
  "findings": [{
    "id": "NULL-1",
    "severity": "high",
    "title": "Optional value is dereferenced",
    "category": "correctness",
    "path": "src/app.ts",
    "line": 2,
    "evidence": "The new non-null assertion permits undefined.",
    "impact": "The request can throw at runtime.",
    "recommendation": "Retain the null-safe fallback.",
    "confidence": 0.98
  }],
  "checkedAreas": ["null handling"],
  "limitations": []
}
\`\`\``);
    const gate = evaluateReviewGate(candidate, ["critical", "high"]);

    expect(gate.verdict).toBe("block");
    expect(gate.blockingFindingIds).toEqual(["NULL-1"]);
    expect(gate.counts.high).toBe(1);
  });

  it("accepts one fenced JSON report surrounded by model commentary", () => {
    const candidate = parseReviewCandidate(`Review complete.
\`\`\`json
{
  "summary": "No concrete defect was found.",
  "findings": [],
  "checkedAreas": ["changed behavior"],
  "limitations": []
}
\`\`\`
End of report.`);

    expect(candidate.summary).toBe("No concrete defect was found.");
  });

  it("blocks deterministically when required review coverage is incomplete", () => {
    const candidate = parseReviewCandidate(JSON.stringify({
      summary: "No confirmed findings.",
      findings: [],
      checkedAreas: [],
      limitations: ["One review unit failed."],
    }));

    const gate = evaluateReviewGate(candidate, ["critical", "high"], {
      coverageComplete: false,
      failOnIncomplete: true,
    });

    expect(gate.verdict).toBe("block");
    expect(gate.blockingFindingIds).toEqual([]);
    expect(gate.blockingReasons).toEqual(["incomplete-coverage"]);
  });

  it("rejects unknown fields instead of trusting loosely structured output", () => {
    expect(() =>
      parseReviewCandidate(
        JSON.stringify({
          summary: "Looks fine.",
          findings: [],
          checkedAreas: [],
          limitations: [],
          verdict: "pass",
        }),
      ),
    ).toThrow("violates the contract");
  });

  it("renders a user-defined Chinese report and finding layout", () => {
    const report: ReviewFinalReport = {
      schemaVersion: 2,
      review: {
        name: "custom-review",
        title: "自定义评审报告",
        specPath: "review.md",
        specDigest: "a".repeat(64),
        startedAt: "2026-07-27T00:00:00.000Z",
        finishedAt: "2026-07-27T00:01:00.000Z",
      },
      source: {
        repository: "/repo",
        base: "b".repeat(40),
        head: "c".repeat(40),
        changedFiles: ["src/app.c"],
        deletedFiles: [],
      },
      agent: {
        profile: "automotive-reviewer-reviewer",
        sessionIds: ["review", "verify"],
        provider: "test",
        model: "review-model",
      },
      result: {
        summary: "已确认一个数组越界问题。",
        findings: [{
          id: "BUFFER-1",
          severity: "high",
          title: "数组索引缺少边界检查",
          category: "内存安全",
          path: "src/app.c",
          line: 42,
          evidence: "索引直接来自报文长度字段。",
          impact: "可能越界读取。",
          recommendation: "访问数组前校验索引。",
          confidence: 0.99,
        }],
        checkedAreas: ["数组边界"],
        limitations: [],
      },
      coverage: {
        status: "complete",
        changedFiles: 1,
        reviewedFiles: 1,
        failedFiles: 0,
        deferredFiles: 0,
        files: [],
        units: [],
      },
      verification: {
        enabled: true,
        candidates: 1,
        confirmed: 1,
        rejected: 0,
        failed: 0,
      },
      gate: {
        verdict: "block",
        failOn: ["high"],
        blockingFindingIds: ["BUFFER-1"],
        blockingReasons: ["finding:BUFFER-1"],
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      },
    };

    const markdown = renderReviewMarkdown(report, {
      language: "zh-CN",
      markdownTemplate: "# {{title}}\n\n结论：{{gate}}\n\n共 {{findingsCount}} 项\n\n{{findings}}",
      findingTemplate: "- [{{severity}}] {{title}}（{{location}}）\n  - 证据：{{evidence}}",
    });

    expect(markdown).toContain("结论：阻断（BLOCK）");
    expect(markdown).toContain("共 1 项");
    expect(markdown).toContain("[HIGH] 数组索引缺少边界检查（src/app.c:42）");
    expect(markdown).toContain("证据：索引直接来自报文长度字段。");
    expect(markdown).not.toContain("## Findings");
  });});
