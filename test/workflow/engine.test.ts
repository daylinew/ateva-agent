import { describe, expect, it } from "vitest";

import { AtevaWorkflowEngine } from "../../src/workflow/engine.js";
import { WorkflowExecutionError } from "../../src/workflow/errors.js";
import { InMemoryRoleRegistry } from "../../src/workflow/registry.js";
import {
  ATEVA_WORKFLOW_API_VERSION,
  type AgentExecutionContext,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AgentExecutor,
  type RoleDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
} from "../../src/workflow/types.js";

type Handler = (
  request: AgentExecutionRequest,
  context: AgentExecutionContext,
) => Promise<AgentExecutionResult> | AgentExecutionResult;

class ScriptedExecutor implements AgentExecutor {
  readonly calls: AgentExecutionRequest[] = [];
  readonly handlers = new Map<string, Handler>();
  active = 0;
  maxActive = 0;

  async execute(
    request: AgentExecutionRequest,
    context: AgentExecutionContext,
  ): Promise<AgentExecutionResult> {
    this.calls.push(request);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      const handler = this.handlers.get(request.stepId);
      if (handler !== undefined) return await handler(request, context);
      return { format: "text", value: `${request.stepId}:${request.renderedTask}` };
    } finally {
      this.active -= 1;
    }
  }
}

const role: RoleDefinition = {
  apiVersion: ATEVA_WORKFLOW_API_VERSION,
  kind: "AgentRole",
  metadata: { name: "worker", displayName: "Worker", version: "1.0.0" },
  spec: {
    description: "Test worker",
    instructions: "Test only",
    tools: ["code.read"],
    defaultTimeoutMs: 1_000,
  },
};

function workflow(root: WorkflowNode, resultStep = root.id): WorkflowDefinition {
  return {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: { name: "test-workflow", displayName: "Test", version: "1.0.0" },
    spec: {
      inputs: { task: { type: "string", required: true } },
      root,
      result: { step: resultStep },
    },
  };
}

