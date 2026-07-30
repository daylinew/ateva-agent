import type { ReviewFinalReport, ReviewReportLanguage, ReviewSeverity } from "./types.js";

export interface RenderReviewHtmlOptions {
  readonly language?: ReviewReportLanguage;
  readonly noFindingsText?: string;
}

const SEVERITIES: readonly ReviewSeverity[] = ["critical", "high", "medium", "low", "info"];

export function renderReviewHtml(
  report: ReviewFinalReport,
  options: RenderReviewHtmlOptions = {},
): string {
  const language = options.language ?? "en-US";
  const zh = language === "zh-CN";
  const gate = report.gate.verdict === "block" ? (zh ? "阻断" : "BLOCK") : (zh ? "通过" : "PASS");
  const coverage = report.coverage.status === "complete" ? (zh ? "完整" : "COMPLETE") : (zh ? "不完整" : "INCOMPLETE");
  const findings = report.result.findings.length > 0
    ? report.result.findings.map((finding) => {
        const location = `${finding.path}:${finding.line}${finding.endLine ? `-${finding.endLine}` : ""}`;
        return `<article class="finding ${finding.severity}">
<div class="finding-title"><span>${escapeHtml(finding.severity.toUpperCase())}</span><h3>${escapeHtml(finding.title)}</h3></div>
<div class="meta"><code>${escapeHtml(location)}</code>${finding.side === "base" ? ` · ${zh ? "基线版本" : "base revision"}` : ""} · ${escapeHtml(finding.category)} · ${zh ? "置信度" : "Confidence"} ${finding.confidence.toFixed(2)}</div>
${detail(zh ? "证据" : "Evidence", finding.evidence)}
${detail(zh ? "影响" : "Impact", finding.impact)}
${detail(zh ? "修复建议" : "Recommendation", finding.recommendation)}
</article>`;
      }).join("\n")
    : `<div class="empty">${escapeHtml(options.noFindingsText ?? (zh ? "未发现有明确证据的问题。" : "No actionable findings."))}</div>`;
  const rows = report.coverage.files.map((file) => `<tr>
<td><code>${escapeHtml(file.path)}</code></td>
<td><span class="status ${file.status}">${escapeHtml(statusLabel(file.status, zh))}</span></td>
<td>${file.unitIds.length}</td>
</tr>`).join("\n");
  const provider = [report.agent.provider, report.agent.model].filter(Boolean).join(" / ") || "-";

  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(report.review.title)}</title><style>
