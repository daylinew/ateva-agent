import { randomUUID } from "node:crypto";

import type { ExecutionRunStatus } from "./run-store.js";
import { ExecutionRunStore } from "./run-store.js";

export interface HarnessSupervisorPolicy {
  heartbeatIntervalMs: number;
  watchdogTimeoutMs: number;
  maxDurationMs: number;
}

export interface SupervisedExecutionContext {
  runId: string;
  signal: AbortSignal;
  activity(type: string, data?: unknown): void;
  checkpoint(value: unknown): void;
}

export interface SupervisedExecutionRequest<T> {
  id?: string;
  kind: string;
  cwd: string;
  request: unknown;
  policy: HarnessSupervisorPolicy;
  signal?: AbortSignal;
  execute(context: SupervisedExecutionContext): Promise<T>;
}

export class HarnessSupervisorError extends Error {
  readonly status: Exclude<ExecutionRunStatus, "running" | "succeeded">;

  constructor(status: HarnessSupervisorError["status"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HarnessSupervisorError";
    this.status = status;
  }
}

/** Heartbeat, lease, watchdog, and durable checkpoint boundary for long tasks. */
export class AtevaHarnessSupervisor {
  readonly store: ExecutionRunStore;

  constructor(store: ExecutionRunStore) {
    this.store = store;
  }

  recoverInterrupted(staleAfterMs: number, now = Date.now()): string[] {
    return this.store.recoverStale(now - staleAfterMs);
  }

  async run<T>(input: SupervisedExecutionRequest<T>): Promise<{ runId: string; result: T }> {
    const runId = input.id ?? randomUUID();
    const controller = new AbortController();
    let lastActivity = Date.now();
    let terminal: HarnessSupervisorError | undefined;
    const abort = (error: HarnessSupervisorError): void => {
      if (controller.signal.aborted) return;
      terminal = error;
      controller.abort(error);
    };
    const parentAbort = (): void => abort(new HarnessSupervisorError("cancelled", "Execution was cancelled."));
    if (input.signal?.aborted) parentAbort();
    else input.signal?.addEventListener("abort", parentAbort, { once: true });

    this.store.start({ id: runId, kind: input.kind, cwd: input.cwd, request: input.request });
    const heartbeat = setInterval(() => this.store.heartbeat(runId), input.policy.heartbeatIntervalMs);
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > input.policy.watchdogTimeoutMs) {
        abort(new HarnessSupervisorError(
          "timed_out",
          `Execution watchdog observed no activity for ${input.policy.watchdogTimeoutMs}ms.`,
        ));
      }
    }, Math.min(input.policy.heartbeatIntervalMs, Math.max(1_000, input.policy.watchdogTimeoutMs / 4)));
    const duration = setTimeout(() => abort(new HarnessSupervisorError(
      "timed_out",
      `Execution exceeded its ${input.policy.maxDurationMs}ms duration budget.`,
    )), input.policy.maxDurationMs);
    heartbeat.unref();
    watchdog.unref();
    duration.unref();

    let acceptActivity = true;
    const execution = Promise.resolve().then(async () => await input.execute({
      runId,
      signal: controller.signal,
      activity: (type, data) => {
        if (!acceptActivity || controller.signal.aborted) return;
        lastActivity = Date.now();
        this.store.appendEvent(runId, type, data);
      },
      checkpoint: (value) => {
        if (!acceptActivity || controller.signal.aborted) return;
        lastActivity = Date.now();
        this.store.checkpoint(runId, value);
      },
    }));
    const aborted = waitForAbort(controller.signal, () =>
      terminal ?? new HarnessSupervisorError("cancelled", "Execution was cancelled."));

    try {
      const result = await Promise.race([execution, aborted.promise]);
      if (terminal) throw terminal;
      acceptActivity = false;
      this.store.finish(runId, "succeeded", { result });
      return { runId, result };
    } catch (error) {
      acceptActivity = false;
      const failure = terminal ?? normalizeFailure(error, input.signal);
      this.store.finish(runId, failure.status, { error: failure.message });
      throw failure;
    } finally {
      acceptActivity = false;
      aborted.dispose();
      clearInterval(heartbeat);
      clearInterval(watchdog);
      clearTimeout(duration);
      input.signal?.removeEventListener("abort", parentAbort);
    }
  }
}

function normalizeFailure(error: unknown, parentSignal: AbortSignal | undefined): HarnessSupervisorError {
  if (error instanceof HarnessSupervisorError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (parentSignal?.aborted) return new HarnessSupervisorError("cancelled", message, { cause: error });
  if (/loop|repeated|no progress|max(?:imum)? (?:turn|tool)/iu.test(message)) {
    return new HarnessSupervisorError("guarded", message, { cause: error });
  }
  return new HarnessSupervisorError("failed", message, { cause: error });
}

function waitForAbort(
  signal: AbortSignal,
  reason: () => HarnessSupervisorError,
): { promise: Promise<never>; dispose(): void } {
  let listener = (): void => {};
  const promise = new Promise<never>((_resolve, reject) => {
    listener = () => reject(reason());
    if (signal.aborted) listener();
    else signal.addEventListener("abort", listener, { once: true });
  });
  return {
    promise,
    dispose: () => signal.removeEventListener("abort", listener),
  };
}
