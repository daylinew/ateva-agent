import { describe, expect, it } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type { SubagentInvokeOptions, SubagentInvoker } from "../../src/subagents/types.js";

describe("SubagentOrchestrator", () => {
  it("runs one isolated task", async () => {
    const invoker = new FakeInvoker(async ({ agent, task }) => ({ output: `${agent}:${task}`, sessionId: "child-1" }));
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.single({ agent: "scout", task: "find CAN parsing" });

    expect(result.succeeded).toBe(true);
    expect(result.output).toBe("scout:find CAN parsing");
    expect(result.results[0]?.sessionId).toBe("child-1");
  });

  it("keeps parallel results ordered while enforcing concurrency", async () => {
    let active = 0;
    let peak = 0;
    const invoker = new FakeInvoker(async ({ task }) => {
      active += 1;
      peak = Math.max(peak, active);
      await delay(task === "slow" ? 30 : 5);
      active -= 1;
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, { maxConcurrency: 2 });

    const result = await orchestrator.parallel([
      { agent: "scout", task: "slow" },
      { agent: "reviewer", task: "fast-a" },
      { agent: "verifier", task: "fast-b" },
    ]);

    expect(peak).toBe(2);
    expect(result.results.map((item) => item.output)).toEqual(["slow", "fast-a", "fast-b"]);
    expect(result.succeeded).toBe(true);
  });

  it("injects the previous output into a chain and stops on failure", async () => {
    const seen: string[] = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      seen.push(task);
      if (task.includes("reject")) throw new Error("review rejected");
      return { output: task === "inspect" ? "evidence" : "ok" };
    });
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.chain([
      { agent: "scout", task: "inspect" },
      { agent: "reviewer", task: "reject {previous}" },
      { agent: "worker", task: "must not run" },
    ]);

    expect(seen).toEqual(["inspect", "reject evidence"]);
    expect(result.succeeded).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[1]?.status).toBe("failed");
  });

  it("limits the public chain API to 64 steps", async () => {
    let invocationCount = 0;
    const invoker = new FakeInvoker(async ({ task }) => {
      invocationCount += 1;
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker);
    const tasks = Array.from({ length: 64 }, (_, index) => ({
      agent: "worker",
      task: `step-${index}`,
    }));

    const accepted = await orchestrator.chain(tasks);
    expect(accepted.results).toHaveLength(64);
    expect(invocationCount).toBe(64);

    await expect(
      orchestrator.chain([...tasks, { agent: "worker", task: "step-64" }]),
    ).rejects.toThrow("at most 64 tasks");
    expect(invocationCount).toBe(64);
  });

  it("cancels a child when its timeout expires", async () => {
    const invoker = new FakeInvoker(({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    );
    const orchestrator = new SubagentOrchestrator(invoker, { defaultTimeoutMs: 10 });

    const result = await orchestrator.single({ agent: "scout", task: "wait" });

    expect(result.succeeded).toBe(false);
    expect(result.results[0]?.status).toBe("timed_out");
  });
});

class FakeInvoker implements SubagentInvoker {
  constructor(readonly handler: (options: SubagentInvokeOptions) => Promise<{ output: string; sessionId?: string }>) {}

  invoke(options: SubagentInvokeOptions): Promise<{ output: string; sessionId?: string }> {
    return this.handler(options);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
