import { describe, expect, it } from "vitest";

import { AtevaWorkflowEngine } from "../../src/workflow/engine.js";
import { WorkflowExecutionError } from "../../src/workflow/errors.js";
import { InMemoryRoleRegistry } from "../../src/workflow/registry.js";
import {
  ATEVA_WORKFLOW_API_VERSION,
  type AgentExecutionResult,
  type AgentExecutor,
  type RoleDefinition,
  type WorkflowDefinition,
} from "../../src/workflow/types.js";

const role: RoleDefinition = {
  apiVersion: ATEVA_WORKFLOW_API_VERSION,
  kind: "AgentRole",
  metadata: { name: "worker", displayName: "Worker", version: "1.0.0" },
  spec: {
    description: "Guard test worker",
    instructions: "Test only",
    tools: ["code.read"],
    defaultTimeoutMs: 1_000,
  },
};

function definition(options: {
  timeoutMs?: number;
  retry?: { maxAttempts: number; delayMs?: number; on?: Array<"retryable-error" | "timeout"> };
} = {}): WorkflowDefinition {
  return {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: { name: "execution-guard", displayName: "Guard", version: "1.0.0" },
    spec: {
      root: {
        id: "work",
        type: "single",
        role: "worker",
        task: "work",
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.retry === undefined ? {} : { retry: options.retry }),
      },
      result: { step: "work" },
    },
  };
}

function runner(executor: AgentExecutor, createRunId = () => "guard-run"): AtevaWorkflowEngine {
  return new AtevaWorkflowEngine({
    executor,
    roles: new InMemoryRoleRegistry([role]),
    createRunId,
    defaultWorkflowTimeoutMs: 1_000,
  });
}

describe("workflow execution guards", () => {
  it("rejects duplicate active run ids instead of overwriting state", async () => {
    const executor: AgentExecutor = {
      execute: async () => ({ format: "text", value: "ok" }),
    };
    const engine = runner(executor);
    const first = engine.start(definition(), { cwd: "C:/repo" });

    expect(() => engine.start(definition(), { cwd: "C:/repo" })).toThrow(/run id.*already in use/iu);
    expect((await first.result).status).toBe("succeeded");
  });

  it("does not hang or overlap retries when an executor ignores timeout", async () => {
    let calls = 0;
    const never = new Promise<AgentExecutionResult>(() => undefined);
    const executor: AgentExecutor = {
      execute: async () => {
        calls += 1;
        return await never;
      },
    };
    const result = await Promise.race([
      runner(executor).start(
        definition({
          timeoutMs: 5,
          retry: { maxAttempts: 2, delayMs: 0, on: ["timeout"] },
        }),
        { cwd: "C:/repo" },
      ).result,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("workflow result hung")), 100),
      ),
    ]);

    expect(result.status).toBe("timed_out");
    expect(result.steps.work?.attempts).toBe(1);
    expect(calls).toBe(1);
  });

  it("preserves attempt history when cancellation interrupts retry backoff", async () => {
    const executor: AgentExecutor = {
      execute: async () => {
        throw new WorkflowExecutionError("TEMPORARY", "temporary", true);
      },
    };
    const handle = runner(executor).start(
      definition({
        retry: { maxAttempts: 2, delayMs: 1_000, on: ["retryable-error"] },
      }),
      { cwd: "C:/repo" },
    );
    handle.subscribe((event) => {
      if (event.type === "ateva.workflow.step.retrying") handle.cancel("stop retry");
    });

    const result = await handle.result;
    expect(result.status).toBe("cancelled");
    expect(result.steps.work?.status).toBe("cancelled");
    expect(result.steps.work?.attempts).toBe(1);
  });
});
