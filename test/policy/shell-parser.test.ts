import { describe, expect, it } from "vitest";

import { ToolPolicyEngine } from "../../src/policy/engine.js";
import { parseShellCommandChain } from "../../src/policy/shell-parser.js";

describe("shell command chain policy", () => {
  it("splits chains and pipelines without splitting quoted operators or redirects", () => {
    const segments = parseShellCommandChain('echo "a && b" && npm test | tee out.txt; echo done 2>&1');
    expect(segments.map((segment) => segment.command)).toEqual([
      'echo "a && b"', "npm test", "tee out.txt", "echo done 2>&1",
    ]);
    expect(segments.map((segment) => segment.operator)).toEqual(["start", "&&", "|", ";"]);
  });

  it("evaluates every segment and lets deny outrank ask", () => {
    const policy = new ToolPolicyEngine({
      version: 1,
      mode: "replace",
      defaultDecision: "allow",
      rules: [
        { id: "ask-install", decision: "ask", tools: ["shell"], commands: ["npm install*"] },
        { id: "deny-delete", decision: "deny", tools: ["shell"], commands: ["rm *"] },
      ],
    });
    const result = policy.evaluateShellCommand("bash", "npm install x && rm -rf target");
    expect(result.decision).toBe("deny");
    expect(result.blocking?.segment.command).toBe("rm -rf target");
    expect(result.segments[0]?.evaluation.decision).toBe("ask");
  });

  it("exposes command substitutions as nested segments", () => {
    expect(parseShellCommandChain("echo $(git status && npm test)").map((segment) => [segment.command, segment.depth]))
      .toContainEqual(["git status", 1]);
  });
});
