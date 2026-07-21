import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  InlineExtension,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import type { AtevaConfig } from "../config/types.js";
import {
  parseShellCommandInvocation,
  runCommandReducer,
  type CommandReducerId,
} from "./reducers/index.js";
const DIAGNOSTIC_PATTERN = /(?:\b(?:abort(?:ed)?|assert(?:ion)?|cannot|denied|deprecated|error|exception|fail(?:ed|ure)?|fatal|not found|panic|segmentation fault|timed?\s*out|unable|warn(?:ing)?)\b|npm\s+err!|^\s*(?:fail|\u2716|\u00D7)\b)/iu;
const SUMMARY_PATTERN = /\b(?:build|compilation|tests?|test suites?)\b.*\b(?:failed|passed|skipped|succeeded|success)\b|\b\d+\s+(?:failed|passed|skipped)\b|\b(?:exit code|exited with code)\s+\d+\b/iu;
const MIN_BODY_BUDGET_BYTES = 768;
const HEADER_BUDGET_BYTES = 1_024;
const MAX_CONTEXT_LINE_BYTES = 1_024;

export interface ToolOutputReductionPolicy {
  enabled: boolean;
  thresholdBytes: number;
  targetBytes: number;
}

export interface ReducedToolOutput {
  body: string;
  originalBytes: number;
  originalLines: number;
  selectedLines: number;
  diagnosticLines: number;
  omittedLines: number;
  reducer: CommandReducerName;
  stagesApplied: readonly string[];
  wasTruncated: boolean;
}

export type CommandReducerName = CommandReducerId;

export interface ToolOutputExecution {
  exitCode?: number;
  stderr?: string;
}

export interface ToolOutputReductionSnapshot {
  examinedCalls: number;
  reducedCalls: number;
  originalBytes: number;
  contextBytes: number;
  lastReduction?: {
    toolCallId: string;
    command: string;
    originalBytes: number;
    contextBytes: number;
    evidencePath: string;
    timestamp: string;
  };
  lastError?: string;
}

export interface ToolOutputReductionExtensionOptions {
  policy: ToolOutputReductionPolicy;
  artifactsDir: string;
  now?: () => Date;
}

export function toolOutputReductionPolicyFromConfig(
  config: AtevaConfig,
): ToolOutputReductionPolicy {
  return {
    enabled: config.toolOutputCompression,
    thresholdBytes: config.toolOutputCompressionThresholdBytes,
    targetBytes: config.toolOutputCompressionTargetBytes,
  };
}

/**
 * Deterministically reduce a large result without executing another model or
 * changing the command that produced it.
 */
