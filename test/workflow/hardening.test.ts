import { describe, expect, it } from "vitest";

import { AtevaWorkflowEngine } from "../../src/workflow/engine.js";
import { InMemoryRoleRegistry } from "../../src/workflow/registry.js";
import {
  ATEVA_WORKFLOW_API_VERSION,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AgentExecutor,
  type JsonValue,
  type RoleDefinition,
  type RoleRegistry,
  type SingleStep,
  type WorkflowDefinition,
  type WorkflowNode,
} from "../../src/workflow/types.js";

const role: RoleDefinition = {
  apiVersion: ATEVA_WORKFLOW_API_VERSION,
  kind: "AgentRole",
  metadata: { name: "worker", displayName: "Worker", version: "1.0.0" },
  spec: {
    description: "Test worker",
    instructions: "original instructions",
    tools: ["code.read"],
    defaultTimeoutMs: 1_000,
  },
};

function workflow(root: WorkflowNode, resultStep = root.id): WorkflowDefinition {
  return {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: { name: "hardening", displayName: "Hardening", version: "1.0.0" },
    spec: {
      inputs: { task: { type: "string", required: true } },
      root,
      result: { step: resultStep },
    },
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("workflow runtime hardening", () => {
  it("snapshots workflow definitions, inputs, and roles before execution", async () => {
    const mutableRole = structuredClone(role);
    const roles: RoleRegistry = {
      get: (roleId) => (roleId === "worker" ? mutableRole : undefined),
      has: (roleId) => roleId === "worker",
    };
    const executor: AgentExecutor = {
      execute: async (request) => ({
        format: "text",
        value: `${request.renderedTask}|${request.role.spec.instructions}`,
      }),
    };
    const runner = new AtevaWorkflowEngine({
      executor,
      roles,
      createRunId: () => "snapshot-run",
    });
    const definition = workflow({
      id: "work",
      type: "single",
      role: "worker",
      task: "Do {{inputs.task}}",
    });
    const inputs: Record<string, JsonValue> = { task: "original task" };

    const handle = runner.start(definition, { cwd: "C:/repo", inputs });
    (definition.spec.root as SingleStep).task = "mutated task";
    inputs.task = "mutated input";
    mutableRole.spec.instructions = "mutated instructions";

    const result = await handle.result;
    expect(result.output?.value).toBe("Do original task|original instructions");
  });

  it("isolates mutable listener events from workflow state and control flow", async () => {
    const calls: string[] = [];
    const executor: AgentExecutor = {
      execute: async (request) => {
        calls.push(request.stepId);
        return { format: "text", value: request.stepId };
      },
    };
    const runner = new AtevaWorkflowEngine({
      executor,
      roles: new InMemoryRoleRegistry([role]),
      createRunId: () => "listener-run",
    });
    const handle = runner.start(
      workflow(
        {
          id: "pipeline",
          type: "sequence",
          steps: [
            { id: "first", type: "single", role: "worker", task: "first" },
            { id: "second", type: "single", role: "worker", task: "second" },
          ],
        },
        "second",
      ),
      { cwd: "C:/repo", inputs: { task: "unused" } },
    );
    handle.subscribe((event) => {
      if (event.type === "ateva.workflow.step.completed" && event.step.stepId === "first") {
        event.step.status = "failed";
        if (event.step.output !== undefined) event.step.output.value = "listener mutation";
      }
    });

    const result = await handle.result;
    expect(result.status).toBe("succeeded");
    expect(result.steps.first?.status).toBe("succeeded");
    expect(result.steps.first?.output?.value).toBe("first");
    expect(calls).toEqual(["first", "second"]);
  });

  it("returns detached run snapshots and can discard completed history", async () => {
    const executor: AgentExecutor = {
      execute: async () => ({ format: "text", value: "ok" }),
    };
    const retained = new AtevaWorkflowEngine({
      executor,
      roles: new InMemoryRoleRegistry([role]),
      createRunId: () => "retained-run",
    });
    const retainedHandle = retained.start(
      workflow({ id: "work", type: "single", role: "worker", task: "work" }),
      { cwd: "C:/repo", inputs: { task: "unused" } },
    );
    await retainedHandle.result;

    const snapshot = retained.get(retainedHandle.runId);
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) throw new Error("expected a retained snapshot");
    snapshot.status = "failed";
    if (snapshot.steps.work !== undefined) snapshot.steps.work.status = "failed";
    expect(retained.get(retainedHandle.runId)?.status).toBe("succeeded");
    expect(retained.get(retainedHandle.runId)?.steps.work?.status).toBe("succeeded");

    const discarded = new AtevaWorkflowEngine({
      executor,
      roles: new InMemoryRoleRegistry([role]),
      maxCompletedRuns: 0,
      createRunId: () => "discarded-run",
    });
    const discardedHandle = discarded.start(
      workflow({ id: "work", type: "single", role: "worker", task: "work" }),
      { cwd: "C:/repo", inputs: { task: "unused" } },
    );
    await discardedHandle.result;
    expect(discarded.get(discardedHandle.runId)).toBeUndefined();
  });

  it("rejects prototype-reserved workflow input names", () => {
    const runner = new AtevaWorkflowEngine({
      executor: { execute: async () => ({ format: "text", value: "ok" }) },
      roles: new InMemoryRoleRegistry([role]),
    });
    const definition = workflow({
      id: "work",
      type: "single",
      role: "worker",
      task: "{{inputs.toString}}",
    });
    definition.spec.inputs = {
      toString: { type: "string", required: true },
    } as NonNullable<WorkflowDefinition["spec"]["inputs"]>;

    expect(runner.validate(definition).map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["INPUT_NAME", "TEMPLATE_INPUT_UNKNOWN"]),
    );
  });

  it("quarantines a timed-out non-cooperative executor until it settles", async () => {
    const calls: string[] = [];
    let settleFirst!: (value: AgentExecutionResult) => void;
    const firstExecution = new Promise<AgentExecutionResult>((resolve) => {
      settleFirst = resolve;
    });
    const executor: AgentExecutor = {
      execute: async (request: AgentExecutionRequest) => {
        calls.push(request.stepId);
        if (request.stepId === "first") return await firstExecution;
        return { format: "text", value: "second done" };
      },
    };
    let runNumber = 0;
    const runner = new AtevaWorkflowEngine({
      executor,
      roles: new InMemoryRoleRegistry([role]),
      maxConcurrentAgents: 1,
      createRunId: () => `quarantine-${++runNumber}`,
    });
    const first = runner.start(
      workflow({
        id: "first",
        type: "single",
        role: "worker",
        task: "first",
        timeoutMs: 5,
      }),
      { cwd: "C:/repo", inputs: { task: "unused" } },
    );
    expect((await first.result).status).toBe("timed_out");

    const second = runner.start(
      workflow({ id: "second", type: "single", role: "worker", task: "second" }),
      { cwd: "C:/repo", inputs: { task: "unused" } },
    );
    await wait(15);
    expect(calls).toEqual(["first"]);

    settleFirst({ format: "text", value: "late result" });
    expect((await second.result).status).toBe("succeeded");
    expect(calls).toEqual(["first", "second"]);
  });
});
