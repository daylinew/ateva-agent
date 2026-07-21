import {
  ATEVA_WORKFLOW_API_VERSION,
  type InputDefinition,
  type JsonValue,
  type RoleDefinition,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowNode,
} from "./types.js";
import { parseTemplateReferences } from "./template.js";

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const RESERVED_INPUT_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

export interface WorkflowValidationOptions {
  roleExists?: (roleId: string) => boolean;
  maxSteps?: number;
  maxDepth?: number;
}

export function validateWorkflowDefinition(
  value: unknown,
  options: WorkflowValidationOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isRecord(value)) {
    return [issue("DEFINITION_TYPE", "$", "Workflow definition must be an object")];
  }

  validateHeader(value, "Workflow", issues);
  validateMetadata(value.metadata, "$.metadata", issues);

  if (!isRecord(value.spec)) {
    issues.push(issue("SPEC_REQUIRED", "$.spec", "spec must be an object"));
    return issues;
  }

  const inputNames = new Set<string>();
  if (value.spec.inputs !== undefined) {
    if (!isRecord(value.spec.inputs)) {
      issues.push(issue("INPUTS_TYPE", "$.spec.inputs", "inputs must be an object"));
    } else {
      for (const [name, definition] of Object.entries(value.spec.inputs)) {
        if (!ID_PATTERN.test(name) || RESERVED_INPUT_NAMES.has(name)) {
          issues.push(
            issue(
              "INPUT_NAME",
              `$.spec.inputs.${name}`,
              "input name must start with a letter, contain only letters, digits, _ or -, and not be reserved",
            ),
          );
        } else {
          inputNames.add(name);
        }
        validateInputDefinition(definition, `$.spec.inputs.${name}`, issues);
      }
    }
  }

  if (value.spec.timeoutMs !== undefined) {
    validatePositiveInteger(value.spec.timeoutMs, "$.spec.timeoutMs", issues);
  }

  if (!isRecord(value.spec.root)) {
    issues.push(issue("ROOT_REQUIRED", "$.spec.root", "root must be a workflow step"));
    return issues;
  }

  const ids = new Set<string>();
  const seenNodes = new WeakMap<object, string>();
  const activeNodes = new WeakSet<object>();
  let stepCount = 0;
  let stepLimitReported = false;
  const maxSteps = normalizeTraversalLimit(options.maxSteps, 64);
  const maxDepth = normalizeTraversalLimit(options.maxDepth, 8);

  const visit = (
    node: unknown,
    path: string,
    depth: number,
    available: ReadonlySet<string>,
  ): Set<string> => {
    if (!isRecord(node)) {
      issues.push(issue("STEP_TYPE", path, "step must be an object"));
      return new Set(available);
    }

    const firstPath = seenNodes.get(node);
    if (firstPath !== undefined) {
      const cyclic = activeNodes.has(node);
      issues.push(
        issue(
          cyclic ? "STEP_CYCLE" : "STEP_ALIAS",
          path,
          cyclic
            ? `workflow step creates a cycle to '${firstPath}'`
            : `workflow step reuses the object from '${firstPath}'`,
        ),
      );
      return new Set(available);
    }

    if (stepCount >= maxSteps) {
      if (!stepLimitReported) {
        issues.push(
          issue("STEP_LIMIT", path, `workflow may contain at most ${maxSteps} steps`),
        );
        stepLimitReported = true;
      }
      return new Set(available);
    }

    stepCount += 1;
    seenNodes.set(node, path);
    if (depth > maxDepth) {
      issues.push(
        issue("DEPTH_LIMIT", path, `workflow nesting may not exceed ${maxDepth}`),
      );
      return new Set(available);
    }

    activeNodes.add(node);
    try {
      const id = typeof node.id === "string" ? node.id : undefined;
      if (id === undefined || !ID_PATTERN.test(id)) {
        issues.push(
          issue(
            "STEP_ID",
            `${path}.id`,
            "step id must start with a letter and contain only letters, digits, _ or -",
          ),
        );
      } else if (ids.has(id)) {
        issues.push(issue("STEP_ID_DUPLICATE", `${path}.id`, `duplicate step id '${id}'`));
      } else {
        ids.add(id);
      }

      if (node.label !== undefined && typeof node.label !== "string") {
        issues.push(issue("STEP_LABEL", `${path}.label`, "label must be a string"));
      }
      if (node.timeoutMs !== undefined) {
        validatePositiveInteger(node.timeoutMs, `${path}.timeoutMs`, issues);
      }

      const completed = new Set(available);
      if (node.type === "single") {
        validateSingle(node, path, available, inputNames, options, issues);
      } else if (node.type === "sequence") {
        if (!Array.isArray(node.steps) || node.steps.length === 0) {
          issues.push(
            issue("SEQUENCE_STEPS", `${path}.steps`, "sequence requires at least one step"),
          );
        } else {
          let sequenceAvailable = new Set(available);
          for (const [index, child] of node.steps.entries()) {
            sequenceAvailable = visit(
              child,
              `${path}.steps[${index}]`,
              depth + 1,
              sequenceAvailable,
            );
            if (stepLimitReported) break;
          }
          for (const completedId of sequenceAvailable) completed.add(completedId);
        }
        if (
          node.onStepFailure !== undefined &&
          node.onStepFailure !== "stop" &&
          node.onStepFailure !== "continue"
        ) {
          issues.push(
            issue(
              "SEQUENCE_FAILURE_POLICY",
              `${path}.onStepFailure`,
              "must be 'stop' or 'continue'",
            ),
          );
        }
      } else if (node.type === "parallel") {
        if (!Array.isArray(node.steps) || node.steps.length < 2) {
          issues.push(
            issue("PARALLEL_STEPS", `${path}.steps`, "parallel requires at least two steps"),
          );
        } else {
          for (const [index, child] of node.steps.entries()) {
            const childCompleted = visit(
              child,
              `${path}.steps[${index}]`,
              depth + 1,
              available,
            );
            for (const completedId of childCompleted) completed.add(completedId);
            if (stepLimitReported) break;
          }
        }
        if (node.concurrency !== undefined) {
          validatePositiveInteger(node.concurrency, `${path}.concurrency`, issues);
        }
        if (
          node.onStepFailure !== undefined &&
          node.onStepFailure !== "fail-fast" &&
          node.onStepFailure !== "wait-all"
        ) {
          issues.push(
            issue(
              "PARALLEL_FAILURE_POLICY",
              `${path}.onStepFailure`,
              "must be 'fail-fast' or 'wait-all'",
            ),
          );
        }
      } else {
        issues.push(
          issue("STEP_KIND", `${path}.type`, "type must be single, sequence, or parallel"),
        );
      }

      if (id !== undefined && ID_PATTERN.test(id)) completed.add(id);
      return completed;
    } finally {
      activeNodes.delete(node);
    }
  };

  visit(value.spec.root, "$.spec.root", 1, new Set());

  if (!isRecord(value.spec.result) || typeof value.spec.result.step !== "string") {
    issues.push(
      issue("RESULT_REQUIRED", "$.spec.result.step", "result.step must name a step"),
    );
  } else if (!ids.has(value.spec.result.step)) {
    issues.push(
      issue(
        "RESULT_UNKNOWN_STEP",
        "$.spec.result.step",
        `unknown result step '${value.spec.result.step}'`,
      ),
    );
  }

  return deduplicateIssues(issues);
}

