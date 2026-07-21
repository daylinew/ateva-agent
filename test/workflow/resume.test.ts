import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AtevaWorkflowEngine } from "../../src/workflow/engine.js";
import { InMemoryRoleRegistry } from "../../src/workflow/registry.js";
import { WorkflowRunStore } from "../../src/workflow/run-store.js";
import { ATEVA_WORKFLOW_API_VERSION, type AgentExecutor, type WorkflowDefinition } from "../../src/workflow/types.js";

const role = {
  apiVersion: ATEVA_WORKFLOW_API_VERSION,
  kind: "AgentRole" as const,
  metadata: { name: "worker", displayName: "Worker", version: "1.0.0" },
  spec: { description: "test", instructions: "test", tools: [], defaultTimeoutMs: 1_000 },
};

const definition: WorkflowDefinition = {
  apiVersion: ATEVA_WORKFLOW_API_VERSION,
  kind: "Workflow",
  metadata: { name: "resume-test", displayName: "Resume", version: "1.0.0" },
  spec: {
    root: {
      id: "root",
      type: "sequence",
      steps: [
        { id: "first", type: "single", role: "worker", task: "first" },
        { id: "second", type: "single", role: "worker", task: "second" },
      ],
    },
    result: { step: "second" },
  },
};

describe("workflow checkpoint resume", () => {
  const roots: string[] = [];
  afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

  it("reuses successful steps and requires side-effect confirmation", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-workflow-resume-"));
    roots.push(root);
    const store = new WorkflowRunStore(join(root, "runs.sqlite"));
    const calls: string[] = [];
    const firstExecutor: AgentExecutor = {
      async execute(request) {
        calls.push(request.stepId);
        if (request.stepId === "second") throw new Error("interrupted side effect");
        return { format: "text", value: "first complete" };
      },
    };
    const roles = new InMemoryRoleRegistry([role]);
    const firstEngine = new AtevaWorkflowEngine({ executor: firstExecutor, roles, runStore: store });
    const first = await firstEngine.start(definition, { cwd: root }).result;
    expect(first.status).toBe("failed");
    const stored = store.get(first.runId)!;

    const resumedCalls: string[] = [];
    const resumedEngine = new AtevaWorkflowEngine({
      roles,
      runStore: store,
      executor: { async execute(request) { resumedCalls.push(request.stepId); return { format: "text", value: "done" }; } },
    });
    expect(() => resumedEngine.resume(stored, { confirmSideEffects: false })).toThrow("side effects");
    const result = await resumedEngine.resume(stored, { confirmSideEffects: true }).result;
    expect(result.status).toBe("succeeded");
    expect(resumedCalls).toEqual(["second"]);
    expect(store.listEvents(first.runId).some((event) => event.event.type === "ateva.workflow.run.resumed")).toBe(true);
    store.close();
  });
});
