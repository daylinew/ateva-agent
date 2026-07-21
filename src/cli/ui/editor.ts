import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";

const ANSI_PATTERN = /\u001b\[[0-9;]*m/gu;
const PROMPT = "❯ ";
const MIN_BOXED_WIDTH = 20;

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function isBorderLine(line: string): boolean {
  return stripAnsi(line).startsWith("─");
}

/**
 * ATEVA input editor: renders pi's editor inside a rounded box with side
 * borders and a `❯` prompt on the first row. Border color stays dynamic —
 * interactive-mode recolors it for thinking levels and bash mode, and the
 * box follows. Autocomplete suggestions render inside the box as well.
 */
export class AtevaEditor extends CustomEditor {
  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
    super(tui, theme, keybindings, { paddingX: 2 });
  }

  override setPaddingX(padding: number): void {
    // The prompt glyph needs two columns of left padding.
    super.setPaddingX(Math.max(2, padding));
  }

  override render(width: number): string[] {
    if (width < MIN_BOXED_WIDTH) return super.render(width);

    const innerWidth = width - 2;
    const inner = super.render(innerWidth);
    const topEdge = inner[0];
    if (topEdge === undefined || !isBorderLine(topEdge)) return super.render(width);

    let bottomIndex = inner.length - 1;
    while (bottomIndex > 0 && !isBorderLine(inner[bottomIndex]!)) bottomIndex--;
    if (bottomIndex === 0) return super.render(width);

    const side = this.borderColor("│");
    const lines: string[] = [];

    lines.push(this.renderEdge(topEdge, "╭", "╮", innerWidth));

    const contentLines = inner.slice(1, bottomIndex);
    contentLines.forEach((line, index) => {
      lines.push(`${side}${this.decorateContent(line, index, innerWidth)}${side}`);
    });

    // Autocomplete suggestions render below the editor text inside the box.
    for (const line of inner.slice(bottomIndex + 1)) {
      lines.push(`${side}${this.fitWidth(line, innerWidth)}${side}`);
    }

    lines.push(this.renderEdge(inner[bottomIndex]!, "╰", "╯", innerWidth));
    return lines;
  }

  private renderEdge(edgeLine: string, left: string, right: string, innerWidth: number): string {
    const stripped = stripAnsi(edgeLine);
    const fitted =
      stripped.length > innerWidth
        ? stripped.slice(0, innerWidth)
        : stripped.padEnd(innerWidth, "─");
    return this.borderColor(`${left}${fitted}${right}`);
  }

  private decorateContent(line: string, index: number, innerWidth: number): string {
    const fitted = this.fitWidth(line, innerWidth);
    if (index !== 0 || !fitted.startsWith("  ")) return fitted;
    return `${this.borderColor(PROMPT)}${fitted.slice(2)}`;
  }

  private fitWidth(line: string, width: number): string {
    const lineWidth = visibleWidth(line);
    if (lineWidth === width) return line;
    if (lineWidth > width) return truncateToWidth(line, width, "");
    return line + " ".repeat(width - lineWidth);
  }
}
