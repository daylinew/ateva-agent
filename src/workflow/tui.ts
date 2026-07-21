import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import type { StoredWorkflowRun } from "./run-store.js";
import type { StepResult, WorkflowNode } from "./types.js";

export interface WorkflowHistoryAction {
  type: "close" | "resume";
  runId?: string;
}

/** Full-screen run list plus workflow-tree inspector for the native Pi TUI. */
export class WorkflowHistoryComponent implements Component, Focusable {
  focused = true;
  readonly #runs: readonly StoredWorkflowRun[];
  readonly #theme: Theme;
  readonly #tui: TUI;
  readonly #done: (action: WorkflowHistoryAction) => void;
  #selected = 0;
  #offset = 0;

  constructor(
    runs: readonly StoredWorkflowRun[],
    theme: Theme,
    tui: TUI,
    done: (action: WorkflowHistoryAction) => void,
  ) {
    this.#runs = runs;
    this.#theme = theme;
    this.#tui = tui;
    this.#done = done;
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, "q")) this.#done({ type: "close" });
    else if (matchesKey(data, Key.up) || matchesKey(data, "k")) this.#move(-1);
    else if (matchesKey(data, Key.down) || matchesKey(data, "j")) this.#move(1);
    else if (matchesKey(data, Key.pageUp)) this.#move(-10);
    else if (matchesKey(data, Key.pageDown)) this.#move(10);
    else if (matchesKey(data, Key.home)) this.#select(0);
    else if (matchesKey(data, Key.end)) this.#select(this.#runs.length - 1);
    else if (matchesKey(data, "r") || matchesKey(data, Key.enter)) {
      const runId = this.#runs[this.#selected]?.snapshot.runId;
      if (runId) this.#done({ type: "resume", runId });
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(60, width);
    const height = Math.max(14, this.#tui.terminal.rows - 2);
    const listWidth = Math.min(52, Math.max(31, Math.floor(safeWidth * 0.38)));
    const treeWidth = safeWidth - listWidth - 1;
    const bodyRows = height - 4;
    this.#ensureViewport(bodyRows);
    const selected = this.#runs[this.#selected];
    const tree = selected ? renderWorkflowTree(selected.definition.spec.root, selected.snapshot.steps) : [];
    const lines = [
      this.#cell(`ATEVA Workflow History · ${this.#runs.length} runs`, safeWidth, "accent", true),
      this.#cell("Runs", listWidth, "accent") + this.#border() + this.#cell("Workflow graph", treeWidth, "accent"),
    ];
    for (let row = 0; row < bodyRows; row += 1) {
      const index = this.#offset + row;
      const run = this.#runs[index];
      const runText = run
        ? `${statusGlyph(run.snapshot.status)} ${run.snapshot.workflowName}  ${shortDate(run.updatedAt)}`
        : "";
      const treeText = tree[row] ?? (row === 0 && !selected ? "No persisted workflow runs." : "");
      lines.push(
        this.#cell(runText, listWidth, index === this.#selected ? "selected" : "text") +
          this.#border() +
          this.#cell(treeText, treeWidth, treeText.includes("●") ? "accent" : "text"),
      );
    }
    const detail = selected
      ? `${selected.snapshot.runId} · ${selected.snapshot.status} · ${selected.cwd}`
      : "No run selected";
    lines.push(this.#cell(detail, safeWidth, "muted"));
    lines.push(this.#cell("↑↓ select  Enter/r resume  q close", safeWidth, "dim"));
    return lines;
  }

  #move(delta: number): void {
    this.#select(this.#selected + delta);
  }

  #select(index: number): void {
    this.#selected = Math.max(0, Math.min(Math.max(0, this.#runs.length - 1), index));
    this.#tui.requestRender();
  }

  #ensureViewport(rows: number): void {
    if (this.#selected < this.#offset) this.#offset = this.#selected;
    else if (this.#selected >= this.#offset + rows) this.#offset = this.#selected - rows + 1;
  }

  #border(): string {
    return this.#theme.fg("borderMuted", "│");
  }

  #cell(
    value: string,
    width: number,
    style: "accent" | "text" | "muted" | "dim" | "selected",
    bold = false,
  ): string {
    const clipped = truncateToWidth(value, Math.max(1, width - 1));
    const padded = clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
    if (style === "selected") return this.#theme.bg("selectedBg", this.#theme.fg("text", padded));
    const colored = this.#theme.fg(style, padded);
    return bold ? this.#theme.bold(colored) : colored;
  }
}

export function renderWorkflowTree(
  root: WorkflowNode,
  results: Readonly<Record<string, StepResult>>,
): string[] {
  const lines: string[] = [];
  const visit = (node: WorkflowNode, prefix: string, last: boolean): void => {
    const result = results[node.id];
    lines.push(`${prefix}${last ? "└─" : "├─"}${statusGlyph(result?.status ?? "running")} ${node.id} [${node.type}]`);
    if (node.type === "single") return;
    node.steps.forEach((child, index) => visit(
      child,
      prefix + (last ? "  " : "│ "),
      index === node.steps.length - 1,
    ));
  };
  visit(root, "", true);
  return lines;
}

function statusGlyph(status: string): string {
  if (status === "succeeded") return "●";
  if (status === "running") return "◉";
  if (status === "partial") return "◐";
  if (status === "skipped") return "○";
  if (status === "cancelled") return "◇";
  return "×";
}

function shortDate(value: number): string {
  return new Date(value).toISOString().replace("T", " ").slice(0, 16);
}
