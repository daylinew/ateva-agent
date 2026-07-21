import { readFile } from "node:fs/promises";

import type { ToolExecutionDecision } from "../config/types.js";
import { parseShellCommandChain, type ShellCommandSegment } from "./shell-parser.js";

export type ToolPolicyMode = "additive" | "replace";

export interface ToolPolicyRule {
  id: string;
  decision: ToolExecutionDecision;
  tools?: string[];
  commands?: string[];
  reason?: string;
}

export interface ToolPolicyDocument {
  version: 1;
  mode: ToolPolicyMode;
  defaultDecision?: ToolExecutionDecision;
  rules: ToolPolicyRule[];
}

export interface ToolPolicyInput {
  toolName: string;
  command?: string;
  input?: unknown;
}

export interface ToolPolicyEvaluation {
  decision: ToolExecutionDecision;
  toolName: string;
  canonicalToolName: string;
  ruleId?: string;
  reason: string;
}

export interface ShellPolicySegmentEvaluation {
  segment: ShellCommandSegment;
  evaluation: ToolPolicyEvaluation;
}

export interface ShellPolicyEvaluation {
  decision: ToolExecutionDecision;
  segments: ShellPolicySegmentEvaluation[];
  blocking?: ShellPolicySegmentEvaluation;
}
export interface ToolPolicySnapshot {
  sourceFile?: string;
  loadedFromFile: boolean;
  mode: ToolPolicyMode;
  defaultDecision: ToolExecutionDecision;
  ruleCount: number;
}

interface CompiledRule extends ToolPolicyRule {
  toolMatchers?: RegExp[];
  commandMatchers?: RegExp[];
}

export class ToolPolicyEngine {
  readonly snapshot: ToolPolicySnapshot;
  readonly #mode: ToolPolicyMode;
  readonly #defaultDecision: ToolExecutionDecision;
  readonly #legacyShellDecision: ToolExecutionDecision;
  readonly #rules: CompiledRule[];

  constructor(
    document: ToolPolicyDocument,
    options: {
      legacyShellDecision?: ToolExecutionDecision;
      sourceFile?: string;
      loadedFromFile?: boolean;
    } = {},
  ) {
    this.#mode = document.mode;
    this.#legacyShellDecision = options.legacyShellDecision ?? "allow";
    this.#defaultDecision = document.defaultDecision ??
      (document.mode === "replace" ? "deny" : "allow");
    this.#rules = document.rules.map((rule) => ({
      ...rule,
      ...(rule.tools ? { toolMatchers: rule.tools.map((glob) => compileGlob(glob, true)) } : {}),
      ...(rule.commands ? { commandMatchers: rule.commands.map((glob) => compileGlob(glob, false)) } : {}),
    }));
    this.snapshot = {
      ...(options.sourceFile ? { sourceFile: options.sourceFile } : {}),
      loadedFromFile: options.loadedFromFile ?? false,
      mode: this.#mode,
      defaultDecision: this.#defaultDecision,
      ruleCount: this.#rules.length,
    };
  }

  evaluate(input: ToolPolicyInput): ToolPolicyEvaluation {
    const canonicalToolName = canonicalizeToolName(input.toolName);
    for (const rule of this.#rules) {
      if (!matchesRule(rule, input, canonicalToolName)) continue;
      return {
        decision: rule.decision,
        toolName: input.toolName,
        canonicalToolName,
        ruleId: rule.id,
        reason: rule.reason ?? `Tool policy rule '${rule.id}' returned ${rule.decision}.`,
      };
    }

    const decision = this.#mode === "additive" && canonicalToolName === "shell"
      ? this.#legacyShellDecision
      : this.#defaultDecision;
    return {
      decision,
      toolName: input.toolName,
      canonicalToolName,
      reason: this.#mode === "additive" && canonicalToolName === "shell"
        ? decision === "deny"
          ? "ATEVA shell policy denied command execution."
          : `Legacy shellCommandPolicy returned ${decision}.`
        : `Tool policy default returned ${decision}.`,
    };
  }
  evaluateShellCommand(toolName: string, command: string, input?: unknown): ShellPolicyEvaluation {
    const parsed = parseShellCommandChain(command);
    const segments = (parsed.length > 0 ? parsed : [{
      command,
      operator: "start" as const,
      start: 0,
      end: command.length,
      depth: 0,
    }]).map((segment) => ({
      segment,
      evaluation: this.evaluate({ toolName, command: segment.command, input }),
    }));
    const blocking = segments.find(({ evaluation }) => evaluation.decision === "deny")
      ?? segments.find(({ evaluation }) => evaluation.decision === "ask");
    return {
      decision: blocking?.evaluation.decision ?? "allow",
      segments,
      ...(blocking ? { blocking } : {}),
    };
  }}

