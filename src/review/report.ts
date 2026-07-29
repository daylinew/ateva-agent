import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { ZodError } from "zod";

import { parseSingleJsonObject } from "./json-output.js";

import {
  reviewCandidateSchema,
  type GitReviewSource,
  type ReviewCandidate,
  type ReviewFinalReport,
  type ReviewMarkdownSection,
  type ReviewReportLanguage,
  type ReviewGateResult,
  type ReviewSeverity,
} from "./types.js";

const execFileAsync = promisify(execFile);

const SEVERITIES: readonly ReviewSeverity[] = ["critical", "high", "medium", "low", "info"];

export function parseReviewCandidate(output: string): ReviewCandidate {
  let parsed: unknown;
  try {
    parsed = parseSingleJsonObject(output);
  } catch {
    throw new Error("Reviewer returned invalid JSON. The review report was not trusted.");
  }
  try {
    return reviewCandidateSchema.parse(parsed);
  } catch (error) {
    if (error instanceof ZodError) {
      const issues = error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Reviewer returned a report that violates the contract: ${issues}`);
    }
    throw error;
  }
}

export async function validateReviewCandidate(
  candidate: ReviewCandidate,
  source: GitReviewSource,
  cwd: string,
): Promise<ReviewCandidate> {
  const root = await realpath(cwd);
  const changed = new Set(source.changedFiles.map(normalizePath));
  const deleted = new Set(source.deletedFiles.map(normalizePath));
  const ids = new Set<string>();

  for (const finding of candidate.findings) {
    if (ids.has(finding.id)) throw new Error(`Reviewer returned duplicate finding id: ${finding.id}`);
    ids.add(finding.id);

    const normalized = normalizePath(finding.path);
    if (isAbsolute(finding.path) || normalized.startsWith("../") || normalized === "..") {
      throw new Error(`Reviewer returned an unsafe finding path: ${finding.path}`);
    }
    if (!changed.has(normalized)) {
      throw new Error(`Reviewer finding ${finding.id} points outside the reviewed diff: ${finding.path}`);
    }
    const absolute = resolve(root, normalized);
    const fromRoot = relative(root, absolute);
    if (fromRoot.startsWith(`..${sep}`) || fromRoot === ".." || isAbsolute(fromRoot)) {
      throw new Error(`Reviewer returned an unsafe finding path: ${finding.path}`);
    }
    const expectedSide = deleted.has(normalized) ? "base" : "head";
    const actualSide = finding.side ?? "head";
    if (actualSide !== expectedSide) {
      throw new Error(
        `Reviewer finding ${finding.id} must use side '${expectedSide}' for ${finding.path}.`,
      );
    }
    let content: string;
    try {
      content = actualSide === "base"
        ? await readGitFile(root, source.base, normalized)
        : await readFile(absolute, "utf8");
    } catch {
      throw new Error(`Reviewer finding ${finding.id} points to a missing or non-text file: ${finding.path}`);
    }
    const lineCount = content.split(/\r?\n/u).length;
    if (finding.line > lineCount || (finding.endLine ?? finding.line) > lineCount) {
      throw new Error(
        `Reviewer finding ${finding.id} points beyond ${finding.path} (${lineCount} lines).`,
      );
    }
  }

  return reviewCandidateSchema.parse({
    ...candidate,
    findings: [...candidate.findings].sort(compareFindings),
  });
}

export function evaluateReviewGate(
  candidate: ReviewCandidate,
  failOn: readonly ReviewSeverity[],
  options: {
    readonly coverageComplete?: boolean;
    readonly failOnIncomplete?: boolean;
  } = {},
): ReviewGateResult {
  const failSet = new Set(failOn);
  const counts = Object.fromEntries(SEVERITIES.map((severity) => [severity, 0])) as Record<
    ReviewSeverity,
    number
  >;
  const blockingFindingIds: string[] = [];
  const blockingReasons: string[] = [];
  for (const finding of candidate.findings) {
    counts[finding.severity] += 1;
    if (failSet.has(finding.severity)) {
      blockingFindingIds.push(finding.id);
      blockingReasons.push(`finding:${finding.id}`);
    }
  }
  if (options.failOnIncomplete && options.coverageComplete === false) {
    blockingReasons.push("incomplete-coverage");
  }
  return {
    verdict: blockingReasons.length > 0 ? "block" : "pass",
    failOn: Object.freeze([...failOn]),
    blockingFindingIds: Object.freeze(blockingFindingIds),
    blockingReasons: Object.freeze(blockingReasons),
    counts: Object.freeze(counts),
  };
}

const DEFAULT_MARKDOWN_SECTIONS: readonly ReviewMarkdownSection[] = [
  "summary",
  "findings",
  "coverage",
  "checked-areas",
  "verification",
  "limitations",
  "provenance",
];

export interface RenderReviewMarkdownOptions {
  readonly language?: ReviewReportLanguage;
  readonly sections?: readonly ReviewMarkdownSection[];
  readonly markdownTemplate?: string;
  readonly findingTemplate?: string;
  readonly noFindingsText?: string;
}

export function renderReviewMarkdown(
  report: ReviewFinalReport,
  options: RenderReviewMarkdownOptions | readonly ReviewMarkdownSection[] = {},
): string {
  const normalized: RenderReviewMarkdownOptions = Array.isArray(options)
    ? { sections: options }
    : options as RenderReviewMarkdownOptions;
  const language = normalized.language ?? "en-US";
  const sections = normalized.sections ?? DEFAULT_MARKDOWN_SECTIONS;
  const findings = renderFindings(
    report,
    language,
    normalized.findingTemplate,
    normalized.noFindingsText,
  );
  const values = renderValues(report, language, findings);
  const template = normalized.markdownTemplate ?? defaultMarkdownTemplate(sections, language);
  return `${renderTemplate(template, values).trimEnd()}\n`;
}

function renderValues(
  report: ReviewFinalReport,
  language: ReviewReportLanguage,
  findings: string,
): Readonly<Record<string, string>> {
  const chinese = language === "zh-CN";
  const gate = report.gate.verdict === "block"
    ? chinese ? "阻断（BLOCK）" : "BLOCK"
    : chinese ? "通过（PASS）" : "PASS";
  const coverageStatus = report.coverage.status === "complete"
    ? chinese ? "完整（COMPLETE）" : "COMPLETE"
    : chinese ? "不完整（INCOMPLETE）" : "INCOMPLETE";
  const coverage = chinese
    ? [
        `- 状态：**${coverageStatus}**`,
        `- 变更文件：${report.coverage.changedFiles}`,
        `- 已评审文件：${report.coverage.reviewedFiles}`,
        `- 失败文件：${report.coverage.failedFiles}`,
        `- 延后文件：${report.coverage.deferredFiles}`,
        `- 语义评审单元：${report.coverage.units.length}`,
      ].join("\n")
    : [
        `- Status: **${coverageStatus}**`,
        `- Changed files: ${report.coverage.changedFiles}`,
        `- Reviewed files: ${report.coverage.reviewedFiles}`,
        `- Failed files: ${report.coverage.failedFiles}`,
        `- Deferred files: ${report.coverage.deferredFiles}`,
        `- Semantic units: ${report.coverage.units.length}`,
      ].join("\n");
  const checkedAreas = report.result.checkedAreas.length > 0
    ? report.result.checkedAreas.map((area) => `- ${area}`).join("\n")
    : chinese ? "- 未报告" : "- Not reported";
  const verification = chinese
    ? [
        `- 已启用：${report.verification.enabled ? "是" : "否"}`,
        `- 候选问题：${report.verification.candidates}`,
        `- 已确认：${report.verification.confirmed}`,
        `- 已驳回：${report.verification.rejected}`,
        `- 验证失败单元：${report.verification.failed}`,
      ].join("\n")
    : [
        `- Enabled: ${report.verification.enabled ? "yes" : "no"}`,
        `- Candidates: ${report.verification.candidates}`,
        `- Confirmed: ${report.verification.confirmed}`,
        `- Rejected: ${report.verification.rejected}`,
        `- Failed units: ${report.verification.failed}`,
      ].join("\n");
  const limitations = report.result.limitations.length > 0
    ? report.result.limitations.map((limitation) => `- ${limitation}`).join("\n")
    : chinese ? "- 未报告" : "- None reported";
  const provenance = chinese
    ? [
        `- 基线：\`${report.source.base}\``,
        `- 目标版本：\`${report.source.head}\``,
        `- ReviewSpec SHA-256：\`${report.review.specDigest}\``,
        `- Agent：\`${report.agent.profile}\``,
        `- Agent 会话数：${report.agent.sessionIds.length}`,
      ].join("\n")
    : [
        `- Base: \`${report.source.base}\``,
        `- Head: \`${report.source.head}\``,
        `- ReviewSpec SHA-256: \`${report.review.specDigest}\``,
        `- Agent: \`${report.agent.profile}\``,
        `- Agent sessions: ${report.agent.sessionIds.length}`,
      ].join("\n");
  return {
    title: report.review.title,
    gate,
    gateVerdict: report.gate.verdict,
    summary: report.result.summary,
    findings,
    findingsCount: String(report.result.findings.length),
    coverage,
    coverageStatus: report.coverage.status,
    changedFiles: String(report.coverage.changedFiles),
    reviewedFiles: String(report.coverage.reviewedFiles),
    failedFiles: String(report.coverage.failedFiles),
    deferredFiles: String(report.coverage.deferredFiles),
    semanticUnits: String(report.coverage.units.length),
    checkedAreas,
    verification,
    limitations,
    provenance,
    base: report.source.base,
    head: report.source.head,
    specDigest: report.review.specDigest,
    agentProfile: report.agent.profile,
    agentSessions: String(report.agent.sessionIds.length),
    provider: report.agent.provider ?? "",
    model: report.agent.model ?? "",
    startedAt: report.review.startedAt,
    finishedAt: report.review.finishedAt,
  };
}

function renderFindings(
  report: ReviewFinalReport,
  language: ReviewReportLanguage,
  template?: string,
  noFindingsText?: string,
): string {
  if (report.result.findings.length === 0) {
    return noFindingsText ?? (language === "zh-CN" ? "没有可执行的问题。" : "No actionable findings.");
  }
  const findingTemplate = template ?? defaultFindingTemplate(language);
  return report.result.findings.map((finding) => renderTemplate(findingTemplate, {
    id: finding.id,
    severity: finding.severity.toUpperCase(),
    title: finding.title,
    category: finding.category,
    path: finding.path,
    side: finding.side ?? "head",
    line: String(finding.line),
    endLine: finding.endLine === undefined ? "" : String(finding.endLine),
    location: `${finding.path}:${finding.line}${finding.endLine ? `-${finding.endLine}` : ""}` +
      (finding.side === "base"
        ? language === "zh-CN" ? "（基线版本）" : " (base revision)"
        : ""),
    confidence: finding.confidence.toFixed(2),
    evidence: finding.evidence,
    impact: finding.impact,
    recommendation: finding.recommendation,
  }).trim()).join("\n\n");
}

function defaultMarkdownTemplate(
  sections: readonly ReviewMarkdownSection[],
  language: ReviewReportLanguage,
): string {
  const chinese = language === "zh-CN";
  const labels: Record<ReviewMarkdownSection, string> = chinese
    ? {
        summary: "执行摘要",
        findings: "问题清单",
        coverage: "覆盖情况",
        "checked-areas": "已检查区域",
        verification: "独立验证",
        limitations: "局限与未覆盖内容",
        provenance: "来源与追溯",
      }
    : {
        summary: "Summary",
        findings: "Findings",
        coverage: "Coverage",
        "checked-areas": "Checked areas",
        verification: "Verification",
        limitations: "Limitations",
        provenance: "Provenance",
      };
  const placeholders: Record<ReviewMarkdownSection, string> = {
    summary: "summary",
    findings: "findings",
    coverage: "coverage",
    "checked-areas": "checkedAreas",
    verification: "verification",
    limitations: "limitations",
    provenance: "provenance",
  };
  const lines = [
    "# {{title}}",
    "",
    chinese ? "**评审门禁：** {{gate}}" : "**Gate:** {{gate}}",
    "",
  ];
  for (const section of sections) {
    lines.push(`## ${labels[section]}`, "", `{{${placeholders[section]}}}`, "");
  }
  return lines.join("\n");
}

function defaultFindingTemplate(language: ReviewReportLanguage): string {
  return language === "zh-CN"
    ? [
        "### [{{severity}}] {{title}}",
        "",
        "- 编号：`{{id}}`",
        "- 位置：`{{location}}`",
        "- 类别：{{category}}",
        "- 置信度：{{confidence}}",
        "",
        "**证据：** {{evidence}}",
        "",
        "**影响：** {{impact}}",
        "",
        "**修复建议：** {{recommendation}}",
      ].join("\n")
    : [
        "### [{{severity}}] {{title}}",
        "",
        "- ID: `{{id}}`",
        "- Location: `{{location}}`",
        "- Category: {{category}}",
        "- Confidence: {{confidence}}",
        "",
        "**Evidence:** {{evidence}}",
        "",
        "**Impact:** {{impact}}",
        "",
        "**Recommendation:** {{recommendation}}",
      ].join("\n");
}

function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/gu, (_placeholder, field: string) => {
    const value = values[field];
    if (value === undefined) throw new Error(`Unknown review report template placeholder: ${field}`);
    return value;
  });
}
export function renderGitLabCodeQuality(report: ReviewFinalReport): unknown[] {
  return report.result.findings.filter((finding) => finding.side !== "base").map((finding) => ({
    description: `${finding.title}: ${finding.impact}`,
    check_name: `ateva/${finding.category}`,
    fingerprint: createHash("sha256")
      .update(
        [
          report.review.specDigest,
          finding.id,
          finding.path,
          String(finding.line),
          finding.title,
        ].join("\0"),
        "utf8",
      )
      .digest("hex"),
    severity: gitLabSeverity(finding.severity),
    location: {
      path: normalizePath(finding.path),
      lines: {
        begin: finding.line,
        end: finding.endLine ?? finding.line,
      },
    },
  }));
}

async function readGitFile(cwd: string, revision: string, path: string): Promise<string> {
  const result = await execFileAsync("git", ["show", `${revision}:${path}`], {
    cwd,
    encoding: "utf8",
    maxBuffer: 5_000_000,
    windowsHide: true,
  });
  return result.stdout;
}

function compareFindings(
  left: ReviewCandidate["findings"][number],
  right: ReviewCandidate["findings"][number],
): number {
  const severity = SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity);
  if (severity !== 0) return severity;
  const path = left.path.localeCompare(right.path);
  return path !== 0 ? path : left.line - right.line;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function gitLabSeverity(severity: ReviewSeverity): "blocker" | "critical" | "major" | "minor" | "info" {
  switch (severity) {
    case "critical":
      return "blocker";
    case "high":
      return "critical";
    case "medium":
      return "major";
    case "low":
      return "minor";
    case "info":
      return "info";
  }
}
