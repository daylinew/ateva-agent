import { describe, expect, it, vi } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type { SubagentInvocation, SubagentInvokeOptions, SubagentInvoker } from "../../src/subagents/types.js";

describe("SubagentOrchestrator cancellation", () => {
  it("does not call the invoker when already cancelled", async () => {
    const invoke = vi.fn(async (): Promise<SubagentInvocation> => ({ output: "must not run" }));
    const controller = new AbortController();
    controller.abort(new Error("cancelled before start"));

    const result = await new SubagentOrchestrator({ invoke }).single(
      { agent: "scout", task: "inspect" },
      { signal: controller.signal },
    );

    expect(invoke).not.toHaveBeenCalled();
    expect(result.results[0]?.status).toBe("aborted");
    expect(result.results[0]?.error).toContain("cancelled before start");
  });

  it("does not start queued parallel tasks after cancellation and keeps result order", async () => {
    const started: string[] = [];
    const invoker = new FakeInvoker(
      (options) =>
        new Promise((resolve) => {
          started.push(options.task);
          options.signal?.addEventListener(
            "abort",
            () => resolve({ output: `late success: ${options.task}` }),
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const orchestrator = new SubagentOrchestrator(invoker, { maxConcurrency: 2 });
    const tasks = Array.from({ length: 5 }, (_, index) => ({ agent: "scout", task: `task-${index}` }));

    const pending = orchestrator.parallel(tasks, { signal: controller.signal });
    await waitUntil(() => started.length === 2);
    controller.abort(new Error("stop parallel work"));
    const result = await pending;

    expect(started).toEqual(["task-0", "task-1"]);
    expect(result.results.map((item) => item.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.results.map((item) => item.task)).toEqual(tasks.map((item) => item.task));
    expect(result.results.map((item) => item.status)).toEqual([
      "aborted",
      "aborted",
      "aborted",
      "aborted",
      "aborted",
    ]);
  });

  it("times out even when the invoker ignores the signal and later succeeds", async () => {
    const invoker = new FakeInvoker(async () => {
      await delay(30);
      return { output: "late success" };
    });
    const orchestrator = new SubagentOrchestrator(invoker, { defaultTimeoutMs: 5 });

    const result = await orchestrator.single({ agent: "scout", task: "wait" });

    expect(result.results[0]?.status).toBe("timed_out");
    expect(result.results[0]?.output).toBe("");
    await delay(35);
    expect(result.results[0]?.status).toBe("timed_out");
  });

  it("handles a late invoker rejection after returning an aborted result", async () => {
    let rejectInvocation: ((error: Error) => void) | undefined;
    let invoked = false;
    const invoker = new FakeInvoker(
      () =>
        new Promise((_resolve, reject) => {
          invoked = true;
          rejectInvocation = reject;
        }),
    );
    const controller = new AbortController();
    const pending = new SubagentOrchestrator(invoker).single(
      { agent: "scout", task: "wait" },
      { signal: controller.signal },
    );
    await waitUntil(() => invoked);

    controller.abort(new Error("cancelled"));
    const result = await pending;
    expect(result.results[0]?.status).toBe("aborted");

    rejectInvocation?.(new Error("late rejection"));
    await delay(0);
  });
});

class FakeInvoker implements SubagentInvoker {
  constructor(readonly handler: (options: SubagentInvokeOptions) => Promise<SubagentInvocation>) {}

  invoke(options: SubagentInvokeOptions): Promise<SubagentInvocation> {
    return this.handler(options);
  }
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test condition.");
    await delay(1);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
