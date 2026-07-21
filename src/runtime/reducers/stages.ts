import type { CompressionOptions } from "./types.js";

const ANSI_PATTERN = /\u001B\[[0-9;]*[mGKHFJABCDEFfnsuhl]|\u001B\][^\u0007]*\u0007|\u001B[()][\w]/gu;
const MULTIPLE_BLANK_LINES_PATTERN = /(\r?\n){3,}/gu;
const PROGRESS_BAR_PATTERN = /^[^\S\r\n]*[\[=\->\] %#|.]+[0-9]*[%]?[^\S\r\n]*$/u;
const SPINNER_ONLY_PATTERN = /^[⠀-⣿⠏⠋⠙⠹⠸⠼⠴⠦⠧⠇\s]*$/u;
const IMPORTANT_LINE_PATTERNS = [
  /\b(error|failed|exception|warning|fatal|panic)\b/iu,
  /\w+\.\w+:\d+:/u,
  /\b[45]\d{2}\b/u,
  /\bWarning\b/u,
  /\b[A-Z]{2,4}\d{3,5}\b/u,
] as const;

export interface TruncationResult {
  text: string;
  wasTruncated: boolean;
}

export function stripAnsiStage(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export function collapseBlankLinesStage(text: string): string {
  return text.replace(MULTIPLE_BLANK_LINES_PATTERN, "\n\n");
}

export function filterProgressStage(text: string): string {
  const filtered: string[] = [];
  for (const line of text.split("\n")) {
    if (line.endsWith("\r")) {
      const content = line.replace(/\r+$/u, "");
      if (
        isProgressBarLine(content) ||
        (SPINNER_ONLY_PATTERN.test(content) && content.trim().length > 0)
      ) {
        continue;
      }
      filtered.push(line);
      continue;
    }
    if (isProgressBarLine(line)) continue;
    if (SPINNER_ONLY_PATTERN.test(line) && line.trim().length > 0) continue;
    filtered.push(line);
  }
  return filtered.join("\n");
}

export function deduplicateStage(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    let runLength = 1;
    while (index + runLength < lines.length && lines[index + runLength] === current) {
      runLength += 1;
    }
    result.push(current);
    if (runLength >= 3) result.push(`[... repeated ${runLength - 1} times]`);
    else if (runLength === 2) result.push(current);
    index += runLength;
  }
  return result.join("\n");
}

export function truncateStage(
  text: string,
  options: Readonly<CompressionOptions>,
): TruncationResult {
  const lines = text.split("\n");
  if (lines.length <= options.maxTotalLines) {
    return { text, wasTruncated: false };
  }

  const head = lines.slice(0, options.maxHeadLines);
  const tail = lines.slice(-options.maxTailLines);
  const middleStart = options.maxHeadLines;
  const middleEnd = lines.length - options.maxTailLines;
  const important = lines
    .slice(middleStart, middleEnd)
    .filter(isImportantLine);
  const omittedCount = middleEnd - middleStart - important.length;
  const marker = `[${omittedCount} lines omitted, ${important.length} safety-relevant lines preserved]`;
  return {
    text: [...head, marker, ...important, ...tail].join("\n"),
    wasTruncated: true,
  };
}

export function isImportantLine(line: string): boolean {
  return IMPORTANT_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

function isProgressBarLine(line: string): boolean {
  if (!PROGRESS_BAR_PATTERN.test(line)) return false;
  const trimmed = line.trim();
  if (trimmed.length < 5) return false;
  return ["%", "=", ">", "#", "|"].some((character) => trimmed.includes(character));
}
