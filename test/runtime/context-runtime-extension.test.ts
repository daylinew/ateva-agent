import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, type AtevaConfig } from "../../src/config/types.js";
import { ToolPolicyEngine } from "../../src/policy/engine.js";
import { createAtevaContextRuntimeExtension } from "../../src/runtime/context-runtime-extension.js";

describe("ATEVA context runtime extension", () => {
  it("blocks shell calls before execution under deny policy", async () => {
    const harness = createHarness({
      ...DEFAULT_CONFIG,
      shellCommandPolicy: "deny",
    });
    const handler = harness.handlers.get("tool_call");
    expect(handler).toBeDefined();

    const result = await handler!(
      bashCall("git status"),
      { hasUI: false } as ExtensionContext,
    ) as { block?: boolean; reason?: string };

    expect(result.block).toBe(true);
    expect(result.reason).toContain("denied");
  });

  it("uses the deterministic non-interactive fallback for ask policy", async () => {
    const harness = createHarness({
      ...DEFAULT_CONFIG,
      shellCommandPolicy: "ask",
      shellAskNonInteractive: "deny",
    });
    const result = await harness.handlers.get("tool_call")!(
      bashCall("npm test"),
      { hasUI: false } as ExtensionContext,
    ) as { block?: boolean; reason?: string };

    expect(result.block).toBe(true);
    expect(result.reason).toContain("no interactive UI");
  });

  it("switches built-ins to ATEVA tools in replace mode", async () => {
    const harness = createHarness({
      ...DEFAULT_CONFIG,
      contextToolsMode: "replace",
    });
    await harness.handlers.get("session_start")!(
      { type: "session_start", reason: "startup" },
      {} as ExtensionContext,
    );

    expect(harness.activeTools).toEqual([
      "ateva_read",
      "ateva_shell",
      "edit",
      "ateva_grep",
      "ateva_find",
      "ateva_ls",
    ]);
    expect(harness.registeredTools).toEqual(expect.arrayContaining([
      "ateva_shell",
      "ateva_read",
      "ateva_grep",
      "ateva_find",
      "ateva_ls",
    ]));
  });

  it("blocks non-shell tools before execution through the unified policy", async () => {
    const policy = new ToolPolicyEngine({
      version: 1,
      mode: "additive",
      rules: [{
        id: "protect-writes",
        decision: "deny",
        tools: ["edit", "write"],
        reason: "Repository writes require approval.",
      }],
    });
    const harness = createHarness({ ...DEFAULT_CONFIG }, policy);
    const result = await harness.handlers.get("tool_call")!({
      type: "tool_call",
      toolName: "edit",
      toolCallId: "call-edit",
      input: { path: "src/main.ts" },
    } as unknown as ToolCallEvent, { hasUI: false } as ExtensionContext) as { block?: boolean; reason?: string };
    expect(result).toEqual({ block: true, reason: "Repository writes require approval." });
  });

  it("registers MCP and Skill discovery commands", () => {
    const harness = createHarness({ ...DEFAULT_CONFIG });

    expect(harness.commands).toEqual(["context-output", "skills", "mcp"]);
  });
});

function createHarness(
  config: AtevaConfig,
  toolPolicy = new ToolPolicyEngine(
    { version: 1, mode: "additive", rules: [] },
    { legacyShellDecision: config.shellCommandPolicy },
  ),
): {
  handlers: Map<string, (...args: unknown[]) => unknown>;
  registeredTools: string[];
  activeTools: string[];
  commands: string[];
} {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const registeredTools: string[] = [];
  const commands: string[] = [];
  const result = {
    handlers,
    registeredTools,
    commands,
    activeTools: ["read", "bash", "edit", "grep", "find", "ls"],
  };
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    registerTool(tool: { name: string }) {
      registeredTools.push(tool.name);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    getActiveTools() {
      return [...result.activeTools];
    },
    setActiveTools(names: string[]) {
      result.activeTools = [...names];
    },
  } as unknown as ExtensionAPI;

  const extension = createAtevaContextRuntimeExtension({
    config,
    cwd: process.cwd(),
    artifactsDir: process.cwd(),
    mcpConfigFile: "mcp.json",
    toolPolicy,
  });
  const factory = typeof extension === "function" ? extension : extension.factory;
  void factory(pi);
  return result;
}

function bashCall(command: string): ToolCallEvent {
  return {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "call-1",
    input: { command },
  };
}

