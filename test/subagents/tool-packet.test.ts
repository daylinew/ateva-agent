import { describe, expect, it, vi } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import { createSubagentTool } from "../../src/subagents/tool.js";
import type { SubagentInvocation } from "../../src/subagents/types.js";

describe("ATEVA Agent subagent packet tool input", () => {
  it("delegates a structured packet and enforces its JSON output contract", async () => {
    const invoke = vi.fn(async (): Promise<SubagentInvocation> => ({
      output: '{"summary":"decoder bounds are safe","findingCount":0}',
    }));
    const tool = createSubagentTool(new SubagentOrchestrator({ invoke }));

    const result = await tool.execute(
      "packet-call",
      {
        agent: "automotive-reviewer",
        packet: {
          objective: "Review the UDS decoder",
          scope: { paths: ["src/uds/decoder.c"], symbols: ["DecodeDtc"] },
          constraints: ["Read only"],
          contextRefs: [{ kind: "file", value: "docs/uds.md" }],
          acceptanceCriteria: ["Every finding includes evidence"],
        },
        outputContract: {
          format: "json",
          required: ["summary", "findingCount"],
          properties: {
            summary: { type: "string" },
            findingCount: { type: "integer" },
          },
        },
      },
      undefined,
      undefined,
      {} as never,
    );

    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        task: "Review the UDS decoder",
        packet: expect.objectContaining({ objective: "Review the UDS decoder" }),
        outputContract: expect.objectContaining({ format: "json" }),
      }),
    );
    expect(result.details?.result?.results[0]?.structuredOutput).toEqual({
      summary: "decoder bounds are safe",
      findingCount: 0,
    });
  });

  it("rejects task and packet together before invoking a child", async () => {
    const invoke = vi.fn(async (): Promise<SubagentInvocation> => ({ output: "must not run" }));
    const tool = createSubagentTool(new SubagentOrchestrator({ invoke }));

    await expect(
      tool.execute(
        "invalid-packet-call",
        {
          agent: "scout",
          task: "legacy",
          packet: { objective: "packet" },
        },
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/exactly one of task or packet/iu);
    expect(invoke).not.toHaveBeenCalled();
  });
});
