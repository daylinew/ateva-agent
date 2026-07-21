import {
  interpolateSubagentTask,
  resolveSubagentTask,
  validateSubagentOutput,
} from "./contracts.js";
import type {
  ResolvedSubagentTask,
  SubagentInvocation,
  SubagentInvoker,
  SubagentMode,
  SubagentProgressEvent,
  SubagentResult,
  SubagentRunOptions,
  SubagentRunResult,
  SubagentStatus,
  SubagentTask,
} from "./types.js";

export interface SubagentOrchestratorOptions {
  maxParallelTasks?: number;
  maxConcurrency?: number;
  defaultTimeoutMs?: number;
}

const DEFAULT_MAX_PARALLEL_TASKS = 8;
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_CHAIN_TASKS = 64;
const DEFAULT_TIMEOUT_MS = 900_000;

interface TaskExecution {
  /** Resolves at the logical deadline, even if the invoker ignores cancellation. */
  result: Promise<SubagentResult>;
  /** Resolves only after the underlying invocation really settles. */
  settled: Promise<void>;
}

interface TaskDeadline {
  readonly scheduledAt: number;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  didTimeout(): boolean;
  remainingMs(): number;
  dispose(): void;
}

export class SubagentOrchestrator {
  readonly #invoker: SubagentInvoker;
  readonly #maxParallelTasks: number;
  readonly #maxConcurrency: number;
  readonly #defaultTimeoutMs: number;
  readonly #permitPool: InvocationPermitPool;

