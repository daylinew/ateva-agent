import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkflowRunStore } from "../../src/workflow/run-store.js";
import {
  ATEVA_WORKFLOW_API_VERSION,
  type WorkflowDefinition,
  type WorkflowRunResult,
  type WorkflowRunSnapshot,
} from "../../src/workflow/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ),
  );
});

describe("WorkflowRunStore", () => {
  it("persists run snapshots, results, and ordered events across restarts", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-run-store-"));
    temporaryDirectories.push(root);
    const file = join(root, "workflow-runs.sqlite");
    const definition = workflow();
    const running: WorkflowRunSnapshot = {
      runId: "run-1",
      workflowName: "review",
      status: "running",
      steps: {},
      startedAt: "2026-07-17T06:00:00.000Z",
    };
    const store = new WorkflowRunStore(file, { now: () => 100 });
    store.startRun({
      cwd: "D:/repo",
      definition,
      inputs: { topic: "brakes" },
      snapshot: running,
    });
    store.recordEvent({
      type: "ateva.workflow.run.started",
      runId: "run-1",
      workflowName: "review",
    }, running);

    const result: WorkflowRunResult = {
      runId: "run-1",
      workflowName: "review",
      status: "succeeded",
      steps: {},
      startedAt: running.startedAt,
      finishedAt: "2026-07-17T06:00:01.000Z",
    };
    const completed: WorkflowRunSnapshot = {
      ...running,
      status: "succeeded",
      finishedAt: result.finishedAt,
    };
    store.recordEvent({ type: "ateva.workflow.run.completed", result }, completed);
    store.close();

    const reopened = new WorkflowRunStore(file);
    try {
      expect(reopened.get("run-1")).toMatchObject({
        cwd: "D:/repo",
        inputs: { topic: "brakes" },
        snapshot: { status: "succeeded" },
        result: { status: "succeeded" },
      });
      expect(reopened.list({ status: "succeeded" })).toHaveLength(1);
      expect(reopened.listEvents("run-1").map((entry) => entry.event.type)).toEqual([
        "ateva.workflow.run.started",
        "ateva.workflow.run.completed",
      ]);
      expect(reopened.delete("run-1")).toBe(true);
      expect(reopened.listEvents("run-1")).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it("rejects duplicate run ids without replacing recorded state", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-run-store-"));
    temporaryDirectories.push(root);
    const store = new WorkflowRunStore(join(root, "runs.sqlite"));
    const snapshot: WorkflowRunSnapshot = {
      runId: "duplicate",
      workflowName: "review",
      status: "running",
      steps: {},
      startedAt: "2026-07-17T06:00:00.000Z",
    };
    const input = {
      cwd: "D:/repo",
      definition: workflow(),
      inputs: {},
      snapshot,
    };
    try {
      store.startRun(input);
      expect(() => store.startRun(input)).toThrow();
      expect(store.list()).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

function workflow(): WorkflowDefinition {
  return {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: { name: "review", displayName: "Review", version: "1.0.0" },
    spec: {
      root: { id: "review", type: "single", role: "worker", task: "Review" },
      result: { step: "review" },
    },
  };
}
