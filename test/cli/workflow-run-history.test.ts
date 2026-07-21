import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../../src/cli/app.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { WorkflowRunStore } from "../../src/workflow/run-store.js";
import {
  ATEVA_WORKFLOW_API_VERSION,
  type WorkflowDefinition,
  type WorkflowRunSnapshot,
} from "../../src/workflow/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

describe("workflow run history CLI", () => {
  it("lists and shows persisted runs without invoking an agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-workflow-history-"));
    temporaryDirectories.push(root);
    const configStore = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await configStore.initialize();
    seedRun(configStore.paths.workflowRunsFile);

    const listOutput = writer();
    expect(await runCli(["workflow", "runs", "--status", "running"], {
      cwd: root,
      configStore,
      stdout: listOutput,
      stderr: writer(),
      interactive: false,
    })).toBe(0);
    expect(listOutput.text).toContain("run-history");
    expect(listOutput.text).toContain("review");

    const showOutput = writer();
    expect(await runCli(["workflow", "show", "run-history", "--events", "--json"], {
      cwd: root,
      configStore,
      stdout: showOutput,
      stderr: writer(),
      interactive: false,
    })).toBe(0);
    const payload = JSON.parse(showOutput.text) as {
      run: { snapshot: WorkflowRunSnapshot };
      events: unknown[];
    };
    expect(payload.run.snapshot.status).toBe("running");
    expect(payload.events).toHaveLength(1);
  });
});

function seedRun(file: string): void {
  const store = new WorkflowRunStore(file);
  const snapshot: WorkflowRunSnapshot = {
    runId: "run-history",
    workflowName: "review",
    status: "running",
    steps: {},
    startedAt: "2026-07-17T06:00:00.000Z",
  };
  const definition: WorkflowDefinition = {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: { name: "review", displayName: "Review", version: "1.0.0" },
    spec: {
      root: { id: "review", type: "single", role: "coder", task: "Review" },
      result: { step: "review" },
    },
  };
  try {
    store.startRun({ cwd: "D:/repo", definition, inputs: {}, snapshot });
    store.recordEvent({
      type: "ateva.workflow.run.started",
      runId: snapshot.runId,
      workflowName: snapshot.workflowName,
    }, snapshot);
  } finally {
    store.close();
  }
}

function writer(): { text: string; write(value: string): void } {
  return {
    text: "",
    write(value: string) {
      this.text += value;
    },
  };
}
