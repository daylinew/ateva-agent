import { describe, expect, it } from "vitest";

import { AgentLoopGuard, fingerprintToolCall } from "../../src/harness/loop-guard.js";

describe("AgentLoopGuard", () => {
  it("stops identical repeated tool calls", () => {
    const guard = new AgentLoopGuard({
      maxTurns: 20,
      maxToolCalls: 20,
      maxRepeatedToolCalls: 2,
      maxNoProgressTurns: 3,
    });
    expect(guard.observeToolCall({ toolName: "read", input: { path: "a" } })).toBeUndefined();
    expect(guard.observeToolCall({ toolName: "read", input: { path: "a" } })).toBeUndefined();
    expect(guard.observeToolCall({ toolName: "read", input: { path: "a" } })?.code).toBe("REPEATED_TOOL_CALL");
  });

  it("detects unchanged turn plans while allowing reordered object keys", () => {
    const guard = new AgentLoopGuard({
      maxTurns: 20,
      maxToolCalls: 50,
      maxRepeatedToolCalls: 20,
      maxNoProgressTurns: 2,
    });
    for (let turn = 0; turn < 3; turn += 1) {
      guard.observeToolCall({ toolName: "grep", input: turn % 2 ? { query: "x", path: "." } : { path: ".", query: "x" } });
      const trip = guard.observeTurnEnd();
      if (turn < 2) expect(trip).toBeUndefined();
      else expect(trip?.code).toBe("NO_PROGRESS");
    }
    expect(fingerprintToolCall("GREP", { query: "x", path: "." })).toBe(
      fingerprintToolCall("grep", { path: ".", query: "x" }),
    );
  });
});