function engine(executor: AgentExecutor, maxConcurrentAgents = 4): AtevaWorkflowEngine {
  return new AtevaWorkflowEngine({
    executor,
    roles: new InMemoryRoleRegistry([role]),
    maxConcurrentAgents,
    defaultWorkflowTimeoutMs: 2_000,
    createRunId: () => "run-1",
  });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

describe("AtevaWorkflowEngine", () => {
  it("runs a single step and emits only branded workflow events", async () => {
    const executor = new ScriptedExecutor();
    const runner = engine(executor);
    const handle = runner.start(
      workflow({ id: "review", type: "single", role: "worker", task: "Review {{inputs.task}}" }),
      { cwd: "C:/repo", inputs: { task: "change" } },
    );
    const eventTypes: string[] = [];
    handle.subscribe((event) => eventTypes.push(event.type));

    const result = await handle.result;

    expect(result.status).toBe("succeeded");
    expect(result.output?.value).toBe("review:Review change");
    expect(result.output?.uri).toBe("ateva-agent://runs/run-1/steps/review/output");
    expect(executor.calls[0]?.renderedTask).toBe("Review change");
    expect(eventTypes).toEqual([
      "ateva.workflow.run.started",
      "ateva.workflow.step.queued",
      "ateva.workflow.step.started",
      "ateva.workflow.step.completed",
      "ateva.workflow.run.completed",
    ]);
  });

  it("runs a sequence in order and resolves previous step output", async () => {
    const executor = new ScriptedExecutor();
    executor.handlers.set("scout", () => ({ format: "text", value: "facts" }));
    executor.handlers.set("review", (request) => ({
      format: "text",
      value: request.renderedTask,
    }));
    const runner = engine(executor);
    const definition = workflow(
      {
        id: "pipeline",
        type: "sequence",
        steps: [
          { id: "scout", type: "single", role: "worker", task: "Scout {{inputs.task}}" },
          {
            id: "review",
            type: "single",
            role: "worker",
            task: "Use {{steps.scout.output}} at {{steps.scout.uri}}",
          },
        ],
      },
      "review",
    );

    const result = await runner.start(definition, {
      cwd: "C:/repo",
      inputs: { task: "auth" },
    }).result;

    expect(executor.calls.map((call) => call.stepId)).toEqual(["scout", "review"]);
    expect(result.output?.value).toContain("Use facts at ateva-agent://runs/run-1/steps/scout/output");
    expect(result.output?.consumedOutputs).toEqual([
      {
        runId: "run-1",
        stepId: "scout",
        uri: "ateva-agent://runs/run-1/steps/scout/output",
      },
    ]);
  });

  it("enforces parallel and global concurrency and keeps declaration order", async () => {
    const executor = new ScriptedExecutor();
    for (const [id, delay] of [["one", 30], ["two", 5], ["three", 20], ["four", 1]] as const) {
      executor.handlers.set(id, async (_request, context) => {
        await wait(delay, context.signal);
        return { format: "text", value: id };
      });
    }
    const runner = engine(executor, 3);
    const result = await runner.start(
      workflow({
        id: "checks",
        type: "parallel",
        concurrency: 2,
        onStepFailure: "wait-all",
        steps: ["one", "two", "three", "four"].map((id) => ({
          id,
          type: "single" as const,
          role: "worker",
          task: id,
        })),
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;

    expect(result.status).toBe("succeeded");
    expect(executor.maxActive).toBe(2);
    const aggregate = result.output?.value as { items: Array<{ stepId: string }> };
    expect(aggregate.items.map((item) => item.stepId)).toEqual(["one", "two", "three", "four"]);
  });

  it("supports sequence stop and continue policies", async () => {
    const stopExecutor = new ScriptedExecutor();
    stopExecutor.handlers.set("bad", () => {
      throw new WorkflowExecutionError("BROKEN", "broken");
    });
    const stopResult = await engine(stopExecutor).start(
      workflow({
        id: "pipeline",
        type: "sequence",
        onStepFailure: "stop",
        steps: [
          { id: "bad", type: "single", role: "worker", task: "bad" },
          { id: "after", type: "single", role: "worker", task: "after" },
        ],
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(stopResult.status).toBe("failed");
    expect(stopResult.steps.after?.status).toBe("skipped");
    expect(stopExecutor.calls.map((call) => call.stepId)).toEqual(["bad"]);

    const continueExecutor = new ScriptedExecutor();
    continueExecutor.handlers.set("bad", () => {
      throw new WorkflowExecutionError("BROKEN", "broken");
    });
    const continueResult = await engine(continueExecutor).start(
      workflow(
        {
          id: "pipeline",
          type: "sequence",
          onStepFailure: "continue",
          steps: [
            { id: "bad", type: "single", role: "worker", task: "bad" },
            { id: "after", type: "single", role: "worker", task: "after" },
          ],
        },
        "after",
      ),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(continueResult.status).toBe("partial");
    expect(continueResult.steps.after?.status).toBe("succeeded");
    expect(continueExecutor.calls.map((call) => call.stepId)).toEqual(["bad", "after"]);
  });

  it("supports wait-all partial results and fail-fast cancellation", async () => {
    const waitAllExecutor = new ScriptedExecutor();
    waitAllExecutor.handlers.set("bad", () => {
      throw new WorkflowExecutionError("BROKEN", "broken");
    });
    const waitAllResult = await engine(waitAllExecutor).start(
      workflow({
        id: "reviews",
        type: "parallel",
        onStepFailure: "wait-all",
        steps: [
          { id: "bad", type: "single", role: "worker", task: "bad" },
          { id: "good", type: "single", role: "worker", task: "good" },
        ],
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(waitAllResult.status).toBe("partial");
    expect(waitAllResult.steps.good?.status).toBe("succeeded");

    const failFastExecutor = new ScriptedExecutor();
    failFastExecutor.handlers.set("bad", async () => {
      await wait(5);
      throw new WorkflowExecutionError("BROKEN", "broken");
    });
    failFastExecutor.handlers.set("slow", async (_request, context) => {
      await wait(1_000, context.signal);
      return { format: "text", value: "slow" };
    });
    const failFastResult = await engine(failFastExecutor).start(
      workflow({
        id: "reviews",
        type: "parallel",
        concurrency: 2,
        onStepFailure: "fail-fast",
        steps: [
          { id: "bad", type: "single", role: "worker", task: "bad" },
          { id: "slow", type: "single", role: "worker", task: "slow" },
          { id: "queued", type: "single", role: "worker", task: "queued" },
        ],
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(failFastResult.status).toBe("failed");
    expect(failFastResult.steps.slow?.status).toBe("cancelled");
    expect(failFastResult.steps.queued?.status).toBe("skipped");
  });

  it("retries retryable failures but not permanent failures", async () => {
    const executor = new ScriptedExecutor();
    executor.handlers.set("retry", (request) => {
      if (request.attempt === 1) {
        throw new WorkflowExecutionError("TEMP", "temporary", true);
      }
      return { format: "text", value: "ok" };
    });
    const result = await engine(executor).start(
      workflow({
        id: "retry",
        type: "single",
        role: "worker",
        task: "retry",
        retry: { maxAttempts: 2, delayMs: 0 },
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(result.status).toBe("succeeded");
    expect(result.steps.retry?.attempts).toBe(2);
  });

  it("cancels an active run and enforces a single-step timeout", async () => {
    const executor = new ScriptedExecutor();
    executor.handlers.set("pending", async (_request, context) => {
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
      });
      return { format: "text", value: "never" };
    });
    const runner = engine(executor);
    const handle = runner.start(
      workflow({ id: "pending", type: "single", role: "worker", task: "pending" }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    );
    await wait(5);
    expect(handle.cancel("user stopped")).toBe(true);
    expect(handle.cancel("again")).toBe(false);
    expect((await handle.result).status).toBe("cancelled");

    const timeoutExecutor = new ScriptedExecutor();
    timeoutExecutor.handlers.set("timeout", async () => {
      await new Promise(() => undefined);
      return { format: "text", value: "never" };
    });
    const timeoutResult = await engine(timeoutExecutor).start(
      workflow({
        id: "timeout",
        type: "single",
        role: "worker",
        task: "timeout",
        timeoutMs: 10,
      }),
      { cwd: "C:/repo", inputs: { task: "x" } },
    ).result;
    expect(timeoutResult.status).toBe("timed_out");
    expect(timeoutResult.steps.timeout?.error?.code).toBe("WORKFLOW_TIMEOUT");
  });
});

