import { describe, expect, it, vi } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import type { AgentProfile } from "../../src/agents/types.js";
import type { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";
import type { AtevaPromptResult, RunAgentOptions } from "../../src/runtime/types.js";
import {
  BUILTIN_WORKFLOW_ROLES,
  createBuiltinWorkflowRoleRegistry,
} from "../../src/workflow/builtin-roles.js";
import { AtevaRuntimeAgentExecutor } from "../../src/workflow/runtime-agent-executor.js";
import type { ExecutorProgressEvent, RoleDefinition } from "../../src/workflow/types.js";

describe("AtevaRuntimeAgentExecutor", () => {
  it("maps every bundled Ateva agent profile to a workflow role", () => {
    expect(BUILTIN_WORKFLOW_ROLES.map((role) => role.metadata.name)).toEqual([
      "coder",
      "scout",
      "planner",
      "worker",
      "reviewer",
      "automotive-reviewer",
      "verifier",
    ]);
    const roles = createBuiltinWorkflowRoleRegistry();
    expect(roles.get("automotive-reviewer")?.spec.tools).toContain("read");
  });

  it("passes provider credentials to the runtime and emits sanitized progress", async () => {
    const runAgent = vi.fn(async (options: RunAgentOptions) => {
      options.onEvent?.({
        type: "ateva.message.delta",
        sessionId: "session-1",
        text: "hello",
      });
      options.onEvent?.({
        type: "ateva.tool.started",
        sessionId: "session-1",
        toolCallId: "tool-1",
        toolName: "read",
        input: { secret: "not-forwarded" },
      });
      return {
        sessionId: "session-1",
        agentId: options.profile.id,
        output: "review complete",
      };
    });
    const runtime = { runAgent } as unknown as AtevaRuntimeFactory;
    const executor = new AtevaRuntimeAgentExecutor({
      runtime,
      provider: "openai",
      model: "openai/test-model",
      apiKey: "test-only-key",
      persistSession: false,
    });
    const role = createBuiltinWorkflowRoleRegistry().get("reviewer");
    if (role === undefined) throw new Error("missing builtin reviewer");
    const events: ExecutorProgressEvent[] = [];

    const result = await executor.execute(
      {
        runId: "run-1",
        stepId: "review",
        attempt: 1,
        cwd: "C:/repo",
        role,
        renderedTask: "Review the change",
        consumedOutputs: [],
      },
      { signal: new AbortController().signal, emit: (event) => events.push(event) },
    );

    expect(result).toEqual({ format: "text", value: "review complete" });
    expect(runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        model: "openai/test-model",
        apiKey: "test-only-key",
        persistSession: false,
        task: "Review the change",
      }),
    );
    expect(events).toEqual([
      { type: "message.delta", data: { text: "hello" } },
      { type: "tool.started", data: { toolCallId: "tool-1", toolName: "read" } },
    ]);
    expect(JSON.stringify(events)).not.toContain("not-forwarded");
  });

  it("prefers a role-fixed model over workflow routing and does not leak a cross-provider API key", async () => {
    const runAgent = recordingRuntime();
    const executor = new AtevaRuntimeAgentExecutor({
      runtime: { runAgent },
      provider: "openai",
      model: "openai/gpt-5.4-mini",
      apiKey: "openai-only-key",
    });
    const role = testRole("can-reviewer", {
      model: "anthropic/claude-sonnet-4-5",
      instructions: "Review CAN and UDS safety behavior only.",
    });

    await execute(executor, role, "review diagnostics");

    const options = runAgent.mock.calls[0]?.[0];
    expect(options?.provider).toBeUndefined();
    expect(options?.model).toBeUndefined();
    expect(options?.apiKey).toBeUndefined();
    expect(options?.profile).toMatchObject({
      id: "can-reviewer",
      model: "anthropic/claude-sonnet-4-5",
      systemPrompt: "Review CAN and UDS safety behavior only.",
    });
  });

  it("inherits workflow routing when the role profile does not configure a model", async () => {
    const runAgent = recordingRuntime();
    const executor = new AtevaRuntimeAgentExecutor({
      runtime: { runAgent },
      provider: "openai",
      model: "openai/gpt-5.4-mini",
      apiKey: "openai-only-key",
    });
    const role = testRole("inherit-worker", {
      instructions: "Implement the isolated task and verify it.",
    });

    await execute(executor, role, "implement fix");

    expect(runAgent.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "openai/gpt-5.4-mini",
      apiKey: "openai-only-key",
      profile: {
        id: "inherit-worker",
        systemPrompt: "Implement the isolated task and verify it.",
      },
    });
  });

  it("keeps registry-backed workflow profiles on their own model and system prompt", async () => {
    const profiles = new AgentRegistry([
      testProfile("scout-alpha", "openai/gpt-5.4-mini", "Scout alpha prompt."),
      testProfile("review-beta", "anthropic/claude-sonnet-4-5", "Review beta prompt."),
    ]);
    const runAgent = recordingRuntime();
    const executor = new AtevaRuntimeAgentExecutor({
      runtime: { runAgent },
      profiles,
      provider: "google",
      model: "google/gemini-2.5-flash",
    });

    await execute(executor, testRole("scout-alpha", { instructions: "ignored role prompt" }), "scout");
    await execute(executor, testRole("review-beta", { instructions: "ignored role prompt" }), "review");

    const [scout, reviewer] = runAgent.mock.calls.map(([options]) => options);
    expect(scout?.provider).toBeUndefined();
    expect(scout?.model).toBeUndefined();
    expect(scout?.profile).toMatchObject({
      id: "scout-alpha",
      model: "openai/gpt-5.4-mini",
      systemPrompt: "Scout alpha prompt.",
    });
    expect(reviewer?.provider).toBeUndefined();
    expect(reviewer?.model).toBeUndefined();
    expect(reviewer?.profile).toMatchObject({
      id: "review-beta",
      model: "anthropic/claude-sonnet-4-5",
      systemPrompt: "Review beta prompt.",
    });
  });
});

function recordingRuntime(): ReturnType<
  typeof vi.fn<(options: RunAgentOptions) => Promise<AtevaPromptResult>>
> {
  return vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
    sessionId: "session-" + options.task,
    agentId: options.profile.id,
    output: options.task,
  }));
}

async function execute(
  executor: AtevaRuntimeAgentExecutor,
  role: RoleDefinition,
  renderedTask: string,
): Promise<void> {
  await executor.execute(
    {
      runId: "run-profile-routing",
      stepId: role.metadata.name,
      attempt: 1,
      cwd: "C:/repo",
      role,
      renderedTask,
      consumedOutputs: [],
    },
    { signal: new AbortController().signal, emit: () => undefined },
  );
}

function testRole(
  id: string,
  options: { instructions: string; model?: string },
): RoleDefinition {
  const separator = options.model?.indexOf("/") ?? -1;
  return {
    apiVersion: "ateva-agent/v1",
    kind: "AgentRole",
    metadata: { name: id, displayName: id, version: "1.0.0" },
    spec: {
      description: "Test role " + id,
      instructions: options.instructions,
      tools: ["read"],
      ...(options.model && separator > 0
        ? {
            model: {
              provider: options.model.slice(0, separator),
              name: options.model.slice(separator + 1),
            },
          }
        : {}),
    },
  };
}

function testProfile(
  id: string,
  model: string,
  systemPrompt: string,
): AgentProfile {
  return {
    id,
    displayName: id,
    description: "Test profile " + id,
    systemPrompt,
    tools: ["read"],
    model,
    timeoutMs: 30_000,
  };
}

