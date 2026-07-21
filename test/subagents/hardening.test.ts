import { describe, expect, it, vi } from "vitest";

import { resolveSubagentTask } from "../../src/subagents/contracts.js";
import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import { createSubagentTool } from "../../src/subagents/tool.js";
import type {
  SubagentInvocation,
  SubagentInvokeOptions,
  SubagentInvoker,
  SubagentTask,
} from "../../src/subagents/types.js";

describe("Subagent hardening", () => {
  it("inserts chain output literally even when it contains replacement tokens", async () => {
    const previous = "$& $` $' $$";
    const seen: string[] = [];
    const orchestrator = new SubagentOrchestrator(
      new FakeInvoker(async ({ task }) => {
        seen.push(task);
        return { output: task === "produce" ? previous : "done" };
      }),
    );

    const result = await orchestrator.chain([
      { agent: "scout", task: "produce" },
      { agent: "reviewer", task: "review {previous}" },
    ]);

    expect(result.succeeded).toBe(true);
    expect(seen).toEqual(["produce", `review ${previous}`]);
  });

  it("preserves completed chain results when interpolation exceeds packet limits", async () => {
    const oversized = "x".repeat(16 * 1024 + 1);
    const orchestrator = new SubagentOrchestrator(
      new FakeInvoker(async ({ task }) => ({ output: task === "produce" ? oversized : "must not run" })),
    );

    const result = await orchestrator.chain([
      { agent: "scout", task: "produce" },
      { agent: "reviewer", task: "{previous}" },
    ]);

    expect(result.succeeded).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]?.status).toBe("succeeded");
    expect(result.results[1]).toMatchObject({ status: "failed", output: "" });
    expect(result.results[1]?.error).toMatch(/interpolation failed.*objective.*16384/iu);
  });

  it.each([
    ["non-finite number", '{"score":1e999}', "number", "score"],
    ["unsafe integer", '{"count":9007199254740993}', "integer", "count"],
  ] as const)("rejects a %s before exposing structured output", async (_name, output, type, field) => {
    const orchestrator = new SubagentOrchestrator(
      new FakeInvoker(async () => ({ output })),
    );
    const result = await orchestrator.single({
      agent: "reviewer",
      task: "return JSON",
      outputContract: {
        format: "json",
        required: [field],
        properties: { [field]: { type } },
      },
    });

    expect(result.succeeded).toBe(false);
    expect(result.results[0]?.error).toContain(field);
    expect(result.results[0]).not.toHaveProperty("structuredOutput");
  });

  it("rejects unknown packet and contract fields in the public SDK path", () => {
    expect(() =>
      resolveSubagentTask({
        agent: "reviewer",
        packet: {
          objective: "review",
          acceptanceCritera: ["typo must not disappear"],
        },
      } as unknown as SubagentTask),
    ).toThrow(/unknown field 'acceptanceCritera'/iu);

    expect(() =>
      resolveSubagentTask({
        agent: "reviewer",
        task: "review",
        outputContract: { format: "text", properties: {} },
      } as unknown as SubagentTask),
    ).toThrow(/unknown field 'properties'/iu);
  });

  it("does not resolve required contract fields through Object.prototype", () => {
    expect(() =>
      resolveSubagentTask({
        agent: "reviewer",
        task: "review",
        outputContract: {
          format: "json",
          required: ["constructor"],
          properties: {},
        },
      }),
    ).toThrow(/required field 'constructor'.*no property definition/iu);
  });

  it("surfaces a single-task contract violation as a failed Pi tool call", async () => {
    const invoke = vi.fn(async (): Promise<SubagentInvocation> => ({ output: "not JSON" }));
    const tool = createSubagentTool(new SubagentOrchestrator({ invoke }));

    await expect(
      tool.execute(
        "failed-contract",
        {
          agent: "reviewer",
          task: "return JSON",
          outputContract: {
            format: "json",
            required: ["summary"],
            properties: { summary: { type: "string" } },
          },
        },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/Subagent output contract validation failed/iu);
  });
});

class FakeInvoker implements SubagentInvoker {
  constructor(readonly handler: (options: SubagentInvokeOptions) => Promise<SubagentInvocation>) {}

  invoke(options: SubagentInvokeOptions): Promise<SubagentInvocation> {
    return this.handler(options);
  }
}
