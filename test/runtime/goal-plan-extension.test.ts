import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import { createAtevaGoalPlanExtension } from "../../src/runtime/goal-plan-extension.js";

describe("ATEVA goal/plan extension", () => {
  it("registers slash commands, persists state, and activates the plan tool", async () => {
    const commands = new Map<
      string,
      (args: string, context: ExtensionCommandContext) => Promise<void>
    >();
    const handlers = new Map<string, (...args: any[]) => unknown>();
    const tools: ToolDefinition[] = [];
    const entries: Array<{ type: string; customType: string; data: unknown }> = [];
    let activeTools = ["read"];
    const pi = {
      registerTool(tool: ToolDefinition) {
        tools.push(tool);
      },
      registerCommand(
        name: string,
        options: {
          handler: (
            args: string,
            context: ExtensionCommandContext,
          ) => Promise<void>;
        },
      ) {
        commands.set(name, options.handler);
      },
      on(event: string, handler: (...args: any[]) => unknown) {
        handlers.set(event, handler);
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      getActiveTools() {
        return [...activeTools];
      },
      setActiveTools(names: string[]) {
        activeTools = [...names];
      },
      sendUserMessage: vi.fn(),
    } as unknown as ExtensionAPI;
    const extension = createAtevaGoalPlanExtension();
    const factory = typeof extension === "function" ? extension : extension.factory;
    await factory(pi);

    const notify = vi.fn();
    const context = {
      sessionManager: { getBranch: () => entries },
      ui: { notify },
    } as unknown as ExtensionCommandContext;

    await commands.get("goal")!("Implement durable planning", context);
    await commands.get("plan")!(
      "set Inspect code | Implement changes | Verify tests",
      context,
    );
    await handlers.get("session_start")!(
      { type: "session_start", reason: "startup" },
      context as unknown as ExtensionContext,
    );

    expect([...commands.keys()]).toEqual(["goal", "plan"]);
    expect(tools.map((tool) => tool.name)).toEqual(["ateva_update_plan"]);
    expect(activeTools).toEqual(["read", "ateva_update_plan"]);
    expect(entries).toHaveLength(2);
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("1. [>] Inspect code (in_progress)"),
      "info",
    );

    const before = await handlers.get("before_agent_start")!(
      { type: "before_agent_start", systemPrompt: "BASE" },
      context as unknown as ExtensionContext,
    ) as { systemPrompt: string };
    expect(before.systemPrompt).toContain(
      "objective: Implement durable planning",
    );
  });
});