export function validateRoleDefinition(value: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isRecord(value)) {
    return [issue("DEFINITION_TYPE", "$", "Role definition must be an object")];
  }
  validateHeader(value, "AgentRole", issues);
  validateMetadata(value.metadata, "$.metadata", issues);
  if (!isRecord(value.spec)) {
    issues.push(issue("SPEC_REQUIRED", "$.spec", "spec must be an object"));
    return issues;
  }
  requiredString(value.spec.description, "$.spec.description", issues);
  requiredString(value.spec.instructions, "$.spec.instructions", issues);
  validateStringArray(value.spec.tools, "$.spec.tools", issues, true);
  if (value.spec.skills !== undefined) {
    validateStringArray(value.spec.skills, "$.spec.skills", issues, false);
  }
  if (value.spec.defaultTimeoutMs !== undefined) {
    validatePositiveInteger(
      value.spec.defaultTimeoutMs,
      "$.spec.defaultTimeoutMs",
      issues,
    );
  }
  if (value.spec.model !== undefined) {
    if (!isRecord(value.spec.model)) {
      issues.push(issue("MODEL_TYPE", "$.spec.model", "model must be an object"));
    } else {
      requiredString(value.spec.model.provider, "$.spec.model.provider", issues);
      requiredString(value.spec.model.name, "$.spec.model.name", issues);
      if (
        value.spec.model.thinking !== undefined &&
        !["off", "low", "medium", "high"].includes(String(value.spec.model.thinking))
      ) {
        issues.push(
          issue(
            "MODEL_THINKING",
            "$.spec.model.thinking",
            "thinking must be off, low, medium, or high",
          ),
        );
      }
    }
  }
  return deduplicateIssues(issues);
}

