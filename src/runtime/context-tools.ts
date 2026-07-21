import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import {
  createLocalBashOperations,
  type AgentToolResult,
  type BashOperations,
  defineTool,
  keyHint,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { ContextToolsMode } from "../config/types.js";
import {
  reduceToolOutput,
  type ToolOutputReductionPolicy,
} from "./tool-output-reduction.js";

const DEFAULT_LIMIT = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 50 * 1024;
const MAX_TOOL_OUTPUT_LINES = 2_000;
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
]);

export const ATEVA_CONTEXT_TOOL_NAMES = [
  "ateva_shell",
  "ateva_read",
  "ateva_grep",
  "ateva_find",
  "ateva_ls",
] as const;

const TOOL_REPLACEMENTS = new Map([
  ["bash", "ateva_shell"],
  ["read", "ateva_read"],
  ["grep", "ateva_grep"],
  ["find", "ateva_find"],
  ["ls", "ateva_ls"],
]);

export interface AtevaContextToolsOptions {
  cwd: string;
  artifactsDir: string;
  policy: ToolOutputReductionPolicy;
  shellOperations?: BashOperations;
}

export function mapContextToolNames(
  toolNames: readonly string[],
  mode: ContextToolsMode,
): string[] {
  if (mode === "off") return [...toolNames];
  if (mode === "replace") {
    return [...new Set(toolNames.map((name) => TOOL_REPLACEMENTS.get(name) ?? name))];
  }
  return [...new Set([
    ...toolNames,
    ...toolNames.flatMap((name) => {
      const replacement = TOOL_REPLACEMENTS.get(name);
      return replacement ? [replacement] : [];
    }),
  ])];
}

export function createAtevaContextTools(
  options: AtevaContextToolsOptions,
): ToolDefinition[] {
  return [
    createAtevaShellTool(options),
    createAtevaReadTool(options.cwd, options.policy.targetBytes),
    createAtevaGrepTool(options.cwd),
    createAtevaFindTool(options.cwd),
    createAtevaLsTool(options.cwd),
  ];
}

const RESULT_PREVIEW_LINES = 15;
const LS_RESULT_PREVIEW_LINES = 20;

type ToolResultRenderer = NonNullable<ToolDefinition["renderResult"]>;

function createCollapsibleResultRenderer(previewLines: number): ToolResultRenderer {
  return (result, options, theme, context) => {
    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    text.setText(formatCollapsibleResult(result, options, theme, previewLines));
    return text;
  };
}

function formatCollapsibleResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  previewLines: number,
): string {
  const output = getResultText(result).trim();
  if (!output) return "";
  const lines = output.split("\n");
  const maxLines = options.expanded ? lines.length : previewLines;
  const displayLines = lines.slice(0, maxLines);
  const remaining = lines.length - maxLines;
  let text = `\n${displayLines.map((line) => theme.fg("toolOutput", line)).join("\n")}`;
  if (remaining > 0) {
    text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${expandHint()}${theme.fg("muted", ")")}`;
  }
  return text;
}

function getResultText(result: AgentToolResult<unknown>): string {
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => sanitizeDisplayText(part.text))
    .join("\n");
}

function sanitizeDisplayText(value: string): string {
  return stripVTControlCharacters(value).replace(/\r/gu, "");
}

function expandHint(): string {
  try {
    return keyHint("app.tools.expand", "to expand");
  } catch {
    return "ctrl+o to expand";
  }
}

type ToolCallRenderer = NonNullable<ToolDefinition["renderCall"]>;
type CallArgs = Record<string, unknown>;

function createCallRenderer(
  format: (args: CallArgs, theme: Theme, cwd: string) => string,
): ToolCallRenderer {
  return (args, theme, context) => {
    const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
    text.setText(format((args ?? {}) as CallArgs, theme, context.cwd));
    return text;
  };
}

function formatShellCall(args: CallArgs, theme: Theme): string {
  const command = strArg(args.command);
  let text = theme.fg("toolTitle", theme.bold("ateva_shell"));
  text += command === null
    ? ` ${invalidArgText(theme)}`
    : ` ${theme.fg("toolOutput", command || "...")}`;
  if (typeof args.timeout === "number") {
    text += theme.fg("muted", ` (timeout ${args.timeout}s)`);
  }
  return text;
}

function formatReadCall(args: CallArgs, theme: Theme, cwd: string): string {
  let text = `${theme.fg("toolTitle", theme.bold("ateva_read"))} ${formatCallPath(strArg(args.path), theme, cwd)}`;
  const details: string[] = [];
  const mode = strArg(args.mode);
  const query = strArg(args.query);
  if (mode) details.push(mode);
  if (query) details.push(`query "${query}"`);
  if (typeof args.offset === "number") details.push(`offset ${args.offset}`);
  if (typeof args.limit === "number") details.push(`limit ${args.limit}`);
  if (details.length > 0) text += theme.fg("toolOutput", ` (${details.join(", ")})`);
  return text;
}

function formatGrepCall(args: CallArgs, theme: Theme): string {
  const pattern = strArg(args.pattern);
  let text = theme.fg("toolTitle", theme.bold("ateva_grep"));
  text += pattern === null
    ? ` ${invalidArgText(theme)}`
    : ` ${theme.fg("accent", `/${pattern || ""}/`)}`;
  text += theme.fg("toolOutput", ` in ${shortenPathDisplay(strArg(args.path) || ".")}`);
  const glob = strArg(args.glob);
  if (glob) text += theme.fg("toolOutput", ` (${glob})`);
  if (typeof args.limit === "number") text += theme.fg("toolOutput", ` limit ${args.limit}`);
  return text;
}

function formatFindCall(args: CallArgs, theme: Theme): string {
  const pattern = strArg(args.pattern);
  let text = theme.fg("toolTitle", theme.bold("ateva_find"));
  text += pattern === null
    ? ` ${invalidArgText(theme)}`
    : ` ${theme.fg("accent", pattern || "")}`;
  text += theme.fg("toolOutput", ` in ${shortenPathDisplay(strArg(args.path) || ".")}`);
  if (typeof args.limit === "number") text += theme.fg("toolOutput", ` (limit ${args.limit})`);
  return text;
}

function formatLsCall(args: CallArgs, theme: Theme, cwd: string): string {
  let text = `${theme.fg("toolTitle", theme.bold("ateva_ls"))} ${formatCallPath(strArg(args.path), theme, cwd, ".")}`;
  if (typeof args.limit === "number") text += theme.fg("toolOutput", ` (limit ${args.limit})`);
  return text;
}

function strArg(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value == null) return "";
  return null;
}

function invalidArgText(theme: Theme): string {
  return theme.fg("error", "[invalid arg]");
}

function shortenPathDisplay(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function formatCallPath(
  rawPath: string | null,
  theme: Theme,
  cwd: string,
  emptyFallback?: string,
): string {
  if (rawPath === null) return invalidArgText(theme);
  const value = rawPath || emptyFallback;
  if (!value) return theme.fg("toolOutput", "...");
  const styled = theme.fg("accent", shortenPathDisplay(value));
  if (!getCapabilities().hyperlinks) return styled;
  const absolute = isAbsolute(value) ? value : resolve(cwd, value);
  return hyperlink(styled, pathToFileURL(absolute).href);
}

const ShellParameters = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    timeout: Type.Optional(Type.Number({ minimum: 0.1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);

function createAtevaShellTool(options: AtevaContextToolsOptions): ToolDefinition {
  const operations = options.shellOperations ?? createLocalBashOperations();
  return defineTool({
    name: "ateva_shell",
    label: "ATEVA Context Shell",
    description:
      "Execute a shell command while capturing the complete raw stream before context reduction. Large output uses a command-specific deterministic reducer and preserves an exact evidence file.",
    promptSnippet:
      "Prefer ateva_shell for builds, tests, package operations, Git, container commands, or any command likely to emit large output.",
    promptGuidelines: [
      "Use ateva_shell instead of bash when output may be large.",
      "Open the evidence path only when omitted details are needed.",
    ],
    parameters: ShellParameters,
    renderCall: createCallRenderer(formatShellCall),
    renderResult: createCollapsibleResultRenderer(RESULT_PREVIEW_LINES),
    executionMode: "sequential",
    async execute(toolCallId, { command, timeout }, signal) {
      const sink = await createEvidenceSink(options.artifactsDir, toolCallId);
      const capture = new BoundedOutputCapture(MAX_CAPTURE_BYTES);
      let originalBytes = 0;
      let exitCode: number | null = null;
      let executionError: unknown;
      try {
        try {
          const result = await operations.exec(command, options.cwd, {
            onData: (data) => {
              originalBytes += data.byteLength;
              sink.write(data);
              capture.append(data);
            },
            ...(signal ? { signal } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            env: process.env,
          });
          exitCode = result.exitCode;
        } catch (error) {
          executionError = error;
        }
      } finally {
        await sink.close();
      }

      let output = capture.toString(originalBytes);
      if (!output) output = "(no output)";

      const reduction = reduceToolOutput(output, options.policy, command, {
        exitCode: exitCode ?? (executionError ? 1 : 0),
      });
      let context = reduction
        ? formatShellReduction(reduction, sink.path, originalBytes)
        : output;

      if (!reduction && originalBytes <= options.policy.thresholdBytes && !executionError && exitCode === 0) {
        await rm(sink.path, { force: true });
      } else if (!reduction) {
        context = [
          "[ATEVA context: complete shell stream preserved as evidence]",
          `Evidence: ${sink.path}`,
          "",
          output,
        ].join("\n");
      }

      if (executionError) {
        throw new Error(`${context}\n\nShell execution failed: ${errorMessage(executionError)}`);
      }
      if (exitCode !== 0 && exitCode !== null) {
        throw new Error(`${context}\n\nCommand exited with code ${exitCode}`);
      }
      return {
        content: [{ type: "text", text: context }],
        details: {
          command,
          exitCode,
          originalBytes,
          evidencePath: reduction ? sink.path : undefined,
          reducer: reduction?.reducer,
        },
      };
    },
  });
}

const ReadParameters = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union([
        Type.Literal("smart"),
        Type.Literal("full"),
        Type.Literal("outline"),
        Type.Literal("signatures"),
        Type.Literal("pruned"),
      ]),
    ),
    query: Type.Optional(Type.String()),
    offset: Type.Optional(Type.Integer({ minimum: 1 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  },
  { additionalProperties: false },
);

function createAtevaReadTool(cwd: string, targetBytes: number): ToolDefinition {
  return defineTool({
    name: "ateva_read",
    label: "ATEVA Smart Read",
    description:
      "Read a workspace file using full, outline, signatures, pruned, or smart selection. Smart mode returns the full file when small and structural or query-focused context when large.",
    promptSnippet:
      "Use ateva_read smart/outline/signatures to inspect code without loading an entire large file.",
    parameters: ReadParameters,
    renderCall: createCallRenderer(formatReadCall),
    renderResult: createCollapsibleResultRenderer(RESULT_PREVIEW_LINES),
    async execute(_toolCallId, params) {
      const path = await resolveExistingWorkspacePath(cwd, params.path);
      const info = await stat(path);
      if (!info.isFile()) throw new Error(`Not a file: ${params.path}`);
      if (info.size > MAX_FILE_BYTES) {
        throw new Error(`File exceeds the ${formatBytes(MAX_FILE_BYTES)} smart-read limit: ${params.path}`);
      }
      const source = await readFile(path, "utf8");
      const allLines = normalizeLines(source);
      const start = Math.max(0, (params.offset ?? 1) - 1);
      const end = Math.min(allLines.length, start + (params.limit ?? allLines.length));
      const lines = allLines.slice(start, end);
      const requestedMode = params.mode ?? "smart";
      const mode = requestedMode === "smart"
        ? chooseSmartMode(lines, params.query, targetBytes)
        : requestedMode;
      const rawSelection = selectReadLines(lines, mode, params.query);
      const selected = limitSelection(
        rawSelection,
        mode === "full" ? MAX_TOOL_OUTPUT_BYTES : targetBytes,
        MAX_TOOL_OUTPUT_LINES,
      );
      const body = renderNumberedSelection(selected, start, allLines.length);
      return {
        content: [{
          type: "text",
          text: [
            `[ATEVA read: ${mode}; ${selected.size}/${lines.length} requested lines selected]`,
            `File: ${path}`,
            "",
            body || "(no matching structural or query-relevant lines)",
          ].join("\n"),
        }],
        details: {
          path,
          requestedMode,
          effectiveMode: mode,
          totalLines: allLines.length,
          selectedLines: selected.size,
        },
      };
    },
  });
}

const GrepParameters = Type.Object(
  {
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String()),
    glob: Type.Optional(Type.String()),
    ignoreCase: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean()),
    context: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000 })),
  },
  { additionalProperties: false },
);

function createAtevaGrepTool(cwd: string): ToolDefinition {
  return defineTool({
    name: "ateva_grep",
    label: "ATEVA Safe Grep",
    description:
      "Search workspace text files with bounded results, optional glob filtering, literal mode, case folding, and nearby context.",
    parameters: GrepParameters,
    renderCall: createCallRenderer(formatGrepCall),
    renderResult: createCollapsibleResultRenderer(RESULT_PREVIEW_LINES),
    async execute(_toolCallId, params, signal) {
      const root = await resolveExistingWorkspacePath(cwd, params.path ?? ".");
      const matcher = new RegExp(
        params.literal ? escapeRegExp(params.pattern) : params.pattern,
        params.ignoreCase ? "iu" : "u",
      );
      const files = (await stat(root)).isFile()
        ? [root]
        : await walkWorkspaceFiles(root, params.glob, signal);
      const limit = params.limit ?? DEFAULT_LIMIT;
      const context = params.context ?? 0;
      const output: string[] = [];
      let matches = 0;
      for (const path of files) {
        throwIfAborted(signal);
        const info = await stat(path);
        if (info.size > MAX_FILE_BYTES) continue;
        const text = await readFile(path, "utf8");
        if (text.includes("\0")) continue;
        const lines = normalizeLines(text);
        for (let index = 0; index < lines.length; index += 1) {
          matcher.lastIndex = 0;
          if (!matcher.test(lines[index] ?? "")) continue;
          matches += 1;
          const first = Math.max(0, index - context);
          const last = Math.min(lines.length - 1, index + context);
          for (let nearby = first; nearby <= last; nearby += 1) {
            output.push(`${relative(cwd, path)}:${nearby + 1}${nearby === index ? ":" : "-"}${lines[nearby]}`);
          }
          if (matches >= limit) break;
        }
        if (matches >= limit) break;
      }
      return {
        content: [{
          type: "text",
          text: capToolOutput(output.length > 0
            ? `${output.join("\n")}\n\n[ATEVA grep: ${matches} match(es)${matches >= limit ? "; limit reached" : ""}]`
            : "No matches found."),
        }],
        details: { matches, filesExamined: files.length, limitReached: matches >= limit },
      };
    },
  });
}

const FindParameters = Type.Object(
  {
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5_000 })),
  },
  { additionalProperties: false },
);

function createAtevaFindTool(cwd: string): ToolDefinition {
  return defineTool({
    name: "ateva_find",
    label: "ATEVA Bounded Find",
    description: "Find workspace files by glob with ignored build/vendor directories and a strict result limit.",
    parameters: FindParameters,
    renderCall: createCallRenderer(formatFindCall),
    renderResult: createCollapsibleResultRenderer(RESULT_PREVIEW_LINES),
    async execute(_toolCallId, params, signal) {
      const root = await resolveExistingWorkspacePath(cwd, params.path ?? ".");
      const limit = params.limit ?? DEFAULT_LIMIT;
      const files = (await stat(root)).isFile()
        ? [root]
        : await walkWorkspaceFiles(root, params.pattern, signal, limit);
      const results = files.slice(0, limit).map((path) => relative(cwd, path));
      return {
        content: [{
          type: "text",
          text: capToolOutput(results.length > 0
            ? `${results.join("\n")}\n\n[ATEVA find: ${results.length} result(s)${files.length >= limit ? "; limit reached" : ""}]`
            : "No files found."),
        }],
        details: { results: results.length, limitReached: files.length >= limit },
      };
    },
  });
}

const LsParameters = Type.Object(
  {
    path: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5_000 })),
  },
  { additionalProperties: false },
);

function createAtevaLsTool(cwd: string): ToolDefinition {
  return defineTool({
    name: "ateva_ls",
    label: "ATEVA Directory List",
    description: "List a workspace directory with entry kind and file size, bounded by a result limit.",
    parameters: LsParameters,
    renderCall: createCallRenderer(formatLsCall),
    renderResult: createCollapsibleResultRenderer(LS_RESULT_PREVIEW_LINES),
    async execute(_toolCallId, params) {
      const path = await resolveExistingWorkspacePath(cwd, params.path ?? ".");
      const limit = params.limit ?? DEFAULT_LIMIT;
      const entries = await readdir(path, { withFileTypes: true });
      const selected = entries
        .sort((left, right) => left.name.localeCompare(right.name))
        .slice(0, limit);
      const output = await Promise.all(selected.map(async (entry) => {
        if (entry.isDirectory()) return `dir  ${entry.name}/`;
        if (entry.isSymbolicLink()) return `link ${entry.name}`;
        const info = await lstat(join(path, entry.name));
        return `file ${entry.name}  ${formatBytes(info.size)}`;
      }));
      return {
        content: [{
          type: "text",
          text: capToolOutput(`${output.join("\n") || "(empty directory)"}\n\n[ATEVA ls: ${selected.length}/${entries.length} entries]`),
        }],
        details: { path, entries: entries.length, limitReached: entries.length > selected.length },
      };
    },
  });
}

function chooseSmartMode(
  lines: readonly string[],
  query: string | undefined,
  targetBytes: number,
): "full" | "outline" | "pruned" {
  if (query?.trim()) return "pruned";
  if (Buffer.byteLength(lines.join("\n"), "utf8") <= targetBytes) return "full";
  return "outline";
}

function selectReadLines(
  lines: readonly string[],
  mode: "full" | "outline" | "signatures" | "pruned",
  query: string | undefined,
): Map<number, string> {
  if (mode === "full") return new Map(lines.map((line, index) => [index, line]));
  const selected = new Map<number, string>();
  const add = (index: number): void => {
    if (index >= 0 && index < lines.length && !selected.has(index)) {
      selected.set(index, lines[index] ?? "");
    }
  };
  if (mode === "pruned" && query?.trim()) {
    const needle = query.toLowerCase();
    lines.forEach((line, index) => {
      if (!line.toLowerCase().includes(needle)) return;
      for (let nearby = index - 3; nearby <= index + 3; nearby += 1) add(nearby);
    });
    return selected;
  }

  const structural = mode === "signatures" ? SIGNATURE_PATTERN : OUTLINE_PATTERN;
  lines.forEach((line, index) => {
    if (!structural.test(line)) return;
    add(index);
    if (mode === "outline") {
      add(index - 1);
      add(index + 1);
    }
  });
  if (mode === "pruned") {
    lines.forEach((line, index) => {
      if (line.trim() && !/^\s*(?:\/\/|#|\/\*|\*|import\s|from\s+\S+\s+import\s)/u.test(line)) add(index);
    });
  }
  return selected;
}

const SIGNATURE_PATTERN = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:class|interface|type|enum|namespace|module|function|def|fn|func|struct|trait|impl|record|public\s+(?:class|interface|record|enum)|(?:public|private|protected|static|final|virtual|override|constexpr|const|unsigned|signed|void|int|long|short|float|double|bool|char|auto|std::[A-Za-z_][\w:]*)\s+)[^;{]*(?:[{:]|=>|$)/u;
const OUTLINE_PATTERN = /^(?:\s{0,3}#{1,6}\s+|\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:class|interface|type|enum|namespace|module|function|def|fn|func|struct|trait|impl|record|describe|it|test)\b|\s*(?:public|private|protected)\s+[^;{]+[{;])/u;

function limitSelection(
  selected: ReadonlyMap<number, string>,
  maxBytes: number,
  maxLines: number,
): Map<number, string> {
  const ordered = [...selected.entries()].sort(([left], [right]) => left - right);
  if (ordered.length <= maxLines) {
    const renderedBytes = ordered.reduce(
      (total, [index, line]) => total + Buffer.byteLength(`${index + 1}: ${line}\n`, "utf8"),
      0,
    );
    if (renderedBytes <= maxBytes) return new Map(ordered);
  }

  const limited = new Map<number, string>();
  let bytes = 0;
  let left = 0;
  let right = ordered.length - 1;
  while (left <= right && limited.size < maxLines) {
    const index = limited.size % 2 === 0 ? left++ : right--;
    const entry = ordered[index];
    if (!entry) break;
    const cost = Buffer.byteLength(`${entry[0] + 1}: ${entry[1]}\n`, "utf8");
    if (bytes + cost > maxBytes) break;
    limited.set(entry[0], entry[1]);
    bytes += cost;
  }
  return limited;
}

function capToolOutput(value: string): string {
  if (
    Buffer.byteLength(value, "utf8") <= MAX_TOOL_OUTPUT_BYTES &&
    normalizeLines(value).length <= MAX_TOOL_OUTPUT_LINES
  ) {
    return value;
  }
  const suffix = "\n[ATEVA output truncated; narrow the query or lower the result limit.]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const output: string[] = [];
  let bytes = 0;
  for (const line of normalizeLines(value).slice(0, MAX_TOOL_OUTPUT_LINES)) {
    const cost = Buffer.byteLength(line + "\n", "utf8");
    if (bytes + cost + suffixBytes > MAX_TOOL_OUTPUT_BYTES) break;
    output.push(line);
    bytes += cost;
  }
  return output.join("\n") + suffix;
}

function renderNumberedSelection(
  selected: ReadonlyMap<number, string>,
  offset: number,
  totalLines: number,
): string {
  const ordered = [...selected.entries()].sort(([left], [right]) => left - right);
  const output: string[] = [];
  let previous = -1;
  for (const [index, line] of ordered) {
    const omitted = index - previous - 1;
    if (omitted > 0) output.push(`... ${omitted} line(s) omitted ...`);
    output.push(`${offset + index + 1}: ${line}`);
    previous = index;
  }
  const remaining = totalLines - (offset + previous + 1);
  if (remaining > 0) output.push(`... ${remaining} line(s) remain ...`);
  return output.join("\n");
}

async function walkWorkspaceFiles(
  root: string,
  glob: string | undefined,
  signal: AbortSignal | undefined,
  limit = 10_000,
): Promise<string[]> {
  const matcher = glob ? globToRegExp(glob) : undefined;
  const results: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    throwIfAborted(signal);
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= limit) return;
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(path);
      } else if (entry.isFile()) {
        const relativePath = relative(root, path).replaceAll("\\", "/");
        if (!matcher || matcher.test(relativePath) || matcher.test(entry.name)) results.push(path);
      }
    }
  };
  await visit(root);
  return results;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/");
  let expression = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? "";
    if (character === "*" && normalized[index + 1] === "*") {
      expression += ".*";
      index += 1;
    } else if (character === "*") {
      expression += "[^/]*";
    } else if (character === "?") {
      expression += "[^/]";
    } else {
      expression += escapeRegExp(character);
    }
  }
  return new RegExp(expression + "$", "u");
}

async function resolveExistingWorkspacePath(cwd: string, input: string): Promise<string> {
  const workspace = await realpath(cwd);
  const candidate = await realpath(isAbsolute(input) ? input : resolve(workspace, input));
  const pathFromRoot = relative(workspace, candidate);
  if (
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(pathFromRoot)
  ) {
    throw new Error(`Path is outside the active workspace: ${input}`);
  }
  return candidate;
}

class BoundedOutputCapture {
  readonly #halfBytes: number;
  readonly #head: Buffer[] = [];
  #headBytes = 0;
  #tail = Buffer.alloc(0);

  constructor(maxBytes: number) {
    this.#halfBytes = Math.max(1, Math.floor(maxBytes / 2));
  }

  append(data: Buffer): void {
    let remaining = data;
    if (this.#headBytes < this.#halfBytes) {
      const available = this.#halfBytes - this.#headBytes;
      const head = remaining.subarray(0, available);
      if (head.byteLength > 0) {
        this.#head.push(head);
        this.#headBytes += head.byteLength;
        remaining = remaining.subarray(head.byteLength);
      }
    }
    if (remaining.byteLength === 0) return;
    const combined = Buffer.concat([this.#tail, remaining]);
    this.#tail = combined.byteLength <= this.#halfBytes
      ? combined
      : combined.subarray(combined.byteLength - this.#halfBytes);
  }

  toString(originalBytes: number): string {
    const head = Buffer.concat(this.#head).toString("utf8");
    if (originalBytes <= this.#headBytes) return head;
    const tail = this.#tail.toString("utf8");
    if (originalBytes <= this.#headBytes + this.#tail.byteLength) return head + tail;
    return [
      head,
      `[ATEVA capture middle omitted from preview; exact ${formatBytes(originalBytes)} stream is in evidence.]`,
      tail,
    ].join("\n");
  }
}

interface EvidenceSink {
  path: string;
  write(data: Buffer): void;
  close(): Promise<void>;
}

async function createEvidenceSink(
  artifactsDir: string,
  toolCallId: string,
): Promise<EvidenceSink> {
  const timestamp = new Date();
  const directory = join(artifactsDir, "tool-output", timestamp.toISOString().slice(0, 10));
  await mkdir(directory, { recursive: true });
  const safeCallId = toolCallId.replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 48) || "tool";
  const path = join(
    directory,
    `${timestamp.toISOString().replace(/[:.]/gu, "-")}-${safeCallId}-${randomUUID().slice(0, 8)}.log`,
  );
  const stream = createWriteStream(path, { encoding: "utf8", flags: "wx", mode: 0o600 });
  let streamError: Error | undefined;
  stream.on("error", (error) => {
    streamError = error;
  });
  return {
    path,
    write(data) {
      stream.write(data);
    },
    async close() {
      stream.end();
      await finished(stream);
      if (streamError) throw streamError;
    },
  };
}

function formatShellReduction(
  reduction: NonNullable<ReturnType<typeof reduceToolOutput>>,
  evidencePath: string,
  originalBytes: number,
): string {
  return [
    "[ATEVA context: shell output reduced before entering the model context]",
    `Reducer: ${reduction.reducer}`,
    `Stages: ${reduction.stagesApplied.join(", ") || "none"}`,
    `Original stream: ${formatBytes(originalBytes)}; selected ${reduction.selectedLines}/${reduction.originalLines} captured lines.`,
    `Evidence snapshot: ${evidencePath}`,
    "",
    reduction.body,
  ].join("\n");
}

function normalizeLines(value: string): string[] {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

