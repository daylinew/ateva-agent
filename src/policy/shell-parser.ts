export type ShellChainOperator = "start" | ";" | "&&" | "||" | "|" | "&" | "newline" | "subshell";

export interface ShellCommandSegment {
  command: string;
  operator: ShellChainOperator;
  start: number;
  end: number;
  depth: number;
}

/**
 * Quote-aware shell-chain parser used before execution. It understands the
 * common Bash, cmd.exe, and PowerShell chain operators and recursively exposes
 * command substitutions. It deliberately does not execute or normalize text.
 */
export function parseShellCommandChain(source: string): ShellCommandSegment[] {
  const segments: ShellCommandSegment[] = [];
  parseRange(source, 0, source.length, 0, "start", segments);
  return segments.filter((segment) => segment.command.length > 0);
}

function parseRange(
  source: string,
  start: number,
  end: number,
  depth: number,
  initialOperator: ShellChainOperator,
  target: ShellCommandSegment[],
): void {
  let segmentStart = start;
  let operator = initialOperator;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  let index = start;

  const push = (until: number): void => {
    const raw = source.slice(segmentStart, until);
    const leading = raw.length - raw.trimStart().length;
    const command = raw.trim();
    if (command) {
      target.push({
        command,
        operator,
        start: segmentStart + leading,
        end: segmentStart + leading + command.length,
        depth,
      });
    }
  };

  while (index < end) {
    const character = source[index] as string;
    const next = source[index + 1];
    if (escaped) {
      escaped = false;
      index += 1;
      continue;
    }
    if (quote) {
      if ((quote === '"' || quote === "`") && character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      index += 1;
      continue;
    }
    if (character === "\\" || character === "^") {
      escaped = true;
      index += 1;
      continue;
    }

    if (character === "$" && next === "(") {
      const close = findMatchingParenthesis(source, index + 1, end);
      if (close !== undefined) {
        parseRange(source, index + 2, close, depth + 1, "subshell", target);
        index = close + 1;
        continue;
      }
    }

    const chainOperator = readOperator(source, index, end);
    if (!chainOperator) {
      index += 1;
      continue;
    }
    push(index);
    index += chainOperator.width;
    segmentStart = index;
    operator = chainOperator.operator;
  }
  push(end);
}

function readOperator(
  source: string,
  index: number,
  end: number,
): { operator: Exclude<ShellChainOperator, "start" | "subshell">; width: number } | undefined {
  const character = source[index];
  const next = index + 1 < end ? source[index + 1] : undefined;
  if (character === "\r" && next === "\n") return { operator: "newline", width: 2 };
  if (character === "\n" || character === "\r") return { operator: "newline", width: 1 };
  if (character === ";") return { operator: ";", width: 1 };
  if (character === "&" && next === "&") return { operator: "&&", width: 2 };
  if (character === "|" && next === "|") return { operator: "||", width: 2 };
  if (character === "|" && previousNonWhitespace(source, index) !== ">") return { operator: "|", width: 1 };
  if (character === "&" && !isRedirectionAmpersand(source, index)) return { operator: "&", width: 1 };
  return undefined;
}

function isRedirectionAmpersand(source: string, index: number): boolean {
  const previous = previousNonWhitespace(source, index);
  const next = source.slice(index + 1).match(/^\s*([0-9-])/u)?.[1];
  return previous === ">" || next !== undefined;
}

function previousNonWhitespace(source: string, index: number): string | undefined {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const character = source[cursor];
    if (character !== undefined && !/\s/u.test(character)) return character;
  }
  return undefined;
}

function findMatchingParenthesis(source: string, open: number, end: number): number | undefined {
  let depth = 0;
  let quote: "'" | '"' | "`" | undefined;
  let escaped = false;
  for (let index = open; index < end; index += 1) {
    const character = source[index] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote) {
      if ((quote === '"' || quote === "`") && character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      quote = character;
      continue;
    }
    if (character === "\\" || character === "^") {
      escaped = true;
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return undefined;
}
