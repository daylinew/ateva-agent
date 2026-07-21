import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import type { AtevaUiState } from "./state.js";

const BOX_MIN_WIDTH = 56;

/**
 * ATEVA welcome header: a compact rounded box with the brand wordmark,
 * two-column session facts, and a hint line.
 */
export class AtevaHeaderComponent implements Component {
  private readonly theme: Theme;
  private readonly state: AtevaUiState;
  private cachedWidth = -1;
  private cachedLines: string[] = [];

  constructor(theme: Theme, state: AtevaUiState) {
    this.theme = theme;
    this.state = state;
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedLines = [];
  }

  render(width: number): string[] {
    if (width !== this.cachedWidth) {
      this.cachedLines =
        width >= BOX_MIN_WIDTH ? this.renderBox(width) : this.renderCompact(width);
      this.cachedWidth = width;
    }
    return this.cachedLines;
  }

  private renderBox(width: number): string[] {
    const theme = this.theme;
    const border = (text: string) => theme.fg("border", text);
    const innerWidth = width - 4; // "│ " + content + " │"
    const lines: string[] = [];

    const row = (content: string): string => {
      const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(content)));
      return `${border("│")} ${content}${padding} ${border("│")}`;
    };

    lines.push(border(`╭${"─".repeat(width - 2)}╮`));

    // Brand wordmark: accent diamond + bold product name + dim version.
    const brand =
      theme.fg("accent", "◆") +
      " " +
      theme.bold(theme.fg("text", "ATEVA Agent")) +
      theme.fg("dim", `  v${this.state.version}`);
    lines.push(row(brand));
    lines.push(
      row(
        theme.fg(
          "dim",
          truncateToWidth(
            "Enterprise coding agent for automotive software teams",
            innerWidth,
            "…",
          ),
        ),
      ),
    );
    lines.push(row(""));

    // Two-column facts: Workspace/Agent on the left, Model/Session on the right.
    const labelWidth = 9;
    const split = Math.max(labelWidth + 12, Math.floor(innerWidth * 0.58));
    const factRow = (
      leftLabel: string,
      leftValue: string,
      rightLabel: string,
      rightValue: string,
    ): string => {
      const leftValueWidth = Math.max(8, split - labelWidth - 2);
      const rightValueWidth = Math.max(8, innerWidth - split - 2 - labelWidth - 2);
      const left =
        theme.fg("muted", leftLabel.padEnd(labelWidth)) +
        "  " +
        theme.fg("text", truncateToWidth(leftValue, leftValueWidth, "…"));
      const right =
        theme.fg("muted", rightLabel.padEnd(labelWidth)) +
        "  " +
        theme.fg("text", truncateToWidth(rightValue, rightValueWidth, "…"));
      const gap = " ".repeat(Math.max(2, split - visibleWidth(left)));
      return left + gap + right;
    };

    lines.push(row(factRow("Workspace", this.state.workspace, "Model", this.formatModel())));
    lines.push(row(factRow("Agent", this.formatAgent(), "Session", this.formatSession())));
    lines.push(row(""));

    lines.push(
      row(
        theme.fg(
          "dim",
          truncateToWidth(
            "/help commands · /model models · ! bash · esc interrupt",
            innerWidth,
            "…",
          ),
        ),
      ),
    );

    lines.push(border(`╰${"─".repeat(width - 2)}╯`));
    return lines;
  }

  private renderCompact(width: number): string[] {
    const theme = this.theme;
    const lines = [
      `${theme.fg("accent", "◆")} ${theme.bold(theme.fg("text", "ATEVA Agent"))} ${theme.fg("dim", `v${this.state.version}`)}`,
      theme.fg("dim", "Enterprise coding agent for automotive software teams"),
      `${theme.fg("muted", "Workspace")}  ${truncateToWidth(this.state.workspace, Math.max(8, width - 11), "…")}`,
      `${theme.fg("muted", "Agent")}  ${truncateToWidth(this.formatAgent(), Math.max(8, width - 9), "…")}`,
      `${theme.fg("muted", "Model")}  ${truncateToWidth(this.formatModel(), Math.max(8, width - 9), "…")}`,
      theme.fg("dim", "/help for commands · ! for bash"),
    ];
    return lines.map((line) => truncateToWidth(line, width, "…"));
  }

  private formatAgent(): string {
    if (!this.state.agentId) return "default";
    return this.state.agentDisplayName
      ? `${this.state.agentId} — ${this.state.agentDisplayName}`
      : this.state.agentId;
  }

  private formatModel(): string {
    if (!this.state.modelReference) return "automatic selection";
    const thinking = this.state.thinkingLevel;
    if (thinking && thinking !== "off") {
      return `${this.state.modelReference} · thinking ${thinking}`;
    }
    return this.state.modelReference;
  }

  private formatSession(): string {
    const sessionId = this.state.sessionId;
    if (!sessionId) return "new";
    return sessionId.length > 12 ? `${sessionId.slice(0, 12)}…` : sessionId;
  }
}
