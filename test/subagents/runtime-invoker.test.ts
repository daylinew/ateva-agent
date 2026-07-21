import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import type { AgentProfile } from "../../src/agents/types.js";
import type { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";
import type { AtevaPromptResult, RunAgentOptions } from "../../src/runtime/types.js";
import { RuntimeSubagentInvoker } from "../../src/subagents/runtime-invoker.js";

describe("RuntimeSubagentInvoker workspace boundary", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanupRoots.splice(0).map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 }),
      ),
    );
  });

  it("passes a canonical existing child directory to the runtime", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const nested = join(workspace, "nested");
    await mkdir(nested, { recursive: true });
    const { invoker, runAgent } = fakeInvoker(workspace);

    const result = await invoker.invoke({ agent: "scout", task: "inspect", cwd: "nested" });

    const canonicalNested = await realpath(nested);
    expect(result.output).toBe(canonicalNested);
    expect(runAgent.mock.calls[0]?.[0].cwd).toBe(canonicalNested);
  });

  it("rejects a missing working directory before invoking the runtime", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const { invoker, runAgent } = fakeInvoker(workspace);

    await expect(invoker.invoke({ agent: "scout", task: "inspect", cwd: "missing" })).rejects.toThrow(
      /does not exist/,
    );
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("rejects lexical traversal to an existing directory", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    const { invoker, runAgent } = fakeInvoker(workspace);

    await expect(invoker.invoke({ agent: "scout", task: "inspect", cwd: "../outside" })).rejects.toThrow(
      /must stay inside the workspace/,
    );
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("rejects a junction or symlink whose canonical target escapes the workspace", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    const escape = join(workspace, "escape");
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await symlink(outside, escape, process.platform === "win32" ? "junction" : "dir");
    const { invoker, runAgent } = fakeInvoker(workspace);

    await expect(invoker.invoke({ agent: "scout", task: "inspect", cwd: "escape" })).rejects.toThrow(
      /resolves outside the workspace/,
    );
    expect(runAgent).not.toHaveBeenCalled();
  });


  it("updates routing without leaking a provider-bound API key", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
      sessionId: "child-session",
      agentId: options.profile.id,
      output: options.task,
    }));
    const runtime = { runAgent } as unknown as AtevaRuntimeFactory;
    const invoker = new RuntimeSubagentInvoker({
      cwd: workspace,
      runtime,
      provider: "alpha",
      model: "alpha/initial",
      apiKey: "test-key",
    });

    await invoker.invoke({ agent: "scout", task: "first" });
    invoker.setRouting({ provider: "beta", model: "beta/updated" });
    await invoker.invoke({ agent: "scout", task: "second" });
    invoker.setRouting({ provider: "alpha", model: "alpha/restored" });
    await invoker.invoke({ agent: "scout", task: "third" });
    invoker.setRouting({});
    await invoker.invoke({ agent: "scout", task: "fourth" });

    const [first, second, third, fourth] = runAgent.mock.calls.map(([options]) => options);
    expect(first).toMatchObject({
      provider: "alpha",
      model: "alpha/initial",
      apiKey: "test-key",
      persistSession: false,
    });
    expect(second).toMatchObject({
      provider: "beta",
      model: "beta/updated",
      persistSession: false,
    });
    expect(second?.apiKey).toBeUndefined();
    expect(third).toMatchObject({
      provider: "alpha",
      model: "alpha/restored",
      apiKey: "test-key",
      persistSession: false,
    });
    expect(fourth?.provider).toBeUndefined();
    expect(fourth?.model).toBeUndefined();
    expect(fourth?.apiKey).toBeUndefined();
    expect(fourth?.persistSession).toBe(false);
  });

  it("keeps the API key when the routed provider differs only by case", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
      sessionId: "child-session",
      agentId: options.profile.id,
      output: options.task,
    }));
    const runtime = { runAgent } as unknown as AtevaRuntimeFactory;
    const invoker = new RuntimeSubagentInvoker({
      cwd: workspace,
      runtime,
      provider: "Ateva-Local",
      model: "Ateva-Local/initial",
      apiKey: "provider-key",
    });

    invoker.setRouting({ provider: "ateva-local", model: "ateva-local/updated" });
    await invoker.invoke({ agent: "scout", task: "same provider" });

    expect(runAgent.mock.calls[0]?.[0]).toMatchObject({
      provider: "ateva-local",
      model: "ateva-local/updated",
      apiKey: "provider-key",
    });
  });
  it("passes an unbound API key only before explicit routing changes", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
      sessionId: "child-session",
      agentId: options.profile.id,
      output: options.task,
    }));
    const runtime = { runAgent } as unknown as AtevaRuntimeFactory;
    const invoker = new RuntimeSubagentInvoker({
      cwd: workspace,
      runtime,
      apiKey: "config-provider-key",
    });

    await invoker.invoke({ agent: "scout", task: "uses configured provider" });
    invoker.setRouting({ provider: "explicit", model: "explicit/model" });
    await invoker.invoke({ agent: "scout", task: "must not reuse unknown key" });

    const [initial, rerouted] = runAgent.mock.calls.map(([options]) => options);
    expect(initial?.provider).toBeUndefined();
    expect(initial?.model).toBeUndefined();
    expect(initial?.apiKey).toBe("config-provider-key");
    expect(rerouted).toMatchObject({
      provider: "explicit",
      model: "explicit/model",
    });
    expect(rerouted?.apiKey).toBeUndefined();
  });

  it("prefers a profile model over parent routing and inherits routing when the profile has no model", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const registry = profileRegistry(
      profile("can-reviewer", {
        model: "anthropic/claude-sonnet-4-5",
        systemPrompt: "Review CAN and UDS safety behavior.",
      }),
      profile("inherit-worker", {
        systemPrompt: "Implement the isolated task and verify it.",
      }),
    );
    const runAgent = recordingRuntime();
    const invoker = new RuntimeSubagentInvoker({
      cwd: workspace,
      registry,
      runtime: { runAgent },
      provider: "openai",
      model: "openai/gpt-5.4-mini",
    });

    await invoker.invoke({ agent: "can-reviewer", task: "review diagnostics" });
    await invoker.invoke({ agent: "inherit-worker", task: "implement fix" });

    const [review, worker] = runAgent.mock.calls.map(([options]) => options);
    expect(effectiveModel(review)).toBe("anthropic/claude-sonnet-4-5");
    expect(review?.profile.systemPrompt).toBe("Review CAN and UDS safety behavior.");
    expect(effectiveModel(worker)).toBe("openai/gpt-5.4-mini");
    expect(worker?.profile.systemPrompt).toBe("Implement the isolated task and verify it.");
  });

  it("keeps each agent profile model and system prompt isolated across parallel and sequential calls", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const registry = profileRegistry(
      profile("scout-alpha", {
        model: "openai/gpt-5.4-mini",
        systemPrompt: "Scout alpha prompt.",
      }),
      profile("review-beta", {
        model: "anthropic/claude-sonnet-4-5",
        systemPrompt: "Review beta prompt.",
      }),
    );
    const runAgent = recordingRuntime();
    const invoker = new RuntimeSubagentInvoker({
      cwd: workspace,
      registry,
      runtime: { runAgent },
      provider: "google",
      model: "google/gemini-2.5-flash",
    });

    await Promise.all([
      invoker.invoke({ agent: "scout-alpha", task: "parallel-alpha" }),
      invoker.invoke({ agent: "review-beta", task: "parallel-beta" }),
    ]);
    await invoker.invoke({ agent: "scout-alpha", task: "sequential-alpha" });

    const callForObjective = (objective: string): RunAgentOptions | undefined =>
      runAgent.mock.calls
        .map(([options]) => options)
        .find((options) => options.task.includes(`"objective": "${objective}"`));
    expectCallProfile(
      callForObjective("parallel-alpha"),
      "openai/gpt-5.4-mini",
      "Scout alpha prompt.",
    );
    expectCallProfile(
      callForObjective("parallel-beta"),
      "anthropic/claude-sonnet-4-5",
      "Review beta prompt.",
    );
    expectCallProfile(
      callForObjective("sequential-alpha"),
      "openai/gpt-5.4-mini",
      "Scout alpha prompt.",
    );
  });

  async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "ateva-agent-subagent-"));
    cleanupRoots.push(root);
    return root;
  }
});