:root{color-scheme:light;--ink:#172033;--muted:#667085;--line:#e4e7ec;--panel:#fff;--bg:#f4f6f9}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.65 Inter,"Segoe UI","Microsoft YaHei",sans-serif}main{width:min(1120px,calc(100% - 32px));margin:32px auto 64px}header,section{background:var(--panel);border:1px solid var(--line);border-radius:14px;box-shadow:0 5px 18px #1018280a}header{padding:28px 30px;background:linear-gradient(135deg,#172554,#334eac);color:#fff}h1{margin:0 0 8px;font-size:28px;line-height:1.3}h2{margin:0 0 18px;font-size:20px}h3{margin:0;font-size:16px}.subtitle{color:#dbe5ff}.gate{display:inline-flex;margin-top:18px;padding:6px 12px;border-radius:999px;font-weight:800}.gate-pass{background:#d1fadf;color:#05603a}.gate-block{background:#fee4e2;color:#b42318}section{margin-top:18px;padding:24px}.summary{white-space:pre-wrap;font-size:15px}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-top:18px}.metric{padding:14px 16px;border:1px solid var(--line);border-radius:10px;background:#fafbfc}.metric strong{display:block;font-size:24px;line-height:1.2}.metric small,.meta{color:var(--muted)}.finding{border:1px solid var(--line);border-left:5px solid #98a2b3;border-radius:10px;padding:18px;margin-top:14px}.finding-title{display:flex;align-items:center;gap:10px}.finding-title span{min-width:72px;text-align:center;border-radius:6px;padding:3px 7px;font-size:12px;font-weight:800;color:#fff;background:#667085}.finding.critical{border-left-color:#7a271a}.finding.critical .finding-title span{background:#7a271a}.finding.high{border-left-color:#d92d20}.finding.high .finding-title span{background:#d92d20}.finding.medium{border-left-color:#dc6803}.finding.medium .finding-title span{background:#dc6803}.finding.low{border-left-color:#1570ef}.finding.low .finding-title span{background:#1570ef}.meta{margin:10px 0 14px}.detail{display:grid;grid-template-columns:88px 1fr;gap:12px;margin-top:10px}.detail div{white-space:pre-wrap}code{padding:2px 5px;border-radius:5px;background:#f2f4f7;color:#344054;font-family:"Cascadia Code",Consolas,monospace;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse}th,td{padding:10px 12px;text-align:left;border-bottom:1px solid var(--line)}th{color:#475467;background:#f9fafb}.table-wrap{overflow:auto}.status{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700}.status.reviewed{background:#d1fadf;color:#05603a}.status.failed{background:#fee4e2;color:#b42318}.status.deferred{background:#fef0c7;color:#93370d}.columns{display:grid;grid-template-columns:1fr 1fr;gap:18px}ul{margin:0;padding-left:20px}.empty{padding:22px;border:1px dashed #cfd4dc;border-radius:10px;color:var(--muted);text-align:center}.trace{display:grid;grid-template-columns:150px 1fr;gap:8px 16px}.trace dt{color:var(--muted)}.trace dd{margin:0;overflow-wrap:anywhere}footer{margin-top:18px;color:var(--muted);text-align:center;font-size:12px}@media(max-width:720px){main{width:calc(100% - 20px);margin-top:10px}header,section{padding:18px;border-radius:10px}.columns{grid-template-columns:1fr}.detail,.trace{grid-template-columns:1fr;gap:3px}}@media print{body{background:#fff}main{width:100%;margin:0}header,section{box-shadow:none;break-inside:avoid}}
</style></head><body><main>
<header><h1>${escapeHtml(report.review.title)}</h1><div class="subtitle">${zh ? "ATEVA Agent 代码评审报告" : "ATEVA Agent Code Review Report"}</div><span class="gate gate-${report.gate.verdict}">${zh ? "评审结论" : "Gate"} · ${escapeHtml(gate)}</span></header>
<section><h2>${zh ? "执行摘要" : "Executive summary"}</h2><div class="summary">${escapeHtml(report.result.summary)}</div><div class="metrics">
${metric(zh ? "覆盖状态" : "Coverage", coverage)}${metric(zh ? "变更文件" : "Changed files", report.coverage.changedFiles)}${metric(zh ? "已评审" : "Reviewed", report.coverage.reviewedFiles)}${SEVERITIES.map((severity) => metric(severity.toUpperCase(), report.gate.counts[severity])).join("")}
</div></section>
<section><h2>${zh ? "问题清单" : "Findings"} · ${report.result.findings.length}</h2>${findings}</section>
<section><h2>${zh ? "覆盖情况" : "Coverage"}</h2><div class="table-wrap"><table><thead><tr><th>${zh ? "文件" : "File"}</th><th>${zh ? "状态" : "Status"}</th><th>${zh ? "评审单元" : "Units"}</th></tr></thead><tbody>${rows}</tbody></table></div></section>
<div class="columns"><section><h2>${zh ? "已检查区域" : "Checked areas"}</h2>${list(report.result.checkedAreas, zh ? "未报告" : "Not reported")}</section><section><h2>${zh ? "局限与未覆盖内容" : "Limitations"}</h2>${list(report.result.limitations, zh ? "无" : "None")}</section></div>
<section><h2>${zh ? "独立验证" : "Verification"}</h2><div class="metrics">${metric(zh ? "候选问题" : "Candidates", report.verification.candidates)}${metric(zh ? "已确认" : "Confirmed", report.verification.confirmed)}${metric(zh ? "已驳回" : "Rejected", report.verification.rejected)}${metric(zh ? "验证失败" : "Failed", report.verification.failed)}</div></section>
<section><h2>${zh ? "来源与追溯" : "Provenance"}</h2><dl class="trace">
<dt>${zh ? "仓库" : "Repository"}</dt><dd><code>${escapeHtml(report.source.repository)}</code></dd><dt>${zh ? "基线" : "Base"}</dt><dd><code>${escapeHtml(report.source.base)}</code></dd><dt>${zh ? "目标版本" : "Head"}</dt><dd><code>${escapeHtml(report.source.head)}</code></dd><dt>Agent</dt><dd><code>${escapeHtml(report.agent.profile)}</code></dd><dt>${zh ? "模型" : "Model"}</dt><dd>${escapeHtml(provider)}</dd><dt>${zh ? "开始时间" : "Started"}</dt><dd>${escapeHtml(report.review.startedAt)}</dd><dt>${zh ? "完成时间" : "Finished"}</dt><dd>${escapeHtml(report.review.finishedAt)}</dd><dt>ReviewSpec SHA-256</dt><dd><code>${escapeHtml(report.review.specDigest)}</code></dd>
</dl></section><footer>${zh ? "由 ATEVA Agent 生成" : "Generated by ATEVA Agent"}</footer>
</main></body></html>\n`;
}

function metric(label: string, value: string | number): string {
  return `<div class="metric"><strong>${escapeHtml(String(value))}</strong><small>${escapeHtml(label)}</small></div>`;
}
function detail(label: string, value: string): string {
  return `<div class="detail"><b>${escapeHtml(label)}</b><div>${escapeHtml(value)}</div></div>`;
}
function list(items: readonly string[], empty: string): string {
  return items.length ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : `<div class="empty">${escapeHtml(empty)}</div>`;
}
function statusLabel(status: "reviewed" | "failed" | "deferred", zh: boolean): string {
  if (!zh) return status.toUpperCase();
  return status === "reviewed" ? "已评审" : status === "failed" ? "失败" : "延后";
}
function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
