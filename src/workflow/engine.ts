import { randomUUID } from "node:crypto";

import {
  SiblingFailedError,
  WorkflowCancelledError,
  WorkflowDefinitionError,
  WorkflowExecutionError,
  WorkflowTimeoutError,
  errorToData,
} from "./errors.js";
import { acquireSemaphores, Semaphore } from "./semaphore.js";
import { renderTemplate, stableStringify } from "./template.js";
import type { StoredWorkflowRun, WorkflowRunStoreWriter } from "./run-store.js";
import type {
  AgentExecutionResult,
  AgentExecutor,
  JsonValue,
  ParallelStep,
  RoleDefinition,
  RoleRegistry,
  SequenceStep,
  SingleStep,
  StepOutput,
  StepResult,
  TerminalStatus,
  ValidationIssue,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowNode,
  WorkflowRunHandle,
  WorkflowRunResult,
  WorkflowRunSnapshot,
} from "./types.js";
import { isValidInputType, validateWorkflowDefinition } from "./validation.js";

const DEFAULT_AGENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WORKFLOW_TIMEOUT_MS = 48 * 60 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 200 * 1024;

export interface AtevaWorkflowEngineOptions {
  executor: AgentExecutor;
  roles: RoleRegistry;
  maxConcurrentAgents?: number;
  defaultTimeoutMs?: number;
  defaultWorkflowTimeoutMs?: number;
  maxCompletedRuns?: number;
  now?: () => Date;
  createRunId?: () => string;
  runStore?: WorkflowRunStoreWriter;
}

export interface ResumeWorkflowRequest {
  confirmSideEffects: boolean;
}

export interface StartWorkflowRequest {
  cwd: string;
  inputs?: Record<string, JsonValue>;
}

interface ActiveRun {
  definition: WorkflowDefinition;
  cwd: string;
  inputs: Record<string, JsonValue>;
  roles: Map<string, RoleDefinition>;
  controller: AbortController;
  listeners: Set<(event: WorkflowEvent) => void>;
  stepResults: Map<string, StepResult>;
  snapshot: WorkflowRunSnapshot;
  settled: boolean;
  resumed: boolean;
}

interface ExecutionContext {
  run: ActiveRun;
  ancestorLimiters: readonly Semaphore[];
}

interface LinkedController {
  controller: AbortController;
  cleanup(): void;
}

export class AtevaWorkflowEngine {
  readonly #executor: AgentExecutor;
  readonly #roles: RoleRegistry;
  readonly #globalLimiter: Semaphore;
  readonly #defaultTimeoutMs: number;
  readonly #defaultWorkflowTimeoutMs: number;
  readonly #now: () => Date;
  readonly #createRunId: () => string;
  readonly #maxCompletedRuns: number;
  readonly #runStore: WorkflowRunStoreWriter | undefined;
  readonly #runs = new Map<string, ActiveRun>();
  readonly #completedRunIds: string[] = [];

  constructor(options: AtevaWorkflowEngineOptions) {
    this.#executor = options.executor;
    this.#roles = options.roles;
    this.#globalLimiter = new Semaphore(options.maxConcurrentAgents ?? 4);
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    this.#defaultWorkflowTimeoutMs =
      options.defaultWorkflowTimeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#createRunId = options.createRunId ?? randomUUID;
    this.#maxCompletedRuns = options.maxCompletedRuns ?? 100;
    this.#runStore = options.runStore;
    if (!Number.isInteger(this.#maxCompletedRuns) || this.#maxCompletedRuns < 0) {
      throw new RangeError("maxCompletedRuns must be a non-negative integer");
    }
  }

  validate(definition: WorkflowDefinition): ValidationIssue[] {
    return validateWorkflowDefinition(definition, {
      roleExists: (roleId) => this.#roles.has(roleId),
    });
  }

  start(
    definition: WorkflowDefinition,
    request: StartWorkflowRequest,
  ): WorkflowRunHandle {
    const definitionSnapshot = immutableClone(definition);
    const suppliedInputs = structuredClone(request.inputs ?? {});
    const issues = this.validate(definitionSnapshot);
    const preparedInputs = this.#prepareInputs(definitionSnapshot, suppliedInputs, issues);
    if (issues.length > 0) throw new WorkflowDefinitionError(issues);
    const inputs = immutableClone(preparedInputs);
    const roles = this.#snapshotRoles(definitionSnapshot);

    const runId = this.#createRunId();
    if (this.#runs.has(runId)) {
      throw new WorkflowExecutionError(
        "RUN_ID_COLLISION",
        `ATEVA Agent workflow run id '${runId}' is already in use`,
      );
    }
    const startedAt = this.#timestamp();
    const run: ActiveRun = {
      definition: definitionSnapshot,
      cwd: request.cwd,
      inputs,
      roles,
      controller: new AbortController(),
      listeners: new Set(),
      stepResults: new Map(),
      snapshot: {
        runId,
        workflowName: definitionSnapshot.metadata.name,
        status: "running",
        steps: {},
        startedAt,
      },
      settled: false,
      resumed: false,
    };
    this.#runStore?.startRun({
      cwd: request.cwd,
      definition: definitionSnapshot,
      inputs,
      snapshot: structuredClone(run.snapshot),
    });
    this.#runs.set(runId, run);