function profile(
  id: string,
  options: { model?: string; systemPrompt: string },
): AgentProfile {
  return {
    id,
    displayName: id,
    description: `Test profile ${id}`,
    systemPrompt: options.systemPrompt,
    tools: ["read"],
    timeoutMs: 30_000,
    ...(options.model ? { model: options.model } : {}),
  };
}

function profileRegistry(...profiles: AgentProfile[]): AgentRegistry {
  return new AgentRegistry(profiles);
}

function recordingRuntime(): ReturnType<typeof vi.fn<(options: RunAgentOptions) => Promise<AtevaPromptResult>>> {
  return vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
    sessionId: `session-${options.task}`,
    agentId: options.profile.id,
    output: options.task,
  }));
}

function effectiveModel(options: RunAgentOptions | undefined): string | undefined {
  return options?.model ?? options?.profile.model;
}

function expectCallProfile(
  options: RunAgentOptions | undefined,
  model: string,
  systemPrompt: string,
): void {
  expect(effectiveModel(options)).toBe(model);
  expect(options?.profile.systemPrompt).toBe(systemPrompt);
}

function fakeInvoker(workspace: string): {
  invoker: RuntimeSubagentInvoker;
  runAgent: ReturnType<typeof vi.fn<(options: RunAgentOptions) => Promise<AtevaPromptResult>>>;
} {
  const runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
    sessionId: "child-session",
    agentId: options.profile.id,
    output: options.cwd,
  }));
  const runtime = { runAgent } as unknown as AtevaRuntimeFactory;
  return { invoker: new RuntimeSubagentInvoker({ cwd: workspace, runtime }), runAgent };
}
