import { homedir } from "node:os";

import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type {
  ExtensionContext,
  ReadonlyFooterDataProvider,
  Theme,
} from "@earendil-works/pi-coding-agent";

import { footerTipFor, type AtevaUiState } from "./state.js";

/** Extension status keys rendered elsewhere in the ATEVA chrome. */
const HIDDEN_STATUS_KEYS = new Set(["ateva-agent"]);

interface AssistantUsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { total: number };
}

function assistantUsageOf(entry: unknown): AssistantUsageLike | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || typeof record.message !== "object" || record.message === null) {
    return undefined;
  }
  const message = record.message as { role?: unknown; usage?: unknown };
  if (message.role !== "assistant" || typeof message.usage !== "object" || message.usage === null) {
    return undefined;
  }
  const usage = message.usage as Partial<AssistantUsageLike> & { cost?: { total?: unknown } };
  if (
    typeof usage.input !== "number" ||
    typeof usage.output !== "number" ||
    typeof usage.cacheRead !== "number" ||
    typeof usage.cacheWrite !== "number" ||
    typeof usage.cost?.total !== "number"
  ) {
    return undefined;
  }
  return usage as AssistantUsageLike;
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

function formatCwd(cwd: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  if (home && (cwd === home || cwd.startsWith(`${home}/`) || cwd.startsWith(`${home}\\`))) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

/**
 * ATEVA two-line footer.
 *
 * Line 1: brand badge, active agent, model (+ thinking), workspace with
 *         git branch and session name; rotating tips on the right.
 * Line 2: cumulative token/cost stats; right-aligned context usage.
 * Line 3: extension statuses (workflow progress etc.), only when present.
 */
export class AtevaFooterComponent implements Component {
  private readonly context: ExtensionContext;
  private readonly theme: Theme;
  private readonly footerData: ReadonlyFooterDataProvider;
  private readonly state: AtevaUiState;

  constructor(
    context: ExtensionContext,
    theme: Theme,
    footerData: ReadonlyFooterDataProvider,
    state: AtevaUiState,
  ) {
    this.context = context;
    this.theme = theme;
    this.footerData = footerData;
    this.state = state;
  }

  invalidate(): void {
    // Stats are recomputed on every render; nothing to clear.
  }

  render(width: number): string[] {
    const lines = [
      this.renderStatusLine(width),
      this.renderStatsLine(width),
    ];
    const statusLine = this.renderExtensionStatuses(width);
    if (statusLine) lines.push(statusLine);
    return lines;
  }

  private renderStatusLine(width: number): string {
    const theme = this.theme;
    const leftParts: string[] = [];

    leftParts.push(
      `${theme.bold(theme.fg("accent", "ATEVA"))} ${theme.fg("dim", "·")} ${theme.fg("muted", this.state.agentId || "agent")}`,
    );

    const model = this.state.modelReference ?? this.formatContextModel();
    if (model) {
      const thinking = this.state.thinkingLevel;
      const suffix = thinking && thinking !== "off" ? ` · ${thinking}` : "";
      leftParts.push(theme.fg("text", model + suffix));
    }

    let location = formatCwd(this.context.sessionManager.getCwd());
    const branch = this.footerData.getGitBranch();
    if (branch) location += ` ${theme.fg("dim", "(")}${theme.fg("muted", branch)}${theme.fg("dim", ")")}`;
    const sessionName = this.context.sessionManager.getSessionName();
    if (sessionName) location += theme.fg("dim", ` • ${sessionName}`);
    leftParts.push(theme.fg("dim", location));

    const left = leftParts.join(theme.fg("dim", "  "));
    const tip = theme.fg("muted", footerTipFor(Date.now()));
    return this.joinLeftRight(left, tip, width);
  }

  private renderStatsLine(width: number): string {
    const theme = this.theme;
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalCost = 0;

    for (const entry of this.context.sessionManager.getEntries()) {
      const usage = assistantUsageOf(entry);
      if (!usage) continue;
      totalInput += usage.input;
      totalOutput += usage.output;
      totalCacheRead += usage.cacheRead;
      totalCacheWrite += usage.cacheWrite;
      totalCost += usage.cost.total;
    }

    const stats: string[] = [];
    if (totalInput) stats.push(`↑${formatTokens(totalInput)}`);
    if (totalOutput) stats.push(`↓${formatTokens(totalOutput)}`);
    if (totalCacheRead) stats.push(`R${formatTokens(totalCacheRead)}`);
    if (totalCacheWrite) stats.push(`W${formatTokens(totalCacheWrite)}`);
    if (totalCost) stats.push(`$${totalCost.toFixed(3)}`);
    const left = theme.fg("dim", stats.join(" "));

    const contextUsage = this.context.getContextUsage();
    const contextWindow = contextUsage?.contextWindow ?? 0;
    const percent = contextUsage?.percent ?? null;
    let rightText: string;
    if (contextWindow <= 0) {
      rightText = "context --";
    } else if (percent === null) {
      rightText = `context ?/${formatTokens(contextWindow)}`;
    } else {
      rightText = `context ${percent.toFixed(1)}%/${formatTokens(contextWindow)}`;
    }
    let right: string;
    if (percent !== null && percent > 90) {
      right = theme.fg("error", rightText);
    } else if (percent !== null && percent > 70) {
      right = theme.fg("warning", rightText);
    } else {
      right = theme.fg("dim", rightText);
    }

    return this.joinLeftRight(left, right, width);
  }

  private renderExtensionStatuses(width: number): string | undefined {
    const statuses = this.footerData.getExtensionStatuses();
    if (statuses.size === 0) return undefined;
    const parts = Array.from(statuses.entries())
      .filter(([key]) => !HIDDEN_STATUS_KEYS.has(key))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, text]) => text.replace(/[\r\n\t]+/gu, " ").replace(/ {2,}/gu, " ").trim())
      .filter((text) => text.length > 0);
    if (parts.length === 0) return undefined;
    return truncateToWidth(
      this.theme.fg("dim", parts.join(this.theme.fg("dim", "  ·  "))),
      width,
      this.theme.fg("dim", "…"),
    );
  }

  private formatContextModel(): string | undefined {
    const model = this.context.model;
    return model ? `${model.provider}/${model.id}` : undefined;
  }

  private joinLeftRight(left: string, right: string, width: number): string {
    const leftWidth = visibleWidth(left);
    const rightWidth = visibleWidth(right);
    if (leftWidth + 2 + rightWidth <= width) {
      return left + " ".repeat(width - leftWidth - rightWidth) + right;
    }
    const availableLeft = width - rightWidth - 2;
    if (availableLeft > 4) {
      const truncated = truncateToWidth(left, availableLeft, this.theme.fg("dim", "…"));
      const truncatedWidth = visibleWidth(truncated);
      return truncated + " ".repeat(Math.max(1, width - truncatedWidth - rightWidth)) + right;
    }
    return truncateToWidth(left, width, this.theme.fg("dim", "…"));
  }
}
