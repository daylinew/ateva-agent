import { describe, expect, it } from "vitest";

import { SubagentOrchestrator } from "../../src/subagents/orchestrator.js";
import type {
  SubagentInvocation,
  SubagentInvokeOptions,
  SubagentInvoker,
} from "../../src/subagents/types.js";

describe("Subagent JSON output contract validation", () => {
  it.each([
    {
      name: "Markdown code fences",
      output: '```json\n{"summary":"ok"}\n```',
      expectedError: /valid JSON|single JSON value|exactly one JSON object/iu,
    },
    {
      name: "an explanation after the object",
      output: '{"summary":"ok"}\nThis is the result.',
      expectedError: /valid JSON|single JSON value|exactly one JSON object/iu,
    },
    {
      name: "a top-level array",
      output: "[]",
      expectedError: /top-level.*object|JSON object/iu,
    },
  ])("rejects $name instead of extracting JSON heuristically", async ({ output, expectedError }) => {
    const result = await orchestratorReturning(output).single({
      agent: "reviewer",
      task: "strict response",
      outputContract: {
        format: "json",
        properties: { summary: { type: "string" } },
      },
    });

    expect(result.succeeded).toBe(false);
    expect(result.output).toBe(output);
    expect(result.results[0]).toMatchObject({ status: "failed", output });
    expect(result.results[0]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.results[0]?.error).toMatch(expectedError);
    expect(result.results[0]).not.toHaveProperty("structuredOutput");
  });

  it("rejects missing required fields with an actionable field name", async () => {
    const result = await orchestratorReturning('{"findingCount":0}').single({
      agent: "reviewer",
      task: "required response",
      outputContract: {
        format: "json",
        required: ["summary"],
        properties: {
          summary: { type: "string" },
          findingCount: { type: "integer" },
        },
      },
    });

    expect(result.succeeded).toBe(false);
    expect(result.results[0]?.status).toBe("failed");
    expect(result.results[0]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.results[0]?.error).toMatch(/required.*summary|summary.*required/iu);
  });

  it.each([
    ["string", "summary", '{"summary":42}'],
    ["number", "score", '{"score":"high"}'],
    ["integer", "findingCount", '{"findingCount":1.5}'],
    ["boolean", "safe", '{"safe":"yes"}'],
    ["object", "metrics", '{"metrics":[]}'],
    ["array", "findings", '{"findings":{}}'],
    ["null", "note", '{"note":"none"}'],
  ] as const)("validates %s fields instead of accepting the wrong JSON type", async (type, field, output) => {
    const result = await orchestratorReturning(output).single({
      agent: "reviewer",
      task: "typed response",
      outputContract: {
        format: "json",
        required: [field],
        properties: { [field]: { type } },
      },
    });

    expect(result.succeeded).toBe(false);
    expect(result.results[0]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.results[0]?.error).toContain(field);
    expect(result.results[0]?.error).toContain(type);
  });

  it("rejects undeclared top-level fields by default", async () => {
    const result = await orchestratorReturning(
      '{"summary":"ok","internal":"must not leak"}',
    ).single({
      agent: "reviewer",
      task: "closed response",
      outputContract: {
        format: "json",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });

    expect(result.succeeded).toBe(false);
    expect(result.results[0]?.error).toMatch(/^Subagent output contract validation failed:/u);
    expect(result.results[0]?.error).toMatch(/additional|undeclared|unexpected|not allowed/iu);
    expect(result.results[0]?.error).toContain("internal");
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