    let resolveResult!: (result: WorkflowRunResult) => void;
    let rejectResult!: (error: unknown) => void;
    const result = new Promise<WorkflowRunResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    queueMicrotask(() => {
      void this.#executeRun(run).then(resolveResult, rejectResult);
    });

    return {
      runId,
      result,
      subscribe: (listener) => {
        run.listeners.add(listener);
        return () => run.listeners.delete(listener);
      },
      cancel: (reason) => this.cancel(runId, reason),
    };
  }

  resume(stored: StoredWorkflowRun, request: ResumeWorkflowRequest): WorkflowRunHandle {
    const definition = immutableClone(stored.definition);
    const issues = this.validate(definition);
    if (issues.length > 0) throw new WorkflowDefinitionError(issues);
    const runId = stored.snapshot.runId;
    if (this.#runs.has(runId)) {
      throw new WorkflowExecutionError("RUN_ALREADY_ACTIVE", `Workflow run '${runId}' is already active`);
    }
    const previouslyAttempted = Object.values(stored.snapshot.steps).some(
      (step) => step.status !== "succeeded" && step.attempts > 0,
    );
    if (!request.confirmSideEffects && (stored.snapshot.status === "running" || previouslyAttempted)) {
      throw new WorkflowExecutionError(
        "SIDE_EFFECT_CONFIRMATION_REQUIRED",
        "Resuming may repeat a step that previously had side effects. Pass explicit confirmation to continue.",
      );
    }
    const reusable = Object.values(stored.snapshot.steps)
      .filter((step) => step.status === "succeeded")
      .map((step) => immutableClone(step));
    const stepResults = new Map(reusable.map((step) => [step.stepId, step]));
    const snapshot: WorkflowRunSnapshot = {
      runId,
      workflowName: definition.metadata.name,
      status: "running",
      steps: Object.fromEntries(reusable.map((step) => [step.stepId, step])),
      startedAt: stored.snapshot.startedAt,
    };
    const run: ActiveRun = {
      definition,
      cwd: stored.cwd,
      inputs: immutableClone(stored.inputs),
      roles: this.#snapshotRoles(definition),
      controller: new AbortController(),
      listeners: new Set(),
      stepResults,
      snapshot,
      settled: false,
      resumed: true,
    };
    this.#runStore?.resumeRun(runId, structuredClone(snapshot));
    this.#runs.set(runId, run);

    let resolveResult!: (result: WorkflowRunResult) => void;
    let rejectResult!: (error: unknown) => void;
    const result = new Promise<WorkflowRunResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    queueMicrotask(() => void this.#executeRun(run).then(resolveResult, rejectResult));
    return {
      runId,
      result,
      subscribe: (listener) => {
        run.listeners.add(listener);
        return () => run.listeners.delete(listener);
      },
      cancel: (reason) => this.cancel(runId, reason),
    };
  }
  get(runId: string): WorkflowRunSnapshot | undefined {
    const run = this.#runs.get(runId);
    if (run === undefined) return undefined;
    return structuredClone(run.snapshot);
  }

  cancel(runId: string, reason?: string): boolean {
    const run = this.#runs.get(runId);
    if (run === undefined || run.settled || run.controller.signal.aborted) return false;
    run.controller.abort(new WorkflowCancelledError(reason));
    return true;
  }

  async #executeRun(run: ActiveRun): Promise<WorkflowRunResult> {
    this.#emit(run, run.resumed ? {
      type: "ateva.workflow.run.resumed",
      runId: run.snapshot.runId,
      workflowName: run.definition.metadata.name,
      reusedStepIds: [...run.stepResults.keys()],
    } : {
      type: "ateva.workflow.run.started",
      runId: run.snapshot.runId,
      workflowName: run.definition.metadata.name,
    });

    const workflowTimeout =
      run.definition.spec.timeoutMs ?? this.#defaultWorkflowTimeoutMs;
    const timeout = setTimeout(() => {
      run.controller.abort(
        new WorkflowTimeoutError(`Workflow exceeded ${workflowTimeout} ms`),
      );
    }, workflowTimeout);

    let rootResult: StepResult;
    try {
      rootResult = await this.#executeNode(run.definition.spec.root, {
        run,
        ancestorLimiters: [],
      }, run.controller.signal);
    } catch (error) {
      rootResult = this.#unexpectedRootResult(run.definition.spec.root, error);
      this.#storeStep(run, rootResult);
    } finally {
      clearTimeout(timeout);
    }

    let status: TerminalStatus;
    if (run.controller.signal.aborted) {
      status = statusForAbort(run.controller.signal.reason);
    } else if (rootResult.status === "skipped") {
      status = "failed";
    } else {
      status = rootResult.status;
    }

    const selectedOutput = run.stepResults.get(run.definition.spec.result.step)?.output;
    const finishedAt = this.#timestamp();
    const finalResult: WorkflowRunResult = {
      runId: run.snapshot.runId,
      workflowName: run.definition.metadata.name,
      status,
      steps: Object.fromEntries(run.stepResults),
      startedAt: run.snapshot.startedAt,
      finishedAt,
    };
    if (selectedOutput !== undefined) finalResult.output = selectedOutput;

    run.settled = true;
    run.snapshot.status = status;
    run.snapshot.finishedAt = finishedAt;
    this.#emit(run, { type: "ateva.workflow.run.completed", result: finalResult });
    run.listeners.clear();
    this.#retainCompletedRun(run.snapshot.runId);
    return structuredClone(finalResult);
  }

  async #executeNode(
    node: WorkflowNode,
    context: ExecutionContext,
    parentSignal: AbortSignal,
  ): Promise<StepResult> {
    const checkpoint = context.run.stepResults.get(node.id);
    if (checkpoint?.status === "succeeded") return structuredClone(checkpoint);
    this.#emit(context.run, {
      type: "ateva.workflow.step.queued",
      runId: context.run.snapshot.runId,
      stepId: node.id,
      stepType: node.type,
    });

    let result: StepResult;
    try {
      if (node.type === "single") {
        result = await this.#executeSingle(node, context, parentSignal);
      } else if (node.type === "sequence") {
        result = await this.#executeSequence(node, context, parentSignal);
      } else {
        result = await this.#executeParallel(node, context, parentSignal);
      }
    } catch (error) {
      result = this.#failureResult(node, error, false, 0);
    }

    this.#storeStep(context.run, result);
    this.#emit(context.run, {
      type: "ateva.workflow.step.completed",
      runId: context.run.snapshot.runId,
      step: result,
    });
    return result;
  }

  async #executeSingle(
    step: SingleStep,
    context: ExecutionContext,
    parentSignal: AbortSignal,
  ): Promise<StepResult> {
    const startedAt = this.#timestamp();
    if (parentSignal.aborted) return this.#failureResult(step, parentSignal.reason, false, 0);

    const role = context.run.roles.get(step.role);
    if (role === undefined) {
      return this.#failureResult(
        step,
        new WorkflowExecutionError("ROLE_UNKNOWN", `Unknown role '${step.role}'`),
        false,
        0,
      );
    }

    let rendered: ReturnType<typeof renderTemplate>;
    try {
      rendered = renderTemplate(step.task, context.run.inputs, context.run.stepResults);
    } catch (error) {
      return this.#failureResult(step, error, false, 0, startedAt);
    }

    const retry = step.retry;
    const maxAttempts = retry?.maxAttempts ?? 1;
    const retryOn = new Set(retry?.on ?? ["retryable-error"]);
    const attemptTimeout =
      step.timeoutMs ?? role.spec.defaultTimeoutMs ?? this.#defaultTimeoutMs;

    let lastError: unknown = new WorkflowExecutionError(
      "EXECUTOR_ERROR",
      "Agent execution did not start",
    );
    let attempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      let release: (() => void) | undefined;
      let executionPromise: Promise<AgentExecutionResult> | undefined;
      let executionSettled = true;
      let attemptStarted = false;
      try {
        release = await acquireSemaphores(
          [...context.ancestorLimiters, this.#globalLimiter],
          parentSignal,
        );
        attemptStarted = true;
        this.#emit(context.run, {
          type: "ateva.workflow.step.started",
          runId: context.run.snapshot.runId,
          stepId: step.id,
          attempt,
        });

        const linked = linkSignal(
          parentSignal,
          attemptTimeout,
          `Step '${step.id}' exceeded ${attemptTimeout} ms`,
        );
        try {
          executionPromise = this.#executor.execute(
            {
              runId: context.run.snapshot.runId,
              stepId: step.id,
              attempt,
              cwd: context.run.cwd,
              role,
              renderedTask: rendered.text,
              consumedOutputs: rendered.consumedOutputs,
            },
            {
              signal: linked.controller.signal,
              emit: (event) => {
                if (linked.controller.signal.aborted) return;
                this.#emit(context.run, {
                  type: "ateva.workflow.step.progress",
                  runId: context.run.snapshot.runId,
                  stepId: step.id,
                  event,
                });
              },
            },
          );
          executionSettled = false;
          void executionPromise.then(
            () => {
              executionSettled = true;
            },
            () => {
              executionSettled = true;
            },
          );
          const execution = await raceWithSignal(
            executionPromise,
            linked.controller.signal,
          );
          const output = this.#createSingleOutput(
            context.run.snapshot.runId,
            step,
            execution,
            rendered.consumedOutputs,
          );
          return {
            stepId: step.id,
            type: "single",
            status: "succeeded",
            roleId: step.role,
            attempts,
            startedAt,
            finishedAt: this.#timestamp(),
            output,
          };
        } finally {
          linked.cleanup();
        }
      } catch (error) {
        lastError = error;
        if (parentSignal.aborted) {
          return this.#failureResult(step, parentSignal.reason, attemptStarted, attempts, startedAt);
        }

        const isTimeout = error instanceof WorkflowTimeoutError;
        const data = errorToData(error);
        const executionStillRunning = executionPromise !== undefined && !executionSettled;
        const shouldRetry =
          !executionStillRunning &&
          attempt < maxAttempts &&
          ((isTimeout && retryOn.has("timeout")) ||
            (!isTimeout && data.retryable && retryOn.has("retryable-error")));
        if (!shouldRetry) {
          return this.#failureResult(step, error, attemptStarted, attempts, startedAt);
        }

        const delayMs = retryDelay(retry?.delayMs ?? 0, retry?.backoff, attempt, retry?.maxDelayMs);
        this.#emit(context.run, {
          type: "ateva.workflow.step.retrying",
          runId: context.run.snapshot.runId,
          stepId: step.id,
          nextAttempt: attempt + 1,
          delayMs,
        });
        release?.();
        release = undefined;
        if (delayMs > 0) {
          try {
            await abortableDelay(delayMs, parentSignal);
          } catch (delayError) {
            const reason = parentSignal.aborted ? parentSignal.reason : delayError;
            return this.#failureResult(step, reason, attemptStarted, attempts, startedAt);
          }
        }
      } finally {
        if (release !== undefined) {
          const heldRelease = release;
          release = undefined;
          if (executionPromise !== undefined && !executionSettled) {
            // A non-cooperative executor is quarantined: the workflow can finish,
            // but its concurrency permit is held until the underlying work settles.
            void executionPromise.then(heldRelease, heldRelease);
          } else {
            heldRelease();
          }
        }
      }
    }

    return this.#failureResult(step, lastError, true, attempts, startedAt);
  }

  async #executeSequence(
    step: SequenceStep,
    context: ExecutionContext,
    parentSignal: AbortSignal,
  ): Promise<StepResult> {
    const startedAt = this.#timestamp();
    this.#emit(context.run, {
      type: "ateva.workflow.step.started",
      runId: context.run.snapshot.runId,
      stepId: step.id,
    });
    const linked = linkSignal(
      parentSignal,
      step.timeoutMs,
      `Sequence '${step.id}' timed out`,
    );
    const childResults: StepResult[] = [];
    let stopped = false;

    try {
      for (const child of step.steps) {
        if (linked.controller.signal.aborted) {
          this.#skipTree(child, context.run);
          stopped = true;
          continue;
        }
        if (stopped) {
          this.#skipTree(child, context.run);
          continue;
        }

        const childResult = await this.#executeNode(
          child,
          context,
          linked.controller.signal,
        );
        childResults.push(childResult);
        if (
          (childResult.status === "failed" || childResult.status === "timed_out") &&
          (step.onStepFailure ?? "stop") === "stop"
        ) {
          stopped = true;
        }
        if (childResult.status === "cancelled" && linked.controller.signal.aborted) {
          stopped = true;
        }
      }

      const allDeclaredResults = step.steps
        .map((child) => context.run.stepResults.get(child.id))
        .filter((result): result is StepResult => result !== undefined);
      let status: TerminalStatus;
      if (linked.controller.signal.aborted) {
        status = statusForAbort(linked.controller.signal.reason);
      } else if (allDeclaredResults.some((result) => result.status === "failed")) {
        status = (step.onStepFailure ?? "stop") === "continue" ? "partial" : "failed";
      } else if (allDeclaredResults.some((result) => result.status === "timed_out")) {
        status = (step.onStepFailure ?? "stop") === "continue" ? "partial" : "timed_out";
      } else if (
        allDeclaredResults.some(
          (result) => result.status === "partial" || result.status === "cancelled",
        )
      ) {
        status = "partial";
      } else {
        status = "succeeded";
      }

      return {
        stepId: step.id,
        type: "sequence",
        status,
        attempts: 0,
        startedAt,
        finishedAt: this.#timestamp(),
        output: this.#createGroupOutput(
          context.run.snapshot.runId,
          step.id,
          "sequence",
          allDeclaredResults,
        ),
      };
    } finally {
      linked.cleanup();
    }
  }

  async #executeParallel(
    step: ParallelStep,
    context: ExecutionContext,
    parentSignal: AbortSignal,
  ): Promise<StepResult> {
    const startedAt = this.#timestamp();
    this.#emit(context.run, {
      type: "ateva.workflow.step.started",
      runId: context.run.snapshot.runId,
      stepId: step.id,
    });
    const linked = linkSignal(
      parentSignal,
      step.timeoutMs,
      `Parallel group '${step.id}' timed out`,
    );
    const localLimiter = new Semaphore(step.concurrency ?? 4);
    const childContext: ExecutionContext = {
      run: context.run,
      ancestorLimiters: [...context.ancestorLimiters, localLimiter],
    };
    const policy = step.onStepFailure ?? "fail-fast";

    try {
      const childPromises = step.steps.map(async (child) => {
        const result = await this.#executeNode(
          child,
          childContext,
          linked.controller.signal,
        );
        if (
          policy === "fail-fast" &&
          !linked.controller.signal.aborted &&
          (result.status === "failed" || result.status === "timed_out")
        ) {
          linked.controller.abort(new SiblingFailedError());
        }
        return result;
      });
      const childResults = await Promise.all(childPromises);

      let status: TerminalStatus;
      if (parentSignal.aborted) {
        status = statusForAbort(parentSignal.reason);
      } else if (linked.controller.signal.reason instanceof WorkflowTimeoutError) {
        status = "timed_out";
      } else {
        const successes = childResults.filter(
          (result) => result.status === "succeeded" || result.status === "partial",
        ).length;
        const failures = childResults.filter(
          (result) => result.status === "failed" || result.status === "timed_out",
        ).length;
        const partials = childResults.some((result) => result.status === "partial");

        if (failures === 0 && !partials) status = "succeeded";
        else if (policy === "wait-all" && successes > 0) status = "partial";
        else if (failures === 0 && partials) status = "partial";
        else status = "failed";
      }

      return {
        stepId: step.id,
        type: "parallel",
        status,
        attempts: 0,
        startedAt,
        finishedAt: this.#timestamp(),
        output: this.#createGroupOutput(
          context.run.snapshot.runId,
          step.id,
          "parallel",
          childResults,
        ),
      };
    } finally {
      linked.cleanup();
    }
  }

  #createSingleOutput(
    runId: string,
    step: SingleStep,
    execution: AgentExecutionResult,
    consumed: StepOutput[],
  ): StepOutput {
    const format = step.output?.format ?? execution.format;
    let value: string | JsonValue;
    if (format === "json") {
      if (execution.format === "text") {
        if (typeof execution.value !== "string") {
          throw new WorkflowExecutionError(
            "INVALID_JSON_OUTPUT",
            `Step '${step.id}' returned non-text data for JSON parsing`,
          );
        }
        try {
          value = JSON.parse(execution.value) as JsonValue;
        } catch {
          throw new WorkflowExecutionError(
            "INVALID_JSON_OUTPUT",
            `Step '${step.id}' did not return valid JSON`,
          );
        }
      } else {
        value = execution.value;
      }
      if (!isJsonValue(value)) {
        throw new WorkflowExecutionError(
          "INVALID_JSON_OUTPUT",
          `Step '${step.id}' returned a value that is not JSON-compatible`,
        );
      }
    } else {
      value =
        typeof execution.value === "string"
          ? execution.value
          : stableStringify(execution.value);
    }

    const serialized = typeof value === "string" ? value : stableStringify(value);
    const maxBytes = step.output?.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
      throw new WorkflowExecutionError(
        "OUTPUT_TOO_LARGE",
        `Step '${step.id}' output exceeds ${maxBytes} bytes`,
      );
    }

    return {
      format,
      value,
      uri: outputUri(runId, step.id),
      evidence: execution.evidence ?? [],
      consumedOutputs: consumed.map((output) => referenceFromOutput(output)),
    };
  }

  #createGroupOutput(
    runId: string,
    stepId: string,
    type: "sequence" | "parallel",
    children: readonly StepResult[],
  ): StepOutput {
    const items: JsonValue[] = children.map((child) => {
      const item: Record<string, JsonValue> = {
        stepId: child.stepId,
        status: child.status,
      };
      if (child.output !== undefined) {
        item.output = {
          format: child.output.format,
          value: child.output.value,
          uri: child.output.uri,
        };
      }
      if (child.error !== undefined) {
        item.error = {
          code: child.error.code,
          message: child.error.message,
          retryable: child.error.retryable,
        };
      }
      return item;
    });
    const childOutputs = children.flatMap((child) =>
      child.output === undefined ? [] : [child.output],
    );
    return {
      format: "json",
      value: { type, items },
      uri: outputUri(runId, stepId),
      evidence: childOutputs.flatMap((output) => output.evidence),
      consumedOutputs: childOutputs.map((output) => referenceFromOutput(output)),
    };
  }

  #failureResult(
    node: WorkflowNode,
    error: unknown,
    started: boolean,
    attempts: number,
    startedAt?: string,
  ): StepResult {
    const reason = error ?? new WorkflowExecutionError("EXECUTOR_ERROR", "Unknown error");
    let status: StepResult["status"];
    if (reason instanceof SiblingFailedError) status = started ? "cancelled" : "skipped";
    else if (reason instanceof WorkflowTimeoutError) status = "timed_out";
    else if (
      reason instanceof WorkflowCancelledError ||
      (reason instanceof Error && reason.name === "AbortError")
    ) {
      status = "cancelled";
    } else {
      status = "failed";
    }

    const result: StepResult = {
      stepId: node.id,
      type: node.type,
      status,
      attempts,
      finishedAt: this.#timestamp(),
      error: errorToData(reason),
    };
    if (node.type === "single") result.roleId = node.role;
    if (startedAt !== undefined) result.startedAt = startedAt;
    return result;
  }

  #unexpectedRootResult(node: WorkflowNode, error: unknown): StepResult {
    return this.#failureResult(node, error, true, 0, this.#timestamp());
  }

  #skipTree(node: WorkflowNode, run: ActiveRun): void {
    if (node.type !== "single") {
      for (const child of node.steps) this.#skipTree(child, run);
    }
    if (run.stepResults.has(node.id)) return;
    const result: StepResult = {
      stepId: node.id,
      type: node.type,
      status: "skipped",
      attempts: 0,
      finishedAt: this.#timestamp(),
      error: {
        code: "STEP_SKIPPED",
        message: "Step was skipped by workflow failure policy",
        retryable: false,
      },
    };
    if (node.type === "single") result.roleId = node.role;
    this.#storeStep(run, result);
    this.#emit(run, {
      type: "ateva.workflow.step.completed",
      runId: run.snapshot.runId,
      step: result,
    });
  }

  #storeStep(run: ActiveRun, result: StepResult): void {
    const stored = immutableClone(result);
    run.stepResults.set(stored.stepId, stored);
    run.snapshot.steps[stored.stepId] = stored;
  }

  #snapshotRoles(definition: WorkflowDefinition): Map<string, RoleDefinition> {
    const roles = new Map<string, RoleDefinition>();
    for (const roleId of collectRoleIds(definition.spec.root)) {
      const role = this.#roles.get(roleId);
      if (role === undefined) {
        throw new WorkflowDefinitionError([
          { code: "ROLE_UNKNOWN", path: "$.spec.root", message: `unknown role '${roleId}'` },
        ]);
      }
      roles.set(roleId, immutableClone(role));
    }
    return roles;
  }

  #prepareInputs(
    definition: WorkflowDefinition,
    supplied: Record<string, JsonValue>,
    issues: ValidationIssue[],
  ): Record<string, JsonValue> {
    const declared = definition.spec.inputs ?? {};
    const result: Record<string, JsonValue> = {};

    for (const name of Object.keys(supplied)) {
      if (!Object.prototype.hasOwnProperty.call(declared, name)) {
        issues.push({
          code: "INPUT_UNKNOWN",
          path: `$.inputs.${name}`,
          message: `unknown workflow input '${name}'`,
        });
      }
    }

    for (const [name, input] of Object.entries(declared)) {
      const value = Object.prototype.hasOwnProperty.call(supplied, name)
        ? supplied[name]
        : input.default;
      if (value === undefined) {
        if (input.required === true) {
          issues.push({
            code: "INPUT_REQUIRED",
            path: `$.inputs.${name}`,
            message: `workflow input '${name}' is required`,
          });
        }
        continue;
      }
      if (!isValidInputType(input, value)) {
        issues.push({
          code: "INPUT_TYPE",
          path: `$.inputs.${name}`,
          message: `workflow input '${name}' must be ${input.type}`,
        });
        continue;
      }
      result[name] = value;
    }
    return result;
  }

  #emit(run: ActiveRun, event: WorkflowEvent): void {
    this.#runStore?.recordEvent(
      structuredClone(event),
      structuredClone(run.snapshot),
    );
    for (const listener of run.listeners) {
      try {
        listener(structuredClone(event));
      } catch {
        // Observers cannot affect execution.
      }
    }
  }

  #retainCompletedRun(runId: string): void {
    this.#completedRunIds.push(runId);
    while (this.#completedRunIds.length > this.#maxCompletedRuns) {
      const expired = this.#completedRunIds.shift();
      if (expired !== undefined) this.#runs.delete(expired);
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}

