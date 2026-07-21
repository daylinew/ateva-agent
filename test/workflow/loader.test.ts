import { describe, expect, it } from "vitest";

import { WorkflowDefinitionError } from "../../src/workflow/errors.js";
import { loadRoleDefinition, loadWorkflowDefinition } from "../../src/workflow/loader.js";

describe("workflow definition loader", () => {
  it("loads branded YAML role and workflow definitions", () => {
    const role = loadRoleDefinition(`
apiVersion: ateva-agent/v1
kind: AgentRole
metadata:
  name: scout
  displayName: Scout
  version: 1.0.0
spec:
  description: Read-only scout
  instructions: Inspect evidence
  tools: [code.read]
`);
    expect(role.metadata.name).toBe("scout");

    const definition = loadWorkflowDefinition(
      `
apiVersion: ateva-agent/v1
kind: Workflow
metadata:
  name: review-flow
  displayName: Review Flow
  version: 1.0.0
spec:
  inputs:
    task:
      type: string
      required: true
  root:
    id: scout
    type: single
    role: scout
    task: "Inspect {{inputs.task}}"
  result:
    step: scout
`,
      { roleExists: (id) => id === "scout" },
    );
    expect(definition.spec.root.type).toBe("single");
  });

  it("loads JSON and rejects unknown roles", () => {
    const source = JSON.stringify({
      apiVersion: "ateva-agent/v1",
      kind: "Workflow",
      metadata: { name: "review", displayName: "Review", version: "1.0.0" },
      spec: {
        root: { id: "review", type: "single", role: "missing", task: "Review" },
        result: { step: "review" },
      },
    });
    expect(() =>
      loadWorkflowDefinition(source, { roleExists: () => false }),
    ).toThrow(WorkflowDefinitionError);
  });

  it("rejects forward and parallel sibling references before execution", () => {
    const source = `
apiVersion: ateva-agent/v1
kind: Workflow
metadata:
  name: invalid-flow
  displayName: Invalid
  version: 1.0.0
spec:
  root:
    id: reviews
    type: parallel
    steps:
      - id: one
        type: single
        role: worker
        task: "{{steps.two.output}}"
      - id: two
        type: single
        role: worker
        task: two
  result:
    step: reviews
`;
    try {
      loadWorkflowDefinition(source, { roleExists: () => true });
      throw new Error("expected validation error");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowDefinitionError);
      expect((error as WorkflowDefinitionError).issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: "TEMPLATE_STEP_UNAVAILABLE" }),
        ]),
      );
    }
  });
});

