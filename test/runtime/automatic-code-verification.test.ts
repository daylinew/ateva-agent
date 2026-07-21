import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import {
  AUTOMATIC_CODE_VERIFICATION_PROMPT,
  AutomaticCodeVerificationTracker,
  createAutomaticCodeVerificationExtension,
  supportsAutomaticCodeVerification,
} from "../../src/runtime/automatic-code-verification.js";

describe("automatic code verification", () => {
  const registry = new AgentRegistry();

  it("applies only to profiles that can both change files and run checks", () => {
    expect(supportsAutomaticCodeVerification(registry.require("coder"))).toBe(true);
    expect(supportsAutomaticCodeVerification(registry.require("worker"))).toBe(true);
    expect(supportsAutomaticCodeVerification(registry.require("reviewer"))).toBe(false);
    expect(supportsAutomaticCodeVerification(registry.require("verifier"))).toBe(false);
  });

  it("schedules one verification after a successful mutation and resets for the next task", () => {
    const tracker = new AutomaticCodeVerificationTracker();

    tracker.observeToolResult(toolResult("read", false));
    tracker.observeToolResult(toolResult("edit", true));
    expect(tracker.takeVerificationPrompt()).toBeUndefined();

    tracker.observeToolResult(toolResult("edit", false));
    expect(tracker.takeVerificationPrompt()).toBe(AUTOMATIC_CODE_VERIFICATION_PROMPT);
    expect(tracker.takeVerificationPrompt()).toBeUndefined();

    tracker.observeToolResult(toolResult("write", false));
    expect(tracker.takeVerificationPrompt()).toBeUndefined();

    tracker.reset();
    tracker.observeToolResult(toolResult("write", false));
    expect(tracker.takeVerificationPrompt()).toBe(AUTOMATIC_CODE_VERIFICATION_PROMPT);
  });

  it("queues a hidden follow-up turn once and honors the config switch", async () => {
    expect(createAutomaticCodeVerificationExtension({
      enabled: false,
      profile: registry.require("coder"),
    })).toBeUndefined();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sendMessage = vi.fn();
    const extension = createAutomaticCodeVerificationExtension({
      enabled: true,
      profile: registry.require("coder"),
    });
    expect(extension).toBeDefined();
    if (!extension || typeof extension === "function") throw new Error("expected named extension");

    await extension.factory({
      on(event: string, handler: (...args: unknown[]) => unknown) {
        handlers.set(event, handler);
      },
      sendMessage,
    } as unknown as ExtensionAPI);

    handlers.get("tool_result")?.(toolResult("edit", false));
    handlers.get("agent_end")?.();
    handlers.get("tool_result")?.(toolResult("write", false));
    handlers.get("agent_end")?.();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "ateva.automatic-code-verification",
        content: AUTOMATIC_CODE_VERIFICATION_PROMPT,
      }),
      { triggerTurn: true, deliverAs: "followUp" },
    );

    handlers.get("agent_settled")?.();
    handlers.get("tool_result")?.(toolResult("write", false));
    handlers.get("agent_end")?.();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});

function toolResult(toolName: string, isError: boolean): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId: "call-1",
    toolName,
    input: {},
    content: [],
    details: undefined,
    isError,
  };
}