  constructor(invoker: SubagentInvoker, options: SubagentOrchestratorOptions = {}) {
    this.#invoker = invoker;
    this.#maxParallelTasks = boundedInteger(
      options.maxParallelTasks ?? DEFAULT_MAX_PARALLEL_TASKS,
      1,
      DEFAULT_MAX_PARALLEL_TASKS,
      "maxParallelTasks",
    );
    this.#maxConcurrency = boundedInteger(
      options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
      1,
      this.#maxParallelTasks,
      "maxConcurrency",
    );
    this.#defaultTimeoutMs = boundedInteger(
      options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      1,
      86_400_000,
      "defaultTimeoutMs",
    );
    this.#permitPool = new InvocationPermitPool(this.#maxConcurrency);
  }

  async single(task: SubagentTask, options: SubagentRunOptions = {}): Promise<SubagentRunResult> {
    const resolved = resolveSubagentTask(task);
    const execution = this.#startTask("single", resolved, 0, options);
    const result = await execution.result;
    // The mapped settlement promise cannot reject. Keeping it detached lets a
    // logical timeout return even when the invoker ignores its AbortSignal.
    void execution.settled;
    return {
      mode: "single",
      results: [result],
      output: result.output,
      succeeded: result.status === "succeeded",
    };
  }

  async parallel(
    tasks: readonly SubagentTask[],
    options: SubagentRunOptions = {},
  ): Promise<SubagentRunResult> {
    if (tasks.length === 0) throw new Error("Parallel subagent execution requires at least one task.");
    if (tasks.length > this.#maxParallelTasks) {
      throw new Error(`Parallel subagent execution accepts at most ${this.#maxParallelTasks} tasks.`);
    }
    const resolved = tasks.map((task) => resolveSubagentTask(task));

    const results = await this.#runParallel(resolved, options);
    const successCount = results.filter((result) => result.status === "succeeded").length;
    return {
      mode: "parallel",
      results,
      output: formatParallelOutput(results),
      succeeded: successCount === results.length,
    };
  }

  async chain(
    tasks: readonly SubagentTask[],
    options: SubagentRunOptions = {},
  ): Promise<SubagentRunResult> {
    if (tasks.length === 0) throw new Error("Subagent chain execution requires at least one task.");
    if (tasks.length > DEFAULT_MAX_CHAIN_TASKS) {
      throw new Error(`Subagent chain execution accepts at most ${DEFAULT_MAX_CHAIN_TASKS} tasks.`);
    }
    const resolved = tasks.map((task) => resolveSubagentTask(task));

    const results: SubagentResult[] = [];
    let previous = "";
    for (let index = 0; index < resolved.length; index += 1) {
      const source = resolved[index];
      if (!source) continue;
      let task: ResolvedSubagentTask;
      try {
        task = interpolateSubagentTask(source, previous);
      } catch (error) {
        const failed = this.#failedPreflightResult("chain", source, index, options, error);
        results.push(failed);
        return {
          mode: "chain",
          results,
          output: `Chain stopped at step ${index + 1} (${failed.agent}): ${failed.error}`,
          succeeded: false,
        };
      }
      const execution = this.#startTask("chain", task, index, options);
      const result = await execution.result;
      void execution.settled;
      results.push(result);
      if (result.status !== "succeeded") {
        return {
          mode: "chain",
          results,
          output: `Chain stopped at step ${index + 1} (${result.agent}): ${result.error ?? result.output}`,
          succeeded: false,
        };
      }
      previous = result.output;
    }
    return { mode: "chain", results, output: previous, succeeded: true };
  }

  #failedPreflightResult(
    mode: SubagentMode,
    task: ResolvedSubagentTask,
    index: number,
    options: SubagentRunOptions,
    cause: unknown,
  ): SubagentResult {
    const now = Date.now();
    const result: SubagentResult = {
      index,
      agent: task.agent,
      task: task.task,
      packet: task.packet,
      outputContract: task.outputContract,
      status: "failed",
      output: "",
      startedAt: new Date(now).toISOString(),
      finishedAt: new Date(now).toISOString(),
      durationMs: 0,
      error: `Subagent task packet interpolation failed: ${errorMessage(cause)}`,
    };
    emitProgress(options, { type: "subagent.completed", mode, result });
    return result;
  }

  async #runParallel(
    tasks: readonly ResolvedSubagentTask[],
    options: SubagentRunOptions,
  ): Promise<SubagentResult[]> {
    const executions = tasks.map((task, index) =>
      this.#startTask("parallel", task, index, options),
    );
    return Promise.all(executions.map((execution) => execution.result));
  }

  #startTask(
    mode: SubagentMode,
    task: ResolvedSubagentTask,
    index: number,
    options: SubagentRunOptions,
  ): TaskExecution {
    const deadline = createTaskDeadline(
      options.signal,
      task.timeoutMs ?? this.#defaultTimeoutMs,
    );
    const scheduled = this.#permitPool.acquire(deadline.signal).then((permit): TaskExecution => {
      if (!permit || deadline.signal.aborted) {
        permit?.release();
        const timedOut = deadline.didTimeout();
        const reason = deadline.signal.reason;
        deadline.dispose();
        return {
          result: Promise.resolve(
            this.#notStartedResult(
              mode,
              task,
              index,
              options,
              deadline.scheduledAt,
              timedOut,
              deadline.timeoutMs,
              reason,
            ),
          ),
          settled: Promise.resolve(),
        };
      }

      let execution: TaskExecution;
      try {
        execution = this.#startPermittedTask(mode, task, index, options, deadline);
      } catch (error) {
        deadline.dispose();
        permit.release();
        throw error;
      }
      return {
        result: execution.result,
        settled: execution.settled.finally(() => permit.release()),
      };
    });

    return {
      result: scheduled.then((execution) => execution.result),
      settled: scheduled.then((execution) => execution.settled),
    };
  }

  #startPermittedTask(
    mode: SubagentMode,
    task: ResolvedSubagentTask,
    index: number,
    options: SubagentRunOptions,
    deadline: TaskDeadline,
  ): TaskExecution {
    const started = deadline.scheduledAt;
    const startedAt = new Date(started).toISOString();
    emitProgress(options, {
      type: "subagent.started",
      mode,
      index,
      agent: task.agent,
      task: task.task,
      packet: task.packet,
      outputContract: task.outputContract,
    });

    const abortWait = waitForAbort(deadline.signal);
    let acceptEvents = true;

    const invocationOutcome: Promise<InvocationOutcome> = Promise.resolve().then(async () => {
      if (deadline.signal.aborted) {
        return { kind: "aborted", reason: deadline.signal.reason };
      }
      try {
        const invocation = await this.#invoker.invoke({
          agent: task.agent,
          task: task.task,
          packet: structuredClone(task.packet),
          outputContract: structuredClone(task.outputContract),
          inputKind: task.inputKind,
          ...(task.cwd ? { cwd: task.cwd } : {}),
          timeoutMs: deadline.remainingMs(),
          signal: deadline.signal,
          onEvent: (event) => {
            if (acceptEvents && event.type === "ateva.message.delta") {
              emitProgress(options, {
                type: "subagent.delta",
                mode,
                index,
                agent: task.agent,
                text: event.text,
              });
            }
          },
        });
        return { kind: "succeeded", invocation };
      } catch (error) {
        return { kind: "failed", error };
      }
    });

    const settled = invocationOutcome.then(() => undefined);
    const result = (async (): Promise<SubagentResult> => {
      let outcome: InvocationOutcome;
      try {
        outcome = await Promise.race([invocationOutcome, abortWait.promise]);
        if (deadline.signal.aborted && outcome.kind === "failed") {
          outcome = { kind: "aborted", reason: deadline.signal.reason };
        }
      } finally {
        acceptEvents = false;
        abortWait.dispose();
        deadline.dispose();
      }

      const finishedAtMs = Date.now();
      const timedOut = deadline.didTimeout();
      const invocation = outcome.kind === "succeeded" ? outcome.invocation : undefined;
      let structuredOutput;
      let outputContractError: string | undefined;
      if (invocation) {
        try {
          structuredOutput = validateSubagentOutput(
            invocation.output,
            task.outputContract,
          ).structuredOutput;
        } catch (error) {
          outputContractError = errorMessage(error);
        }
      }
      const status: SubagentStatus =
        outputContractError
          ? "failed"
          : outcome.kind === "succeeded"
            ? "succeeded"
            : outcome.kind === "failed"
              ? "failed"
              : timedOut
                ? "timed_out"
                : "aborted";
      const error =
        outputContractError ??
        (outcome.kind === "failed"
          ? errorMessage(outcome.error)
          : outcome.kind === "aborted"
            ? abortMessage(outcome.reason, timedOut, deadline.timeoutMs)
            : undefined);
      const taskResult: SubagentResult = {
        index,
        agent: task.agent,
        task: task.task,
        packet: task.packet,
        outputContract: task.outputContract,
        status,
        output: invocation?.output ?? "",
        ...(structuredOutput ? { structuredOutput } : {}),
        startedAt,
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - started,
        ...(invocation?.sessionId ? { sessionId: invocation.sessionId } : {}),
        ...(error ? { error } : {}),
      };
      emitProgress(options, { type: "subagent.completed", mode, result: taskResult });
      return taskResult;
    })();

    return { result, settled };
  }

  #notStartedResult(
    mode: SubagentMode,
    task: ResolvedSubagentTask,
    index: number,
    options: SubagentRunOptions,
    startedAtMs = Date.now(),
    timedOut = false,
    timeoutMs = this.#defaultTimeoutMs,
    reason: unknown = options.signal?.reason,
  ): SubagentResult {
    const finishedAtMs = Date.now();
    const result: SubagentResult = {
      index,
      agent: task.agent,
      task: task.task,
      packet: task.packet,
      outputContract: task.outputContract,
      status: timedOut ? "timed_out" : "aborted",
      output: "",
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
      error: abortMessage(reason, timedOut, timeoutMs),
    };
    emitProgress(options, { type: "subagent.completed", mode, result });
    return result;
  }
}