function validateSingle(
  node: Record<string, unknown>,
  path: string,
  available: ReadonlySet<string>,
  inputNames: ReadonlySet<string>,
  options: WorkflowValidationOptions,
  issues: ValidationIssue[],
): void {
  if (typeof node.role !== "string" || node.role.length === 0) {
    issues.push(issue("ROLE_REQUIRED", `${path}.role`, "role must be a non-empty string"));
  } else if (options.roleExists !== undefined && !options.roleExists(node.role)) {
    issues.push(issue("ROLE_UNKNOWN", `${path}.role`, `unknown role '${node.role}'`));
  }
  if (typeof node.task !== "string" || node.task.length === 0) {
    issues.push(issue("TASK_REQUIRED", `${path}.task`, "task must be a non-empty string"));
  } else {
    try {
      for (const reference of parseTemplateReferences(node.task)) {
        if (reference.kind === "input" && !inputNames.has(reference.name)) {
          issues.push(
            issue(
              "TEMPLATE_INPUT_UNKNOWN",
              `${path}.task`,
              `unknown input '${reference.name}'`,
            ),
          );
        }
        if (reference.kind === "step" && !available.has(reference.stepId)) {
          issues.push(
            issue(
              "TEMPLATE_STEP_UNAVAILABLE",
              `${path}.task`,
              `step '${reference.stepId}' is not guaranteed to be complete here`,
            ),
          );
        }
      }
    } catch (error) {
      issues.push(
        issue(
          "TEMPLATE_REFERENCE_INVALID",
          `${path}.task`,
          error instanceof Error ? error.message : "invalid template reference",
        ),
      );
    }
  }

  if (node.retry !== undefined) {
    if (!isRecord(node.retry)) {
      issues.push(issue("RETRY_TYPE", `${path}.retry`, "retry must be an object"));
    } else {
      if (
        !Number.isInteger(node.retry.maxAttempts) ||
        Number(node.retry.maxAttempts) < 1 ||
        Number(node.retry.maxAttempts) > 3
      ) {
        issues.push(
          issue(
            "RETRY_ATTEMPTS",
            `${path}.retry.maxAttempts`,
            "maxAttempts must be an integer from 1 to 3",
          ),
        );
      }
      if (
        node.retry.backoff !== undefined &&
        node.retry.backoff !== "fixed" &&
        node.retry.backoff !== "exponential"
      ) {
        issues.push(
          issue("RETRY_BACKOFF", `${path}.retry.backoff`, "invalid retry backoff"),
        );
      }
      for (const field of ["delayMs", "maxDelayMs"] as const) {
        if (node.retry[field] !== undefined) {
          validateNonNegativeInteger(
            node.retry[field],
            `${path}.retry.${field}`,
            issues,
          );
        }
      }
      if (node.retry.on !== undefined) {
        if (
          !Array.isArray(node.retry.on) ||
          node.retry.on.some(
            (entry) => entry !== "retryable-error" && entry !== "timeout",
          )
        ) {
          issues.push(
            issue(
              "RETRY_CONDITION",
              `${path}.retry.on`,
              "retry.on may contain retryable-error and timeout",
            ),
          );
        }
      }
    }
  }

  if (node.output !== undefined) {
    if (!isRecord(node.output)) {
      issues.push(issue("OUTPUT_TYPE", `${path}.output`, "output must be an object"));
    } else {
      if (
        node.output.format !== undefined &&
        node.output.format !== "text" &&
        node.output.format !== "json"
      ) {
        issues.push(
          issue("OUTPUT_FORMAT", `${path}.output.format`, "format must be text or json"),
        );
      }
      if (node.output.persist !== undefined && typeof node.output.persist !== "boolean") {
        issues.push(
          issue("OUTPUT_PERSIST", `${path}.output.persist`, "persist must be boolean"),
        );
      }
      if (node.output.maxBytes !== undefined) {
        validatePositiveInteger(node.output.maxBytes, `${path}.output.maxBytes`, issues);
      }
    }
  }
}