export async function loadToolPolicy(
  file: string,
  options: { legacyShellDecision?: ToolExecutionDecision } = {},
): Promise<ToolPolicyEngine> {
  try {
    const content = await readFile(file, "utf8");
    const document = parseToolPolicyDocument(JSON.parse(content) as unknown);
    return new ToolPolicyEngine(document, {
      ...options,
      sourceFile: file,
      loadedFromFile: true,
    });
  } catch (error) {
    if (isNotFound(error)) {
      return new ToolPolicyEngine(defaultDocument(), { ...options, sourceFile: file });
    }
    throw new Error(`Invalid ATEVA tool policy '${file}': ${errorMessage(error)}`, { cause: error });
  }
}

export function parseToolPolicyDocument(value: unknown): ToolPolicyDocument {
  if (!isRecord(value)) throw new Error("policy must be a JSON object");
  assertKnownKeys(value, ["version", "mode", "defaultDecision", "rules"], "policy");
  if (value.version !== 1) throw new Error("policy.version must be 1");
  const mode = value.mode ?? "additive";
  if (mode !== "additive" && mode !== "replace") {
    throw new Error("policy.mode must be additive or replace");
  }
  const defaultDecision = value.defaultDecision === undefined
    ? undefined
    : parseDecision(value.defaultDecision, "policy.defaultDecision");
  const rulesValue = value.rules ?? [];
  if (!Array.isArray(rulesValue)) throw new Error("policy.rules must be an array");
  if (rulesValue.length > 256) throw new Error("policy.rules cannot contain more than 256 rules");
  const ids = new Set<string>();
  const rules = rulesValue.map((entry, index) => {
    const path = `policy.rules[${index}]`;
    if (!isRecord(entry)) throw new Error(`${path} must be an object`);
    assertKnownKeys(entry, ["id", "decision", "tools", "commands", "reason"], path);
    const id = parseNonEmptyString(entry.id, `${path}.id`, 128);
    if (ids.has(id)) throw new Error(`duplicate policy rule id '${id}'`);
    ids.add(id);
    const tools = parseGlobList(entry.tools, `${path}.tools`);
    const commands = parseGlobList(entry.commands, `${path}.commands`);
    const reason = entry.reason === undefined
      ? undefined
      : parseNonEmptyString(entry.reason, `${path}.reason`, 512);
    return {
      id,
      decision: parseDecision(entry.decision, `${path}.decision`),
      ...(tools ? { tools } : {}),
      ...(commands ? { commands } : {}),
      ...(reason ? { reason } : {}),
    };
  });
  return {
    version: 1,
    mode,
    ...(defaultDecision ? { defaultDecision } : {}),
    rules,
  };
}

export function canonicalizeToolName(name: string): string {
  const normalized = name.trim().toLowerCase();
  if (normalized === "bash" || normalized === "ateva_shell" || normalized === "user_bash") return "shell";
  for (const candidate of ["read", "grep", "find", "ls"]) {
    if (normalized === candidate || normalized === `ateva_${candidate}`) return candidate;
  }
  return normalized;
}

function matchesRule(
  rule: CompiledRule,
  input: ToolPolicyInput,
  canonicalToolName: string,
): boolean {
  if (rule.toolMatchers && !rule.toolMatchers.some((matcher) =>
    matcher.test(input.toolName) || matcher.test(canonicalToolName)
  )) return false;
  if (rule.commandMatchers) {
    if (input.command === undefined) return false;
    const command = input.command;
    if (!rule.commandMatchers.some((matcher) => matcher.test(command))) return false;
  }
  return true;
}

function defaultDocument(): ToolPolicyDocument {
  return { version: 1, mode: "additive", rules: [] };
}

function parseDecision(value: unknown, path: string): ToolExecutionDecision {
  if (value !== "allow" && value !== "ask" && value !== "deny") {
    throw new Error(`${path} must be allow, ask, or deny`);
  }
  return value;
}

function parseGlobList(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new Error(`${path} must be an array of 1-64 glob strings`);
  }
  return value.map((entry, index) => parseNonEmptyString(entry, `${path}[${index}]`, 512));
}

function parseNonEmptyString(value: unknown, path: string, maxLength: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`${path} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value.trim();
}

function compileGlob(glob: string, ignoreCase: boolean): RegExp {
  const escaped = glob.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("\\?", ".");
  return new RegExp(`^${escaped}$`, ignoreCase ? "iu" : "u");
}

function assertKnownKeys(value: Record<string, unknown>, keys: string[], path: string): void {
  const known = new Set(keys);
  const unknown = Object.keys(value).find((key) => !known.has(key));
  if (unknown) throw new Error(`${path} contains unknown property '${unknown}'`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
