import { describe, expect, it } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type {
  SubagentInvocation,
  SubagentInvokeOptions,
  SubagentInvoker,
  SubagentProgressEvent,
} from "../../src/subagents/types.js";

describe("SubagentOrchestrator adversarial isolation", () => {
  it("returns a single-task timeout promptly when the invoker ignores cancellation", async () => {
    const invoker = new FakeInvoker(() => new Promise<SubagentInvocation>(() => {}));
    const orchestrator = new SubagentOrchestrator(invoker, { defaultTimeoutMs: 10 });
    const started = Date.now();

    const result = await orchestrator.single({ agent: "scout", task: "never settles" });

    expect(Date.now() - started).toBeLessThan(250);
    expect(result.results[0]?.status).toBe("timed_out");
    expect(result.results[0]?.output).toBe("");
  });

  it("does not reuse a concurrency slot until an ignoring invoker actually settles", async () => {
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(task);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { output: `late:${task}` };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 2,
      defaultTimeoutMs: 5,
    });

    const pending = orchestrator.parallel([
      { agent: "scout", task: "one", timeoutMs: 5 },
      { agent: "scout", task: "two", timeoutMs: 5 },
      { agent: "scout", task: "three", timeoutMs: 1_000 },
      { agent: "scout", task: "four", timeoutMs: 1_000 },
    ]);
    await waitUntil(() => started.length === 2);
    await delay(15);

    expect(started).toEqual(["one", "two"]);
    expect(peak).toBe(2);

    releases.splice(0, 2).forEach((release) => release());
    await waitUntil(() => started.length === 4);
    expect(peak).toBe(2);
    releases.splice(0).forEach((release) => release());

    const result = await pending;
    expect(result.results.map((item) => item.status)).toEqual([
      "timed_out",
      "timed_out",
      "succeeded",
      "succeeded",
    ]);
    expect(peak).toBe(2);
    await waitUntil(() => active === 0);
  });

  it("times out queued parallel tasks without waiting for occupied permits to settle", async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const seenTimeouts: number[] = [];
    const invoker = new FakeInvoker(async ({ task, timeoutMs }) => {
      started.push(task);
      if (timeoutMs !== undefined) seenTimeouts.push(timeoutMs);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 2,
      defaultTimeoutMs: 15,
    });
    const before = Date.now();

    const result = await orchestrator.parallel(
      ["one", "two", "three", "four"].map((task) => ({ agent: "scout", task })),
    );

    expect(Date.now() - before).toBeLessThan(250);
    expect(started).toEqual(["one", "two"]);
    expect(seenTimeouts.every((timeoutMs) => timeoutMs <= 15)).toBe(true);
    expect(result.results.map((item) => item.status)).toEqual([
      "timed_out",
      "timed_out",
      "timed_out",
      "timed_out",
    ]);

    releases.splice(0).forEach((release) => release());
    await delay(0);
    expect(started).toEqual(["one", "two"]);
  });

  it("times out a queued single task without invoking it", async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      started.push(task);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 1,
      defaultTimeoutMs: 5,
    });

    const occupying = await orchestrator.single({ agent: "scout", task: "occupying" });
    expect(occupying.results[0]?.status).toBe("timed_out");
    const before = Date.now();
    const queued = await orchestrator.single({
      agent: "reviewer",
      task: "queued",
      timeoutMs: 15,
    });

    expect(Date.now() - before).toBeLessThan(250);
    expect(queued.results[0]?.status).toBe("timed_out");
    expect(started).toEqual(["occupying"]);

    releases.shift()?.();
    await delay(0);
    expect(started).toEqual(["occupying"]);
  });

  it("passes only the remaining total budget after waiting for a permit", async () => {
    let releaseBlocker: (() => void) | undefined;
    let secondTimeoutMs: number | undefined;
    const invoker = new FakeInvoker(async ({ task, timeoutMs }) => {
      if (task === "blocker") {
        await new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
      } else {
        secondTimeoutMs = timeoutMs;
      }
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 1,
      defaultTimeoutMs: 1_000,
    });

    const blockerPending = orchestrator.single({ agent: "scout", task: "blocker" });
    await waitUntil(() => releaseBlocker !== undefined);
    const secondPending = orchestrator.single({
      agent: "reviewer",
      task: "after-blocker",
      timeoutMs: 200,
    });
    await delay(30);
    releaseBlocker?.();

    const [blocker, second] = await Promise.all([blockerPending, secondPending]);
    expect(blocker.succeeded).toBe(true);
    expect(second.succeeded).toBe(true);
    expect(secondTimeoutMs).toBeDefined();
    expect(secondTimeoutMs).toBeLessThan(200);
  });

  it("keeps timeout as the first abort cause when parent cancellation follows synchronously", async () => {
    const parent = new AbortController();
    const invoker = new FakeInvoker(
      ({ signal }) =>
        new Promise<SubagentInvocation>(() => {
          signal?.addEventListener(
            "abort",
            () => parent.abort(new Error("parent cancelled after deadline")),
            { once: true },
          );
        }),
    );
    const orchestrator = new SubagentOrchestrator(invoker, { defaultTimeoutMs: 5 });

    const result = await orchestrator.single(
      { agent: "scout", task: "race abort causes" },
      { signal: parent.signal },
    );

    expect(parent.signal.aborted).toBe(true);
    expect(result.results[0]?.status).toBe("timed_out");
    expect(result.results[0]?.error).toContain("timed out after 5ms");
  });

  it("shares a physical permit across consecutive single calls", async () => {
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(task);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 1,
      defaultTimeoutMs: 5,
    });

    const first = await orchestrator.single({ agent: "scout", task: "first" });
    expect(first.results[0]?.status).toBe("timed_out");

    const secondPending = orchestrator.single({
      agent: "reviewer",
      task: "second",
      timeoutMs: 1_000,
    });
    await delay(15);
    expect(started).toEqual(["first"]);

    releases.shift()?.();
    await waitUntil(() => started.length === 2);
    releases.shift()?.();
    const second = await secondPending;

    expect(second.succeeded).toBe(true);
    expect(started).toEqual(["first", "second"]);
    expect(peak).toBe(1);
    await waitUntil(() => active === 0);
  });

  it("shares the concurrency ceiling across overlapping parallel calls", async () => {
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(task);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 2,
      defaultTimeoutMs: 1_000,
    });

    const firstPending = orchestrator.parallel([
      { agent: "scout", task: "first-a" },
      { agent: "scout", task: "first-b" },
    ]);
    const secondPending = orchestrator.parallel([
      { agent: "reviewer", task: "second-a" },
      { agent: "reviewer", task: "second-b" },
    ]);

    await waitUntil(() => started.length === 2);
    await delay(15);
    expect(started).toEqual(["first-a", "first-b"]);
    expect(peak).toBe(2);

    releases.splice(0, 2).forEach((release) => release());
    await waitUntil(() => started.length === 4);
    expect(peak).toBe(2);
    releases.splice(0).forEach((release) => release());

    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first.succeeded).toBe(true);
    expect(second.succeeded).toBe(true);
    expect(peak).toBe(2);
    await waitUntil(() => active === 0);
  });

  it("cancels a queued permit acquisition without invoking the task", async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      started.push(task);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { output: task };
    });
    const orchestrator = new SubagentOrchestrator(invoker, {
      maxConcurrency: 1,
      defaultTimeoutMs: 5,
    });

    const first = await orchestrator.single({ agent: "scout", task: "occupies-permit" });
    expect(first.results[0]?.status).toBe("timed_out");

    const controller = new AbortController();
    const events: string[] = [];
    const queuedPending = orchestrator.single(
      { agent: "reviewer", task: "must-not-start" },
      {
        signal: controller.signal,
        onProgress: (event) => events.push(event.type),
      },
    );
    await delay(0);
    controller.abort(new Error("cancel queued task"));
    const queued = await queuedPending;

    expect(started).toEqual(["occupies-permit"]);
    expect(queued.results[0]?.status).toBe("aborted");
    expect(queued.results[0]?.error).toContain("cancel queued task");
    expect(events).toEqual(["subagent.completed"]);

    releases.shift()?.();
  });

  it("isolates exceptions thrown for started, delta, and completed progress events", async () => {
    const delivered: string[] = [];
    const invoker = new FakeInvoker(async (options) => {
      options.onEvent?.({
        type: "ateva.message.delta",
        sessionId: "child-1",
        text: "streamed",
      });
      return { output: "safe", sessionId: "child-1" };
    });
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.single(
      { agent: "scout", task: "inspect" },
      {
        onProgress: (event) => {
          delivered.push(event.type);
          throw new Error(`observer failed on ${event.type}`);
        },
      },
    );

    expect(result.succeeded).toBe(true);
    expect(result.output).toBe("safe");
    expect(delivered).toEqual([
      "subagent.started",
      "subagent.delta",
      "subagent.completed",
    ]);
  });

  it("gives observers cloned completion results that cannot mutate scheduler state", async () => {
    let completedEvent: Extract<SubagentProgressEvent, { type: "subagent.completed" }> | undefined;
    const invoker = new FakeInvoker(async () => ({ output: "trusted", sessionId: "child-2" }));
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.single(
      { agent: "reviewer", task: "review" },
      {
        onProgress: (event) => {
          if (event.type !== "subagent.completed") return;
          completedEvent = event;
          event.result.output = "observer tampering";
          event.result.status = "failed";
          event.result.sessionId = "forged";
        },
      },
    );

    expect(completedEvent).toBeDefined();
    expect(completedEvent?.result).not.toBe(result.results[0]);
    expect(result.succeeded).toBe(true);
    expect(result.output).toBe("trusted");
    expect(result.results[0]?.status).toBe("succeeded");
    expect(result.results[0]?.sessionId).toBe("child-2");
  });

  it("drops late progress from an invocation isolated after timeout", async () => {
    const events: string[] = [];
    const invoker = new FakeInvoker(async (options) => {
      await delay(25);
      options.onEvent?.({
        type: "ateva.message.delta",
        sessionId: "late-child",
        text: "too late",
      });
      return { output: "late success" };
    });
    const orchestrator = new SubagentOrchestrator(invoker, { defaultTimeoutMs: 5 });

    const result = await orchestrator.single(
      { agent: "scout", task: "wait" },
      { onProgress: (event) => events.push(event.type) },
    );
    await delay(35);

    expect(result.results[0]?.status).toBe("timed_out");
    expect(events).toEqual(["subagent.started", "subagent.completed"]);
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
