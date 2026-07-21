export const ATEVA_WORKFLOW_API_VERSION = "ateva-agent/v1" as const;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface DefinitionMetadata {
  name: string;
  displayName: string;
  version: string;
}

export interface RoleDefinition {
  apiVersion: typeof ATEVA_WORKFLOW_API_VERSION;
  kind: "AgentRole";
  metadata: DefinitionMetadata;
  spec: {
    description: string;
    instructions: string;
    tools: string[];
    skills?: string[];
    model?: {
      provider: string;
      name: string;
      thinking?: "off" | "low" | "medium" | "high";
    };
    defaultTimeoutMs?: number;
  };
}

export interface InputDefinition {
  type: "string" | "number" | "boolean" | "json";
  required?: boolean;
  default?: JsonValue;
  description?: string;
}

export interface RetryPolicy {
  /** Includes the first attempt. */
  maxAttempts: number;
  backoff?: "fixed" | "exponential";
  delayMs?: number;
  maxDelayMs?: number;
  on?: Array<"retryable-error" | "timeout">;
}

export interface OutputPolicy {
  format?: "text" | "json";
  persist?: boolean;
  maxBytes?: number;
}

interface BaseStep {
  id: string;
  label?: string;
  timeoutMs?: number;
}

export interface SingleStep extends BaseStep {
  type: "single";
  role: string;
  task: string;
  retry?: RetryPolicy;
  output?: OutputPolicy;
}

export interface SequenceStep extends BaseStep {
  type: "sequence";
  steps: WorkflowNode[];
  onStepFailure?: "stop" | "continue";
}

export interface ParallelStep extends BaseStep {
  type: "parallel";
  steps: WorkflowNode[];
  concurrency?: number;
  onStepFailure?: "fail-fast" | "wait-all";
}

export type WorkflowNode = SingleStep | SequenceStep | ParallelStep;

export interface WorkflowDefinition {
  apiVersion: typeof ATEVA_WORKFLOW_API_VERSION;
  kind: "Workflow";
  metadata: DefinitionMetadata;
  spec: {
    inputs?: Record<string, InputDefinition>;
    timeoutMs?: number;
    root: WorkflowNode;
    result: { step: string };
  };
}

export type EvidenceReference =
  | {
      kind: "file";
      path: string;
      startLine?: number;
      endLine?: number;
      revision?: string;
    }
  | { kind: "url"; url: string; title?: string }
  | {
      kind: "artifact";
      uri: string;
      mediaType: string;
      sha256: string;
      sizeBytes: number;
    };

export interface StepOutputReference {
  runId: string;
  stepId: string;
  uri: string;
}

export interface StepOutput {
  format: "text" | "json";
  value: string | JsonValue;
  uri: string;
  evidence: EvidenceReference[];
  consumedOutputs: StepOutputReference[];
}

export type TerminalStatus =
  | "succeeded"
  | "partial"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface WorkflowErrorData {
  code: string;
  message: string;
  retryable: boolean;
}

export interface StepResult {
  stepId: string;
  type: WorkflowNode["type"];
  status: TerminalStatus | "skipped";
  roleId?: string;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  output?: StepOutput;
  error?: WorkflowErrorData;
}

export interface WorkflowRunResult {
  runId: string;
  workflowName: string;
  status: TerminalStatus;
  output?: StepOutput;
  steps: Record<string, StepResult>;
  startedAt: string;
  finishedAt: string;
}

export interface WorkflowRunSnapshot {
  runId: string;
  workflowName: string;
  status: "running" | TerminalStatus;
  steps: Record<string, StepResult>;
  startedAt: string;
  finishedAt?: string;
}

export interface ExecutorProgressEvent {
  type: string;
  data?: JsonValue;
}

export interface AgentExecutionRequest {
  runId: string;
  stepId: string;
  attempt: number;
  cwd: string;
  role: RoleDefinition;
  renderedTask: string;
  consumedOutputs: StepOutput[];
}

export interface AgentExecutionResult {
  format: "text" | "json";
  value: string | JsonValue;
  evidence?: EvidenceReference[];
}

export interface AgentExecutionContext {
  signal: AbortSignal;
  emit(event: ExecutorProgressEvent): void;
}

export interface AgentExecutor {
  execute(
    request: AgentExecutionRequest,
    context: AgentExecutionContext,
  ): Promise<AgentExecutionResult>;
}

export interface RoleRegistry {
  get(roleId: string): RoleDefinition | undefined;
  has(roleId: string): boolean;
}

export type WorkflowEvent =
  | {
      type: "ateva.workflow.run.started";
      runId: string;
      workflowName: string;
    }
  | {
      type: "ateva.workflow.run.resumed";
      runId: string;
      workflowName: string;
      reusedStepIds: string[];
    }
  | {
      type: "ateva.workflow.step.queued";
      runId: string;
      stepId: string;
      stepType: WorkflowNode["type"];
    }
  | {
      type: "ateva.workflow.step.started";
      runId: string;
      stepId: string;
      attempt?: number;
    }
  | {
      type: "ateva.workflow.step.progress";
      runId: string;
      stepId: string;
      event: ExecutorProgressEvent;
    }
  | {
      type: "ateva.workflow.step.retrying";
      runId: string;
      stepId: string;
      nextAttempt: number;
      delayMs: number;
    }
  | {
      type: "ateva.workflow.step.completed";
      runId: string;
      step: StepResult;
    }
  | {
      type: "ateva.workflow.run.completed";
      result: WorkflowRunResult;
    };

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface WorkflowRunHandle {
  runId: string;
  result: Promise<WorkflowRunResult>;
  subscribe(listener: (event: WorkflowEvent) => void): () => void;
  cancel(reason?: string): boolean;
}
