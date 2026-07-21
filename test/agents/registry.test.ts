import { describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";

describe("AgentRegistry", () => {
  it("ships coding, automotive review, and isolated worker profiles", () => {
    const registry = new AgentRegistry();

    expect(registry.require("coder").tools).toContain("subagent");
    expect(registry.require("worker").tools).not.toContain("subagent");
    expect(registry.require("automotive-reviewer").systemPrompt).toContain("AUTOSAR");
  });

  it("rejects unknown profiles", () => {
    const registry = new AgentRegistry();
    expect(() => registry.require("unknown")).toThrow("Unknown ATEVA Agent profile");
  });
});