interface InvocationPermit {
  release(): void;
}

interface PermitWaiter {
  active: boolean;
  resolve: (permit: InvocationPermit | undefined) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** FIFO permit pool shared by every invocation scheduled through one orchestrator. */
class InvocationPermitPool {
  #available: number;
  readonly #waiters: PermitWaiter[] = [];

  constructor(size: number) {
    this.#available = size;
  }

  acquire(signal?: AbortSignal): Promise<InvocationPermit | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    if (this.#available > 0) {
      this.#available -= 1;
      return Promise.resolve(this.#createPermit());
    }

    return new Promise<InvocationPermit | undefined>((resolve) => {
      const waiter: PermitWaiter = {
        active: true,
        resolve,
        ...(signal ? { signal } : {}),
      };
      const onAbort = (): void => {
        if (!waiter.active) return;
        waiter.active = false;
        const position = this.#waiters.indexOf(waiter);
        if (position >= 0) this.#waiters.splice(position, 1);
        signal?.removeEventListener("abort", onAbort);
        resolve(undefined);
      };
      waiter.onAbort = onAbort;
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(waiter);

      // Covers an abort racing with listener registration.
      if (signal?.aborted) onAbort();
    });
  }

  #createPermit(): InvocationPermit {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.#release();
      },
    };
  }

  #release(): void {
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      if (!waiter?.active) continue;
      waiter.active = false;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.resolve(undefined);
        continue;
      }
      waiter.resolve(this.#createPermit());
      return;
    }
    this.#available += 1;
  }
}

