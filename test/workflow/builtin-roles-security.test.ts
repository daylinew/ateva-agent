import { describe, expect, it } from "vitest";

import {
  BUILTIN_WORKFLOW_ROLES,
  createBuiltinWorkflowRoleRegistry,
} from "../../src/workflow/builtin-roles.js";

describe("builtin workflow role security", () => {
  it("deep-freezes exported roles before registry construction", () => {
    const reviewer = BUILTIN_WORKFLOW_ROLES.find(
      (candidate) => candidate.metadata.name === "reviewer",
    );
    expect(reviewer).toBeDefined();
    if (reviewer === undefined) throw new Error("missing reviewer role");

    expect(Object.isFrozen(reviewer)).toBe(true);
    expect(Object.isFrozen(reviewer.spec)).toBe(true);
    expect(Object.isFrozen(reviewer.spec.tools)).toBe(true);
    expect(() => (reviewer.spec.tools as string[]).push("bash")).toThrow();

    expect(createBuiltinWorkflowRoleRegistry().get("reviewer")?.spec.tools).not.toContain("bash");
  });
});
