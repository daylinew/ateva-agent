import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExecutionRunStore } from "../../src/harness/run-store.js";
import { AtevaHarnessSupervisor } from "../../src/harness/supervisor.js";

describe("execution run durability", () => {
  const roots: string[] = [];
  afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

  it("persists heartbeat, checkpoints, events, and terminal results", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-harness-store-"));
    roots.push(root);
    const store = new ExecutionRunStore(join(root, "runs.sqlite"));
    const supervisor = new AtevaHarnessSupervisor(store);
    const execution = await supervisor.run({
      id: "run-1",
      kind: "test",
      cwd: root,
      request: { task: "verify" },
      policy: { heartbeatIntervalMs: 5, watchdogTimeoutMs: 1_000, maxDurationMs: 2_000 },
      execute: async (context) => {
        context.activity("progress", { value: 1 });
        context.checkpoint({ step: 1 });
        return { ok: true };
      },
    });
    expect(execution.result).toEqual({ ok: true });
    expect(store.get("run-1")).toMatchObject({ status: "succeeded", checkpoint: { step: 1 } });
    expect(store.listEvents("run-1").map((event) => event.type)).toEqual([
      "started", "progress", "checkpoint", "finished",
    ]);
    store.close();
  });

  it("marks expired leases interrupted instead of replaying them", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-harness-recover-"));
    roots.push(root);
    let now = 1_000;
    const store = new ExecutionRunStore(join(root, "runs.sqlite"), { now: () => now });
    store.start({ id: "stale", kind: "agent", cwd: root, request: {} });
    now = 10_000;
    expect(store.recoverStale(5_000)).toEqual(["stale"]);
    expect(store.get("stale")?.status).toBe("interrupted");
    store.close();
  });

  it("returns at the duration limit when an execution ignores its abort signal", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-harness-timeout-"));
    roots.push(root);
    const store = new ExecutionRunStore(join(root, "runs.sqlite"));
    const supervisor = new AtevaHarnessSupervisor(store);
    let executionSignal: AbortSignal | undefined;

    const run = supervisor.run({
      id: "stuck-run",
      kind: "test",
      cwd: root,
      request: { task: "never settles" },
      policy: { heartbeatIntervalMs: 5, watchdogTimeoutMs: 1_000, maxDurationMs: 20 },
      execute: async (context) => {
        executionSignal = context.signal;
        await new Promise<never>(() => undefined);
      },
    });

    await expect(settlesWithin(run)).rejects.toThrow(
      "Execution exceeded its 20ms duration budget.",
    );
    expect(executionSignal?.aborted).toBe(true);
    expect(store.get("stuck-run")).toMatchObject({
      status: "timed_out",
      error: "Execution exceeded its 20ms duration budget.",
    });
    store.close();
  });
});

async function settlesWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Promise did not settle within ${timeoutMs}ms.`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
