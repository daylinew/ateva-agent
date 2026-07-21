import { describe, expect, it } from "vitest";

import { WorkflowDefinitionError } from "../../src/workflow/errors.js";
import { loadWorkflowDefinition } from "../../src/workflow/loader.js";
import { validateWorkflowDefinition } from "../../src/workflow/validation.js";

function definition(root: Record<string, unknown>): Record<string, unknown> {
  return {
    apiVersion: "ateva-agent/v1",
    kind: "Workflow",
    metadata: {
      name: "validation-hardening",
      displayName: "Validation Hardening",
      version: "1.0.0",
    },
    spec: {
      root,
      result: { step: "root" },
    },
  };
}

function sequence(children: unknown[]): Record<string, unknown> {
  return { id: "root", type: "sequence", steps: children };
}

function single(id: string): Record<string, unknown> {
  return { id, type: "single", role: "worker", task: id };
}

describe("workflow validation recursion hardening", () => {
  it("reports a stable issue for a cyclic workflow object", () => {
    const root = sequence([]);
    (root.steps as unknown[]).push(root);

    const first = validateWorkflowDefinition(definition(root));
    const second = validateWorkflowDefinition(definition(root));
    const expected = {
      code: "STEP_CYCLE",
      path: "$.spec.root.steps[0]",
      message: "workflow step creates a cycle to '$.spec.root'",
    };

    expect(first).toContainEqual(expected);
    expect(second).toContainEqual(expected);
  });

  it("rejects an aliased step object without traversing it twice", () => {
    const shared = single("shared");
    const issues = validateWorkflowDefinition(definition(sequence([shared, shared])));

    expect(issues).toContainEqual({
      code: "STEP_ALIAS",
      path: "$.spec.root.steps[1]",
      message: "workflow step reuses the object from '$.spec.root.steps[0]'",
    });
  });

  it("stops before reading a node beyond the step limit", () => {
    const beyondLimit: Record<string, unknown> = {};
    Object.defineProperty(beyondLimit, "id", {
      enumerable: true,
      get: () => {
        throw new Error("validator descended beyond maxSteps");
      },
    });

    expect(() =>
      validateWorkflowDefinition(definition(sequence([beyondLimit])), {
        maxSteps: 1,
      }),
    ).not.toThrow();
    expect(
      validateWorkflowDefinition(definition(sequence([beyondLimit])), {
        maxSteps: 1,
      }),
    ).toContainEqual({
      code: "STEP_LIMIT",
      path: "$.spec.root.steps[0]",
      message: "workflow may contain at most 1 steps",
    });
  });

  it("stops before reading a node beyond the depth limit", () => {
    const beyondLimit: Record<string, unknown> = {};
    Object.defineProperty(beyondLimit, "id", {
      enumerable: true,
      get: () => {
        throw new Error("validator descended beyond maxDepth");
      },
    });

    const issues = validateWorkflowDefinition(definition(sequence([beyondLimit])), {
      maxDepth: 1,
    });
    expect(issues).toContainEqual({
      code: "DEPTH_LIMIT",
      path: "$.spec.root.steps[0]",
      message: "workflow nesting may not exceed 1",
    });
  });

  it("rejects a cyclic JSON input default without recursive overflow", () => {
    const cyclicDefault: Record<string, unknown> = {};
    cyclicDefault.self = cyclicDefault;
    const value = definition(single("root"));
    (value.spec as Record<string, unknown>).inputs = {
      payload: { type: "json", default: cyclicDefault },
    };

    expect(validateWorkflowDefinition(value)).toContainEqual({
      code: "INPUT_DEFAULT",
      path: "$.spec.inputs.payload.default",
      message: "default does not match input type",
    });
  });

  it("turns cyclic YAML aliases into definition errors instead of RangeError", () => {
    const source = `
apiVersion: ateva-agent/v1
kind: Workflow
metadata:
  name: cyclic-flow
  displayName: Cyclic Flow
  version: 1.0.0
spec:
  root: &root
    id: root
    type: sequence
    steps:
      - *root
  result:
    step: root
`;

    try {
      loadWorkflowDefinition(source);
      throw new Error("expected workflow validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowDefinitionError);
      expect((error as WorkflowDefinitionError).issues).toContainEqual({
        code: "STEP_CYCLE",
        path: "$.spec.root.steps[0]",
        message: "workflow step creates a cycle to '$.spec.root'",
      });
    }
  });

  it("preserves validation behavior for a normal workflow tree", () => {
    expect(validateWorkflowDefinition(definition(single("root")))).toEqual([]);
  });
});