function validateInputDefinition(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!isRecord(value)) {
    issues.push(issue("INPUT_TYPE", path, "input definition must be an object"));
    return;
  }
  if (!["string", "number", "boolean", "json"].includes(String(value.type))) {
    issues.push(
      issue("INPUT_VALUE_TYPE", `${path}.type`, "type must be string, number, boolean, or json"),
    );
  }
  if (value.required !== undefined && typeof value.required !== "boolean") {
    issues.push(issue("INPUT_REQUIRED", `${path}.required`, "required must be boolean"));
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    issues.push(
      issue("INPUT_DESCRIPTION", `${path}.description`, "description must be a string"),
    );
  }
  if (value.default !== undefined && isValidInputType(value as unknown as InputDefinition, value.default) === false) {
    issues.push(issue("INPUT_DEFAULT", `${path}.default`, "default does not match input type"));
  }
}

export function isValidInputType(definition: InputDefinition, value: unknown): value is JsonValue {
  if (definition.type === "json") return isJsonValue(value);
  return typeof value === definition.type;
}

function isJsonValue(value: unknown): value is JsonValue {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean" ||
      (typeof current === "number" && Number.isFinite(current))
    ) {
      continue;
    }
    if (!Array.isArray(current) && !isRecord(current)) return false;
    if (seen.has(current)) return false;
    seen.add(current);
    const children = Array.isArray(current) ? current : Object.values(current);
    for (const child of children) pending.push(child);
  }

  return true;
}

function normalizeTraversalLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : fallback;
}

function validateHeader(
  value: Record<string, unknown>,
  kind: "Workflow" | "AgentRole",
  issues: ValidationIssue[],
): void {
  if (value.apiVersion !== ATEVA_WORKFLOW_API_VERSION) {
    issues.push(
      issue(
        "API_VERSION",
        "$.apiVersion",
        `apiVersion must be '${ATEVA_WORKFLOW_API_VERSION}'`,
      ),
    );
  }
  if (value.kind !== kind) {
    issues.push(issue("KIND", "$.kind", `kind must be '${kind}'`));
  }
}

function validateMetadata(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isRecord(value)) {
    issues.push(issue("METADATA_REQUIRED", path, "metadata must be an object"));
    return;
  }
  requiredString(value.name, `${path}.name`, issues);
  if (typeof value.name === "string" && !ID_PATTERN.test(value.name)) {
    issues.push(issue("METADATA_NAME", `${path}.name`, "name must be a valid identifier"));
  }
  requiredString(value.displayName, `${path}.displayName`, issues);
  requiredString(value.version, `${path}.version`, issues);
  if (typeof value.version === "string" && !VERSION_PATTERN.test(value.version)) {
    issues.push(issue("METADATA_VERSION", `${path}.version`, "version must be semantic version"));
  }
}

function validateStringArray(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  required: boolean,
): void {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    issues.push(issue("STRING_ARRAY", path, `${path} must be an array of strings`));
    return;
  }
  if (required && value.length === 0) {
    issues.push(issue("STRING_ARRAY_EMPTY", path, `${path} may not be empty`));
  }
}

function requiredString(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(issue("STRING_REQUIRED", path, `${path} must be a non-empty string`));
  }
}

function validatePositiveInteger(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!Number.isInteger(value) || Number(value) <= 0) {
    issues.push(issue("POSITIVE_INTEGER", path, `${path} must be a positive integer`));
  }
}

function validateNonNegativeInteger(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
): void {
  if (!Number.isInteger(value) || Number(value) < 0) {
    issues.push(issue("NON_NEGATIVE_INTEGER", path, `${path} must be a non-negative integer`));
  }
}

function issue(code: string, path: string, message: string): ValidationIssue {
  return { code, path, message };
}

function deduplicateIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return issues.filter(
    (current, index) =>
      issues.findIndex(
        (candidate) =>
          candidate.code === current.code &&
          candidate.path === current.path &&
          candidate.message === current.message,
      ) === index,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The cast is safe only after validateWorkflowDefinition returns no issues. */
export function asWorkflowDefinition(value: unknown): WorkflowDefinition {
  return value as WorkflowDefinition;
}

/** The cast is safe only after validateRoleDefinition returns no issues. */
export function asRoleDefinition(value: unknown): RoleDefinition {
  return value as RoleDefinition;
}

// Exported for callers that need to inspect a node after validation.
export function asWorkflowNode(value: unknown): WorkflowNode {
  return value as WorkflowNode;
}

