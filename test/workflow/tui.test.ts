import { describe, expect, it } from "vitest";

import { renderWorkflowTree } from "../../src/workflow/tui.js";

describe("workflow history TUI", () => {
  it("renders nested workflow state as a graph", () => {
    const lines = renderWorkflowTree({
      id: "root",
      type: "sequence",
      steps: [
        { id: "scan", type: "single", role: "scout", task: "scan" },
        { id: "work", type: "parallel", steps: [
          { id: "a", type: "single", role: "worker", task: "a" },
          { id: "b", type: "single", role: "worker", task: "b" },
        ] },
      ],
    }, {
      scan: { stepId: "scan", type: "single", status: "succeeded", attempts: 1 },
    });
    expect(lines.join("\n")).toContain("● scan [single]");
    expect(lines.join("\n")).toContain("work [parallel]");
    expect(lines.some((line) => line.includes("├─"))).toBe(true);
  });
});
