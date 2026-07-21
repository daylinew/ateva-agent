import { describe, expect, it } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type {
  SubagentInvocation,
  SubagentInvokeOptions,
  SubagentInvoker,
  SubagentOutputContract,
} from "../../src/subagents/types.js";

const reviewContract = {
  format: "json",
  required: ["summary", "findingCount", "safe", "findings"],
  properties: {
    summary: { type: "string" },
    findingCount: { type: "integer" },
    safe: { type: "boolean" },
    findings: { type: "array" },
    metrics: { type: "object" },
    score: { type: "number" },
    note: { type: "null" },
  },
  additionalProperties: false,
} satisfies SubagentOutputContract;

describe("Subagent structured output contracts", () => {
  it("keeps explicit text output backward compatible", async () => {
    const orchestrator = orchestratorReturning("plain review result");

    const result = await orchestrator.single({
      agent: "reviewer",
      task: "review ECU code",
      outputContract: { format: "text" },
    });

    expect(result.succeeded).toBe(true);
    expect(result.output).toBe("plain review result");
    expect(result.results[0]).toMatchObject({
      status: "succeeded",
      output: "plain review result",
    });
    expect(result.results[0]).not.toHaveProperty("structuredOutput");
  });

  it("strictly parses a valid JSON object and exposes its structured value", async () => {
    const raw = [
      "  {",
      '    "summary": "No blocking issue",',
      '    "findingCount": 0,',
      '    "safe": true,',
      '    "findings": [],',
      '    "metrics": {"coverage": 98.5},',
      '    "score": 98.5,',
      '    "note": null',
      "  }  ",
    ].join("\n");
    const orchestrator = orchestratorReturning(raw);

    const result = await orchestrator.single({
      agent: "reviewer",
      task: "return the review contract",
      outputContract: reviewContract,
    });

    expect(result.succeeded).toBe(true);
    expect(result.output).toBe(raw);
    expect(result.results[0]).toMatchObject({
      status: "succeeded",
      structuredOutput: {
        summary: "No blocking issue",
        findingCount: 0,
        safe: true,
        findings: [],
        metrics: { coverage: 98.5 },
        score: 98.5,
        note: null,
      },
    });
  });
});

class FakeInvoker implements SubagentInvoker {
  constructor(readonly handler: (options: SubagentInvokeOptions) => Promise<SubagentInvocation>) {}

  invoke(options: SubagentInvokeOptions): Promise<SubagentInvocation> {
    return this.handler(options);
  }
}

function orchestratorReturning(output: string): SubagentOrchestrator {
  return new SubagentOrchestrator(new FakeInvoker(async () => ({ output })));
}
