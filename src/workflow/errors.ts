import type { ValidationIssue, WorkflowErrorData } from "./types.js";

export class WorkflowDefinitionError extends Error {
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[]) {
    super(
      `Invalid ATEVA Agent definition:\n${issues
        .map((issue) => `- ${issue.path}: ${issue.message}`)
        .join("\n")}`,
    );
    this.name = "WorkflowDefinitionError";
    this.issues = issues;
  }
}

export class WorkflowExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "WorkflowExecutionError";
    this.code = code;
    this.retryable = retryable;
  }

  toData(): WorkflowErrorData {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export class WorkflowCancelledError extends WorkflowExecutionError {
  constructor(message = "Workflow run was cancelled") {
    super("WORKFLOW_CANCELLED", message, false);
    this.name = "WorkflowCancelledError";
  }
}

export class WorkflowTimeoutError extends WorkflowExecutionError {
  constructor(message = "Workflow operation timed out") {
    super("WORKFLOW_TIMEOUT", message, false);
    this.name = "WorkflowTimeoutError";
  }
}

export class SiblingFailedError extends WorkflowExecutionError {
  constructor() {
    super("SIBLING_FAILED", "A parallel sibling failed", false);
    this.name = "SiblingFailedError";
  }
}

export function errorToData(error: unknown): WorkflowErrorData {
  if (error instanceof WorkflowExecutionError) {
    return error.toData();
  }

  if (error instanceof Error) {
    const retryable =
      "retryable" in error && typeof error.retryable === "boolean"
        ? error.retryable
        : false;
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : "EXECUTOR_ERROR";
    return { code, message: error.message, retryable };
  }

  return {
    code: "EXECUTOR_ERROR",
    message: typeof error === "string" ? error : "Unknown executor error",
    retryable: false,
  };
}

