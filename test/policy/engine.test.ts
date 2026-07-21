import { describe, expect, it } from "vitest";

import {
  ToolPolicyEngine,
  canonicalizeToolName,
  parseToolPolicyDocument,
} from "../../src/policy/engine.js";

describe("ToolPolicyEngine", () => {
  it("preserves the legacy shell fallback in additive mode", () => {
    const policy = new ToolPolicyEngine(
      { version: 1, mode: "additive", rules: [] },
      { legacyShellDecision: "deny" },
    );

    expect(policy.evaluate({ toolName: "bash", command: "git status" })).toMatchObject({
      decision: "deny",
      canonicalToolName: "shell",
    });
    expect(policy.evaluate({ toolName: "read", input: { path: "README.md" } }).decision)
      .toBe("allow");
  });

  it("uses first-match rules for command and tool globs", () => {
    const policy = new ToolPolicyEngine(parseToolPolicyDocument({
      version: 1,
      mode: "additive",
      rules: [
        { id: "allow-git-status", decision: "allow", tools: ["shell"], commands: ["git status*"] },
        { id: "deny-other-git", decision: "deny", tools: ["bash", "ateva_shell"], commands: ["git *"] },
        { id: "confirm-writes", decision: "ask", tools: ["edit", "write"] },
      ],
    }));

    expect(policy.evaluate({ toolName: "ateva_shell", command: "git status --short" }).ruleId)
      .toBe("allow-git-status");
    expect(policy.evaluate({ toolName: "bash", command: "git push origin main" })).toMatchObject({
      decision: "deny",
      ruleId: "deny-other-git",
    });
    expect(policy.evaluate({ toolName: "edit", input: {} }).decision).toBe("ask");
  });

  it("defaults unmatched calls to deny in replace mode and matches ATEVA aliases", () => {
    const policy = new ToolPolicyEngine({
      version: 1,
      mode: "replace",
      rules: [{ id: "read-only", decision: "allow", tools: ["read", "grep", "find", "ls"] }],
    });

    expect(policy.evaluate({ toolName: "ateva_read" }).decision).toBe("allow");
    expect(policy.evaluate({ toolName: "bash", command: "pwd" }).decision).toBe("deny");
    expect(policy.snapshot.defaultDecision).toBe("deny");
  });

  it("rejects ambiguous or unrecognized policy documents", () => {
    expect(() => parseToolPolicyDocument({
      version: 1,
      mode: "additive",
      rules: [
        { id: "same", decision: "allow" },
        { id: "same", decision: "deny" },
      ],
    })).toThrow("duplicate policy rule id");
    expect(() => parseToolPolicyDocument({
      version: 1,
      mode: "additive",
      unknown: true,
      rules: [],
    })).toThrow("unknown property");
  });

  it("canonicalizes built-in and ATEVA context tool names", () => {
    expect(canonicalizeToolName("user_bash")).toBe("shell");
    expect(canonicalizeToolName("ateva_grep")).toBe("grep");
    expect(canonicalizeToolName("mcp_server_tool")).toBe("mcp_server_tool");
  });
});