function linkSignal(
  parentSignal: AbortSignal,
  timeoutMs: number | undefined,
  timeoutMessage: string,
): LinkedController {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) onParentAbort();
  else parentSignal.addEventListener("abort", onParentAbort, { once: true });

  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => controller.abort(new WorkflowTimeoutError(timeoutMessage)),
          timeoutMs,
        );

  return {
    controller,
    cleanup: () => {
      parentSignal.removeEventListener("abort", onParentAbort);
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

async function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new WorkflowCancelledError();
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason ?? new WorkflowCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

async function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new WorkflowCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function retryDelay(
  baseDelayMs: number,
  backoff: "fixed" | "exponential" | undefined,
  completedAttempt: number,
  maxDelayMs: number | undefined,
): number {
  const raw =
    backoff === "exponential"
      ? baseDelayMs * 2 ** Math.max(0, completedAttempt - 1)
      : baseDelayMs;
  return maxDelayMs === undefined ? raw : Math.min(raw, maxDelayMs);
}

function statusForAbort(reason: unknown): TerminalStatus {
  return reason instanceof WorkflowTimeoutError ? "timed_out" : "cancelled";
}

function outputUri(runId: string, stepId: string): string {
  return `ateva-agent://runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/output`;
}

function referenceFromOutput(output: StepOutput): {
  runId: string;
  stepId: string;
  uri: string;
} {
  const match = /^ateva-agent:\/\/runs\/([^/]+)\/steps\/([^/]+)\/output$/.exec(
    output.uri,
  );
  return {
    runId: match?.[1] === undefined ? "unknown" : decodeURIComponent(match[1]),
    stepId: match?.[2] === undefined ? "unknown" : decodeURIComponent(match[2]),
    uri: output.uri,
  };
}

function collectRoleIds(node: WorkflowNode, target = new Set<string>()): Set<string> {
  if (node.type === "single") target.add(node.role);
  else for (const child of node.steps) collectRoleIds(child, target);
  return target;
}

function immutableClone<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).every(isJsonValue);
}

