import type { AtevaSessionEvent } from "../runtime/events.js";

export type SubagentMode = "single" | "parallel" | "chain";
export type SubagentStatus = "succeeded" | "failed" | "aborted" | "timed_out";

export type SubagentContextReferenceKind = "file" | "symbol" | "workflow-output" | "note";

export interface SubagentTaskScope {
  readonly paths?: readonly string[];
  readonly symbols?: readonly string[];
}

export interface SubagentContextReference {
  readonly kind: SubagentContextReferenceKind;
  readonly value: string;
}

export interface SubagentTaskPacket {
  readonly objective: string;
  readonly scope?: SubagentTaskScope;
  readonly constraints?: readonly string[];
  readonly contextRefs?: readonly SubagentContextReference[];
  readonly acceptanceCriteria?: readonly string[];
}

export type SubagentJsonFieldType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

export interface SubagentJsonFieldContract {
  readonly type: SubagentJsonFieldType;
}

export type SubagentOutputContract =
  | { readonly format: "text" }
  | {
      readonly format: "json";
      readonly required?: readonly string[];
      readonly properties?: Readonly<Record<string, SubagentJsonFieldContract>>;
      readonly additionalProperties?: boolean;
    };

export type SubagentJsonValue =
  | null
  | boolean
  | number
  | string
  | SubagentJsonValue[]
  | { [key: string]: SubagentJsonValue };

export type SubagentJsonObject = { [key: string]: SubagentJsonValue };

export interface SubagentTask {
  agent: string;
  /** Compatibility shorthand. Exactly one of task and packet must be provided. */
  task?: string;
  packet?: SubagentTaskPacket;
  outputContract?: SubagentOutputContract;
  cwd?: string;
  timeoutMs?: number;
}

export interface ResolvedSubagentTask {
  readonly agent: string;
  readonly task: string;
  readonly packet: SubagentTaskPacket;
  readonly outputContract: SubagentOutputContract;
  readonly inputKind: "task" | "packet";
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface SubagentResult {
  index: number;
  agent: string;
  task: string;
  packet: SubagentTaskPacket;
  outputContract: SubagentOutputContract;
  status: SubagentStatus;
  output: string;
  structuredOutput?: SubagentJsonObject;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  sessionId?: string;
  error?: string;
}

export interface SubagentRunResult {
  mode: SubagentMode;
  results: SubagentResult[];
  output: string;
  succeeded: boolean;
}

export interface SubagentInvocationRequest extends SubagentTask {
  signal?: AbortSignal;
  onEvent?: (event: AtevaSessionEvent) => void;
}

export interface SubagentInvokeOptions extends ResolvedSubagentTask {
  signal?: AbortSignal;
  onEvent?: (event: AtevaSessionEvent) => void;
}

export interface SubagentInvocation {
  output: string;
  sessionId?: string;
}

export interface SubagentInvoker {
  invoke(options: SubagentInvokeOptions): Promise<SubagentInvocation>;
}

export type SubagentProgressEvent =
  | {
      type: "subagent.started";
      mode: SubagentMode;
      index: number;
      agent: string;
      task: string;
      packet: SubagentTaskPacket;
      outputContract: SubagentOutputContract;
    }
  | { type: "subagent.delta"; mode: SubagentMode; index: number; agent: string; text: string }
  | { type: "subagent.completed"; mode: SubagentMode; result: SubagentResult };

export interface SubagentRunOptions {
  signal?: AbortSignal;
  onProgress?: (event: SubagentProgressEvent) => void;
}