type InvocationOutcome =
  | { kind: "succeeded"; invocation: SubagentInvocation }
  | { kind: "failed"; error: unknown }
  | { kind: "aborted"; reason: unknown };

function emitProgress(options: SubagentRunOptions, event: SubagentProgressEvent): void {
  if (!options.onProgress) return;
  try {
    options.onProgress(structuredClone(event));
  } catch {
    // Observers are untrusted. Clone failures and listener exceptions must not
    // affect task execution, scheduling, or the result returned to the caller.
  }
}

function waitForAbort(signal: AbortSignal): {
  promise: Promise<InvocationOutcome>;
  dispose: () => void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<InvocationOutcome>((resolve) => {
    if (signal.aborted) {
      resolve({ kind: "aborted", reason: signal.reason });
      return;
    }
    onAbort = () => resolve({ kind: "aborted", reason: signal.reason });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

function createTaskDeadline(parent: AbortSignal | undefined, timeoutMs: number): TaskDeadline {
  const scheduledAt = Date.now();
  const deadlineAt = scheduledAt + timeoutMs;
  const controller = new AbortController();
  let abortSource: "parent" | "timeout" | undefined;
  let disposed = false;
  const abort = (source: "parent" | "timeout", reason: unknown): void => {
    if (controller.signal.aborted) return;
    abortSource = source;
    controller.abort(reason);
  };
  const timer = setTimeout(() => {
    abort("timeout", new Error(`Subagent timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  const onParentAbort = (): void => abort("parent", parent?.reason);
  if (parent?.aborted) onParentAbort();
  else parent?.addEventListener("abort", onParentAbort, { once: true });

  return {
    scheduledAt,
    signal: controller.signal,
    timeoutMs,
    didTimeout: () => abortSource === "timeout",
    remainingMs: () => Math.max(1, deadlineAt - Date.now()),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

function boundedInteger(value: number, minimum: number, maximum: number, field: string): number {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function formatParallelOutput(results: readonly SubagentResult[]): string {
  const succeeded = results.filter((result) => result.status === "succeeded").length;
  const sections = results.map((result) => {
    const body =
      result.status === "succeeded" ? result.output || "(no output)" : result.error ?? "(no output)";
    return `### [${result.agent}] ${result.status}\n\n${body}`;
  });
  return `Parallel: ${succeeded}/${results.length} succeeded\n\n${sections.join("\n\n---\n\n")}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortMessage(reason: unknown, timedOut: boolean, timeoutMs: number): string {
  if (reason !== undefined) return errorMessage(reason);
  return timedOut
    ? `Subagent timed out after ${timeoutMs}ms.`
    : "Subagent execution was aborted.";
}