export function reduceToolOutput(
  text: string,
  policy: ToolOutputReductionPolicy,
  command = "",
  execution: ToolOutputExecution = {},
): ReducedToolOutput | undefined {
  if (!policy.enabled) return undefined;

  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= policy.thresholdBytes) return undefined;

  const originalLines = normalizeLines(text);
  const originalDiagnosticIndices = originalLines.flatMap((line, index) =>
    DIAGNOSTIC_PATTERN.test(line) || SUMMARY_PATTERN.test(line) ? [index] : [],
  );
  const reducerResult = runCommandReducer({
    invocation: parseShellCommandInvocation(command),
    output: {
      stdout: text,
      stderr: execution.stderr ?? "",
      exitCode: execution.exitCode ?? 0,
    },
  });
  const bodyBudget = Math.max(
    MIN_BODY_BUDGET_BYTES,
    policy.targetBytes - HEADER_BUDGET_BYTES,
  );
  const reducedLines = normalizeLines(reducerResult.text);
  const reducedDiagnosticIndices = reducedLines.flatMap((line, index) =>
    DIAGNOSTIC_PATTERN.test(line) || SUMMARY_PATTERN.test(line) ? [index] : [],
  );
  const requiresBudgetReduction =
    Buffer.byteLength(reducerResult.text, "utf8") > bodyBudget;
  const selected = requiresBudgetReduction
    ? selectLines(reducedLines, reducedDiagnosticIndices, bodyBudget)
    : new Map(reducedLines.map((line, index) => [index, line]));
  const body = requiresBudgetReduction
    ? renderSelectedLines(reducedLines.length, selected)
    : reducerResult.text;

  // Do not create an evidence artifact unless the transformation saves space.
  if (Buffer.byteLength(body, "utf8") >= originalBytes) return undefined;

  return {
    body,
    originalBytes,
    originalLines: originalLines.length,
    selectedLines: selected.size,
    diagnosticLines: originalDiagnosticIndices.length,
    omittedLines: Math.max(0, originalLines.length - selected.size),
    reducer: reducerResult.reducerId,
    stagesApplied: reducerResult.stagesApplied,
    wasTruncated: reducerResult.wasTruncated || requiresBudgetReduction,
  };
}
export class ToolOutputReductionController {
  readonly #policy: ToolOutputReductionPolicy;
  readonly #artifactsDir: string;
  readonly #now: () => Date;
  readonly #snapshot: ToolOutputReductionSnapshot = {
    examinedCalls: 0,
    reducedCalls: 0,
    originalBytes: 0,
    contextBytes: 0,
  };

  constructor(options: ToolOutputReductionExtensionOptions) {
    this.#policy = { ...options.policy };
    this.#artifactsDir = options.artifactsDir;
    this.#now = options.now ?? (() => new Date());
  }

  get snapshot(): ToolOutputReductionSnapshot {
    return structuredClone(this.#snapshot);
  }

  async handle(
    event: ToolResultEvent,
  ): Promise<{ content: ToolResultEvent["content"] } | undefined> {
    if (event.toolName !== "bash" || !this.#policy.enabled) return undefined;
    this.#snapshot.examinedCalls += 1;

    const text = event.content
      .map((part) => part.type === "text" ? part.text : "")
      .filter(Boolean)
      .join("\n");
    if (!text) return undefined;

    const command = typeof event.input.command === "string" ? event.input.command : "";
    const reduction = reduceToolOutput(text, this.#policy, command, {
      exitCode: event.isError ? 1 : 0,
    });
    if (!reduction) return undefined;

    try {
      const timestamp = this.#now();
      const evidencePath = await persistEvidenceSnapshot(
        this.#artifactsDir,
        event.toolCallId,
        timestamp,
        text,
      );
      const reducedText = formatReducedOutput(reduction, evidencePath);
      const contextBytes = Buffer.byteLength(reducedText, "utf8");

      this.#snapshot.reducedCalls += 1;
      this.#snapshot.originalBytes += reduction.originalBytes;
      this.#snapshot.contextBytes += contextBytes;
      this.#snapshot.lastReduction = {
        toolCallId: event.toolCallId,
        command,
        originalBytes: reduction.originalBytes,
        contextBytes,
        evidencePath,
        timestamp: timestamp.toISOString(),
      };
      delete this.#snapshot.lastError;

      const nonText = event.content.filter((part) => part.type !== "text");
      return {
        content: [{ type: "text", text: reducedText }, ...nonText],
      };
    } catch (error) {
      // Evidence is the recovery path. If it cannot be written, fail open and
      // leave the original result untouched.
      this.#snapshot.lastError = errorMessage(error);
      return undefined;
    }
  }

  formatStatus(): string {
    const last = this.#snapshot.lastReduction;
    return [
      "ATEVA tool output compression",
      "Enabled: " + (this.#policy.enabled ? "yes" : "no"),
      "Threshold: " + formatBytes(this.#policy.thresholdBytes),
      "Target: " + formatBytes(this.#policy.targetBytes),
      "Reduced calls: " + this.#snapshot.reducedCalls + "/" + this.#snapshot.examinedCalls,
      "Saved context: " + formatBytes(
        Math.max(0, this.#snapshot.originalBytes - this.#snapshot.contextBytes),
      ),
      "Last evidence: " + (last?.evidencePath ?? "none"),
      "Last error: " + (this.#snapshot.lastError ?? "none"),
    ].join("\n");
  }
}

export function createToolOutputReductionExtension(
  options: ToolOutputReductionExtensionOptions,
): InlineExtension {
  const controller = new ToolOutputReductionController(options);
  return {
    name: "ateva-tool-output-compression",
    factory: (pi) => {
      pi.on("tool_result", async (event) => controller.handle(event));
      pi.registerCommand("context-output", {
        description: "Show deterministic tool output compression diagnostics",
        handler: async (_args, context) => {
          context.ui.notify(
            controller.formatStatus(),
            controller.snapshot.lastError ? "warning" : "info",
          );
        },
      });
    },
  };
}

function selectLines(
  lines: readonly string[],
  diagnosticIndices: readonly number[],
  byteBudget: number,
): Map<number, string> {
  const selected = new Map<number, string>();
  let estimatedBytes = 0;
  const add = (index: number): void => {
    if (index < 0 || index >= lines.length || selected.has(index)) return;
    const available = byteBudget - estimatedBytes - 40;
    if (available < 64) return;
    const line = truncateUtf8(
      lines[index] ?? "",
      Math.min(MAX_CONTEXT_LINE_BYTES, available),
    );
    const cost = Buffer.byteLength(line, "utf8") + 40;
    if (estimatedBytes + cost > byteBudget) return;
    selected.set(index, line);
    estimatedBytes += cost;
  };

  // Reserve a small boundary sample first. Diagnostics and summaries then
  // outrank ordinary beginning/end lines when the byte budget is tight.
  for (
    let index = lines.length - 1;
    index >= Math.max(0, lines.length - 2);
    index -= 1
  ) {
    add(index);
  }
  for (let index = 0; index < Math.min(2, lines.length); index += 1) add(index);

  for (const index of outsideIn(diagnosticIndices)) add(index);
  for (const index of outsideIn(diagnosticIndices)) {
    add(index - 1);
    add(index + 1);
    add(index - 2);
    add(index + 2);
  }

  for (let offset = 2; offset < 48; offset += 1) {
    add(lines.length - 1 - offset);
    if (offset < 32) add(offset);
  }

  const sampleCount = Math.min(32, lines.length);
  for (let sample = 1; sample < sampleCount - 1; sample += 1) {
    add(Math.round((sample * (lines.length - 1)) / (sampleCount - 1)));
  }
  return selected;
}

function renderSelectedLines(
  totalLines: number,
  selected: ReadonlyMap<number, string>,
): string {
  const ordered = [...selected.entries()].sort(([left], [right]) => left - right);
  const output: string[] = [];
  let previous = -1;
  for (const [index, line] of ordered) {
    const omitted = index - previous - 1;
    if (omitted > 0) {
      output.push(
        "[... " + omitted + " line" + (omitted === 1 ? "" : "s") + " omitted ...]",
      );
    }
    output.push(line);
    previous = index;
  }
  const omittedAtEnd = totalLines - previous - 1;
  if (omittedAtEnd > 0) {
    output.push(
      "[... " + omittedAtEnd + " line" +
      (omittedAtEnd === 1 ? "" : "s") + " omitted ...]",
    );
  }
  return output.join("\n");
}

function outsideIn(values: readonly number[]): number[] {
  const result: number[] = [];
  let left = 0;
  let right = values.length - 1;
  while (left <= right) {
    const first = values[left];
    if (first !== undefined) result.push(first);
    if (right !== left) {
      const last = values[right];
      if (last !== undefined) result.push(last);
    }
    left += 1;
    right -= 1;
  }
  return result;
}

async function persistEvidenceSnapshot(
  artifactsDir: string,
  toolCallId: string,
  timestamp: Date,
  text: string,
): Promise<string> {
  const date = timestamp.toISOString().slice(0, 10);
  const directory = join(artifactsDir, "tool-output", date);
  await mkdir(directory, { recursive: true });
  const safeCallId = toolCallId
    .replace(/[^A-Za-z0-9_-]/gu, "-")
    .slice(0, 48) || "tool";
  const time = timestamp.toISOString().replace(/[:.]/gu, "-");
  const path = join(
    directory,
    time + "-" + safeCallId + "-" + randomUUID().slice(0, 8) + ".log",
  );
  await writeFile(path, text, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  return path;
}

function formatReducedOutput(
  reduction: ReducedToolOutput,
  evidencePath: string,
): string {
  return [
    "[ATEVA context: bash output reduced deterministically]",
    "Reducer: " + reduction.reducer + ".",
    "Stages: " + (reduction.stagesApplied.join(", ") || "none") + ".",
    "Original: " + reduction.originalLines + " lines, " +
      formatBytes(reduction.originalBytes) + "; selected " +
      reduction.selectedLines + " lines (" + reduction.diagnosticLines +
      " diagnostic/summary matches).",
    "Preserved: command-specific diagnostics and summaries; oversized results also retain boundaries and distributed samples.",
    "Evidence snapshot (exact pre-reduction tool result): " + evidencePath,
    "",
    reduction.body,
  ].join("\n");
}

function normalizeLines(value: string): string[] {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").split("\n");
}
function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const suffix = "... [line truncated; see evidence]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) return suffix.slice(0, maxBytes);
  const buffer = Buffer.from(value, "utf8");
  let end = maxBytes - suffixBytes;
  while (end > 0 && (buffer[end] ?? 0) >> 6 === 2) end -= 1;
  return buffer.subarray(0, end).toString("utf8") + suffix;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return bytes + " B";
  if (bytes < 1_024 * 1_024) return (bytes / 1_024).toFixed(1) + " KiB";
  return (bytes / (1_024 * 1_024)).toFixed(1) + " MiB";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
