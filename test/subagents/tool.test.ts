import { describe, expect, it, vi } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import { createSubagentTool } from "../../src/subagents/tool.js";
import type { SubagentInvocation } from "../../src/subagents/types.js";

describe("Ateva subagent tool", () => {
  it("rejects mixed or incomplete execution modes before invoking a child", async () => {
    const invoke = vi.fn(async (): Promise<SubagentInvocation> => ({ output: "must not run" }));
    const tool = createSubagentTool(new SubagentOrchestrator({ invoke }));

    await expect(
      tool.execute(
        "call-1",
        {
          agent: "scout",
          tasks: [{ agent: "reviewer", task: "review" }],
        },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/exactly one subagent mode/iu);
    await expect(
      tool.execute(
        "call-2",
        { agent: "scout" },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/requires exactly one of task or packet/iu);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("returns a branded tool result for a valid single task", async () => {
    const tool = createSubagentTool(
      new SubagentOrchestrator({
        invoke: async ({ agent, task }) => ({ output: `${agent}:${task}` }),
      }),
    );

    const result = await tool.execute(
      "call-3",
      { agent: "scout", task: "inspect" },
      undefined,
      undefined,
      {} as never,
    );
    expect(result.content).toEqual([{ type: "text", text: "scout:inspect" }]);
    expect(result.details?.result?.succeeded).toBe(true);
  });
});
