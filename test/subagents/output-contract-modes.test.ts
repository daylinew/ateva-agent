import { describe, expect, it } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type {
  SubagentInvocation,
  SubagentInvokeOptions,
  SubagentInvoker,
  SubagentOutputContract,
} from "../../src/subagents/types.js";

describe("Subagent output contracts across orchestration modes", () => {
  it("keeps parallel ordering while marking only invalid contracted output failed", async () => {
    const invoker = new FakeInvoker(async ({ task }) => ({
      output: task === "valid" ? '{"summary":"ok"}' : "not JSON",
    }));
    const orchestrator = new SubagentOrchestrator(invoker);
    const contract = {
      format: "json",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    } satisfies SubagentOutputContract;

    const result = await orchestrator.parallel([
      { agent: "reviewer-a", task: "valid", outputContract: contract },
      { agent: "reviewer-b", task: "invalid", outputContract: contract },
    ]);

    expect(result.succeeded).toBe(false);
    expect(result.results.map(({ agent, status }) => [agent, status])).toEqual([
      ["reviewer-a", "succeeded"],
      ["reviewer-b", "failed"],
    ]);
    expect(result.results[0]).toMatchObject({ structuredOutput: { summary: "ok" } });
    expect(result.results[1]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.output).toContain("Parallel: 1/2 succeeded");
  });

  it("preserves each output contract through a chain and stops on a contract violation", async () => {
    const seen: string[] = [];
    const invoker = new FakeInvoker(async ({ task }) => {
      seen.push(task);
      return {
        output: task === "inspect" ? '{"evidence":"CAN parser"}' : "reviewer added prose",
      };
    });
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.chain([
      {
        agent: "scout",
        task: "inspect",
        outputContract: {
          format: "json",
          required: ["evidence"],
          properties: { evidence: { type: "string" } },
        },
      },
      {
        agent: "reviewer",
        task: "review {previous}",
        outputContract: {
          format: "json",
          required: ["summary"],
          properties: { summary: { type: "string" } },
        },
      },
      { agent: "worker", task: "must not run" },
    ]);

    expect(seen).toEqual(["inspect", 'review {"evidence":"CAN parser"}']);
    expect(result.succeeded).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]).toMatchObject({
      status: "succeeded",
      structuredOutput: { evidence: "CAN parser" },
    });
    expect(result.results[1]?.status).toBe("failed");
    expect(result.results[1]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.output).toContain("Chain stopped at step 2 (reviewer)");
  });

  it("passes a valid structured result through the last chain step", async () => {
    const invoker = new FakeInvoker(async ({ task }) => ({
      output:
        task === "gather"
          ? '{"evidence":"ISR writes shared state"}'
          : '{"summary":"volatile is insufficient synchronization"}',
    }));
    const orchestrator = new SubagentOrchestrator(invoker);

    const result = await orchestrator.chain([
      {
        agent: "scout",
        task: "gather",
        outputContract: {
          format: "json",
          required: ["evidence"],
          properties: { evidence: { type: "string" } },
        },
      },
      {
        agent: "reviewer",
        task: "review {previous}",
        outputContract: {
          format: "json",
          required: ["summary"],
          properties: { summary: { type: "string" } },
        },
      },
    ]);

    expect(result.succeeded).toBe(true);
    expect(result.output).toBe('{"summary":"volatile is insufficient synchronization"}');
    expect(result.results[1]).toMatchObject({
      status: "succeeded",
      structuredOutput: { summary: "volatile is insufficient synchronization" },
    });
  });
});

class FakeInvoker implements SubagentInvoker {
  constructor(readonly handler: (options: SubagentInvokeOptions) => Promise<SubagentInvocation>) {}

  invoke(options: SubagentInvokeOptions): Promise<SubagentInvocation> {
    return this.handler(options);
  }
}
