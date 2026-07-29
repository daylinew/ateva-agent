import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { runCli, type CliRuntime, type CliWriter } from "../../src/cli/app.js";
import {
  createNodeInteractiveTerminal,
  type InteractiveTerminal,
} from "../../src/cli/interactive.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { DEFAULT_CONFIG, type ThinkingLevel } from "../../src/config/types.js";
import type { AtevaSessionEvent } from "../../src/runtime/events.js";
import type {
  AtevaPromptResult,
  AtevaSessionHandle,
  CreateAtevaSessionOptions,
  RunAgentOptions,
} from "../../src/runtime/types.js";

const cleanup: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA Agent interactive CLI", () => {
  it("keeps multiple explicit chat turns in the same session", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["inspect the project", "run its tests", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions).toHaveLength(1);
    expect(runtime.sessions[0]?.prompts).toEqual(["inspect the project", "run its tests"]);
    expect(execution.stdout.text).toContain("reply(session-1):inspect the project\n");
    expect(execution.stdout.text).toContain("reply(session-1):run its tests\n");
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(terminal.closed).toBe(true);
  });

  it("supports goal, generated plan, and explicit Skill commands", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal([
      "/goal Add MCP and Skill support",
      "/plan create include security checks",
      "/skill:diagnostics inspect CAN parsing",
      "/status",
      "/exit",
    ]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions[0]?.prompts[0]).toContain(
      "Create or refresh an actionable execution plan",
    );
    expect(runtime.sessions[0]?.prompts[0]).toContain(
      "Additional planning guidance: include security checks",
    );
    expect(runtime.sessions[0]?.prompts[1]).toBe(
      "/skill:diagnostics inspect CAN parsing",
    );
    expect(execution.stdout.text).toContain(
      "Goal (active): Add MCP and Skill support",
    );
    expect(execution.stdout.text).toContain("Goal: Add MCP and Skill support");
  });
  it("starts interactive chat for an empty argv when interactive mode is explicit", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["hello", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal, { interactive: true });

    expect(await runCli([], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.prompts).toEqual(["hello"]);
    expect(execution.stdout.text).toContain("ATEVA Agent 0.1.0 — interactive coding agent");
    expect(execution.stdout.text).toContain("Goodbye from ATEVA Agent.");
  });

  it("supports status, agent, session, model, thinking, clear, help, and exit commands", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal([
      "/status",
      "/agents",
      "/agent reviewer",
      "/new",
      "/model",
      "q",
      "/model local/approved-model",
      "/thinking",
      "/thinking high",
      "/status",
      "/clear",
      "/help",
      "/exit",
    ]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(3);
    expect(runtime.createCalls.map((options) => options.profile.id)).toEqual([
      "coder",
      "reviewer",
      "reviewer",
    ]);
    const activeSession = runtime.sessions[2];
    expect(activeSession?.setModelCalls).toEqual(["local/approved-model"]);
    expect(activeSession?.setThinkingLevelCalls).toEqual(["high"]);
    expect(activeSession?.modelReference).toBe("local/approved-model");
    expect(activeSession?.thinkingLevel).toBe("high");
    expect(runtime.sessions.every((session) => session.disposed)).toBe(true);
    expect(terminal.clearCalls).toBe(1);
    expect(execution.stdout.text).toContain("Session: session-1");
    expect(execution.stdout.text).toContain("* coder —");
    expect(execution.stdout.text).toContain("Switched to agent reviewer. Session session-2.");
    expect(execution.stdout.text).toContain("Started a new conversation. Session session-3.");
    expect(execution.stdout.text).toContain("Model: automatic selection");
    expect(execution.stdout.text).toContain(
      "Switched to model local/approved-model; conversation context preserved.",
    );
    expect(execution.stdout.text).toContain("Thinking: medium");
    expect(execution.stdout.text).toContain(
      "Thinking level set to high; conversation context preserved.",
    );
    expect(execution.stdout.text).toContain("Model: local/approved-model");
    expect(execution.stdout.text).toContain("Thinking: high");
    expect(execution.stdout.text).toContain("Interactive commands:");
    expect(execution.stdout.text).toContain("Goodbye from ATEVA Agent.");
    expect(execution.stderr.text).toBe("");
  });

  it("refreshes models, renders numbered choices, and switches by number in the same session", async () => {
    const fixture = await createFixture();
    const catalog = modelCatalog(
      model("openai/gpt-enterprise", "GPT Enterprise"),
      model("ateva-local/qwen-coder", "Ateva Qwen Coder"),
    );
    const runtime = new ScriptedRuntime(() => ({
      refreshModels() {
        return catalog;
      },
    }));
    const terminal = new ScriptedTerminal(["/model", "2", "/status", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(["chat", "--model", "openai/gpt-enterprise"], execution.dependencies),
    ).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(1);
    expect(runtime.sessions[0]?.setModelCalls).toEqual(["ateva-local/qwen-coder"]);
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(execution.stdout.text).toMatch(/\b1\s+openai\/gpt-enterprise/u);
    expect(execution.stdout.text).toMatch(/\b2\s+ateva-local\/qwen-coder/u);
    expect(execution.stdout.text).toContain("Provider: ateva-local");
    expect(execution.stdout.text).toContain("Model: ateva-local/qwen-coder");
  });

  it("uses /model arguments as a selector search and selects from the filtered result", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime(() => ({
      refreshModels() {
        return modelCatalog(
          model("openai/gpt-enterprise", "GPT Enterprise"),
          model("ateva-local/qwen-coder", "Ateva Qwen Coder"),
          model("anthropic/claude-enterprise", "Claude Enterprise"),
        );
      },
    }));
    const terminal = new ScriptedTerminal(["/model qwen", "1", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(1);
    expect(runtime.sessions[0]?.setModelCalls).toEqual(["ateva-local/qwen-coder"]);
    expect(execution.stdout.text).toMatch(/\b1\s+ateva-local\/qwen-coder/u);
    expect(execution.stdout.text).not.toMatch(/\b\d+\s+openai\/gpt-enterprise/u);
    expect(execution.stdout.text).not.toMatch(/\b\d+\s+anthropic\/claude-enterprise/u);
  });

  it("cancels the model selector without changing the model or replacing the session", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime(() => ({
      refreshModels() {
        return modelCatalog(model("ateva-local/qwen-coder", "Ateva Qwen Coder"));
      },
    }));
    const terminal = new ScriptedTerminal(["/model", "q", "/status", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(["chat", "--model", "openai/current-model"], execution.dependencies),
    ).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(1);
    expect(runtime.sessions[0]?.setModelCalls).toEqual([]);
    expect(runtime.sessions[0]?.modelReference).toBe("openai/current-model");
    expect(execution.stdout.text).toContain("Model: openai/current-model");
  });

  it("reloads models.json when r is entered inside the model selector", async () => {
    const fixture = await createFixture();
    const catalogs = [
      modelCatalog(model("openai/current-model", "Current Model")),
      modelCatalog(
        model("openai/current-model", "Current Model"),
        model("ateva-local/new-from-disk", "New From Disk"),
      ),
    ];
    const runtime = new ScriptedRuntime(() => ({
      refreshModels(session) {
        return catalogs[Math.min(session.refreshModelsCalls - 1, catalogs.length - 1)]!;
      },
    }));
    const terminal = new ScriptedTerminal(["/model", "r", "2", "/status", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(["chat", "--model", "openai/current-model"], execution.dependencies),
    ).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(2);
    expect(runtime.sessions[0]?.setModelCalls).toEqual(["ateva-local/new-from-disk"]);
    expect(execution.stdout.text).toMatch(/\b2\s+ateva-local\/new-from-disk/u);
    expect(execution.stdout.text).toContain("Model: ateva-local/new-from-disk");
  });

  it("shows a clear models.json schema error while keeping valid models selectable", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime(() => ({
      refreshModels() {
        return {
          models: [model("openai/built-in-model", "Built-in Model")],
          error:
            "Invalid models.json schema: providers.ateva-local.models[0].id must be a non-empty string",
        };
      },
    }));
    const terminal = new ScriptedTerminal(["/model", "q", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(1);
    expect(runtime.sessions[0]?.setModelCalls).toEqual([]);
    expect(execution.stdout.text + "\n" + execution.stderr.text).toContain(
      "Invalid models.json schema",
    );
    expect(execution.stdout.text + "\n" + execution.stderr.text).toContain(
      "providers.ateva-local.models[0].id",
    );
    expect(execution.stdout.text).toMatch(/\b1\s+openai\/built-in-model/u);
  });

  it("cancels only the model selector on Ctrl+C and keeps the chat session open", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime(() => ({
      refreshModels() {
        return modelCatalog(model("ateva-local/qwen-coder", "Ateva Qwen Coder"));
      },
    }));
    const terminal = new ScriptedTerminal([
      "/model",
      (current) => {
        current.interrupt();
        return undefined;
      },
      "/status",
      "/exit",
    ]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.refreshModelsCalls).toBe(1);
    expect(runtime.sessions[0]?.setModelCalls).toEqual([]);
    expect(terminal.readPrompts).toHaveLength(4);
    expect(terminal.cancelPendingReadCalls).toBe(1);
    expect(execution.stdout.text).toContain("Session: session-1");
    expect(execution.stdout.text).toContain("Goodbye from ATEVA Agent.");
  });

  it("reports invalid slash commands without ending the conversation", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal([
      "/does-not-exist",
      "/status unexpected",
      "/agent missing-profile",
      "continue after errors",
      "/exit",
    ]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.sessions[0]?.prompts).toEqual(["continue after errors"]);
    expect(execution.stdout.text).toContain("reply(session-1):continue after errors");
    expect(execution.stderr.text).toContain("Unknown interactive command '/does-not-exist'");
    expect(execution.stderr.text).toContain("Usage: /status");
    expect(execution.stderr.text).toContain("Unknown ATEVA Agent profile: missing-profile");
    expect(execution.stdout.text).toContain("Goodbye from ATEVA Agent.");
  });

  it("prints streamed deltas once after replacing the session", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime((_options, sessionNumber) => ({
      async prompt(text, session) {
        session.emit({
          type: "ateva.message.delta",
          sessionId: session.sessionId,
          text: `delta(${sessionNumber}):${text}`,
        });
        return session.result(`full-result-that-must-not-repeat-${sessionNumber}`);
      },
    }));
    const terminal = new ScriptedTerminal(["first", "/new", "second", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions).toHaveLength(2);
    expect(occurrences(execution.stdout.text, "delta(1):first")).toBe(1);
    expect(occurrences(execution.stdout.text, "delta(2):second")).toBe(1);
    expect(execution.stdout.text).not.toContain("full-result-that-must-not-repeat");
  });

  it("aborts an active request on Ctrl+C and continues accepting input", async () => {
    const fixture = await createFixture();
    const terminal = new ScriptedTerminal(["long-running", "after cancellation", "/exit"]);
    let releaseAborted!: () => void;
    const aborted = new Promise<void>((resolveAbort) => {
      releaseAborted = resolveAbort;
    });
    const runtime = new ScriptedRuntime(() => ({
      async prompt(text, session) {
        if (text === "long-running") {
          terminal.interrupt();
          await aborted;
          throw new Error("engine request aborted");
        }
        return session.result(`completed:${text}`);
      },
      async abort() {
        releaseAborted();
      },
    }));
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions[0]?.abortCalls).toBe(1);
    expect(runtime.sessions[0]?.prompts).toEqual(["long-running", "after cancellation"]);
    expect(execution.stderr.text).toContain("Cancelling the current request");
    expect(execution.stderr.text).toContain("Request cancelled.");
    expect(execution.stderr.text).not.toContain("engine request aborted");
    expect(execution.stdout.text).toContain("completed:after cancellation");
    expect(execution.stdout.text).toContain("Goodbye from ATEVA Agent.");
  });

  it("force-exits after a second Ctrl+C when prompt and abort do not cooperate", async () => {
    const fixture = await createFixture();
    const terminal = new ScriptedTerminal(["never-finishes"]);
    const neverPrompt = new Promise<AtevaPromptResult>(() => undefined);
    const neverAbort = new Promise<void>(() => undefined);
    const runtime = new ScriptedRuntime(() => ({
      async prompt() {
        terminal.interrupt();
        terminal.interrupt();
        return await neverPrompt;
      },
      async abort() {
        return await neverAbort;
      },
    }));
    const execution = capture(fixture.store, runtime, terminal);

    expect(await settlesWithin(runCli(["chat"], execution.dependencies))).toBe(0);

    expect(runtime.sessions[0]?.abortCalls).toBe(1);
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(terminal.closed).toBe(true);
    expect(execution.stderr.text).toContain("Cancelling the current request");
    expect(execution.stderr.text).toContain("Force-closing the interactive session");
  });

  it("exits cleanly when Ctrl+C is pressed while idle", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal([
      (current) => {
        current.interrupt();
        return undefined;
      },
    ]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions[0]?.prompts).toEqual([]);
    expect(runtime.sessions[0]?.abortCalls).toBe(0);
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(terminal.closed).toBe(true);
    expect(terminal.removeInterruptCalls).toBe(1);
  });

  it("disposes the session and terminal on EOF", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal([]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions[0]?.prompts).toEqual([]);
    expect(runtime.sessions[0]?.disposed).toBe(true);
    expect(terminal.closed).toBe(true);
    expect(terminal.removeInterruptCalls).toBe(1);
  });

  it("settles real terminal reads when the input reaches EOF or the terminal closes", async () => {
    const eofInput = new PassThrough();
    const eofOutput = new PassThrough();
    const eofTerminal = createNodeInteractiveTerminal(eofInput, eofOutput);
    const eofRead = eofTerminal.readLine("eof> ");
    eofInput.end();
    expect(await settlesWithin(eofRead)).toBeUndefined();
    eofTerminal.close();
    eofOutput.destroy();

    const closeInput = new PassThrough();
    const closeOutput = new PassThrough();
    const closeTerminal = createNodeInteractiveTerminal(closeInput, closeOutput);
    const closeRead = closeTerminal.readLine("close> ");
    closeTerminal.close();
    expect(await settlesWithin(closeRead)).toBeUndefined();
    closeInput.destroy();
    closeOutput.destroy();
  });

  it("delivers all buffered lines before EOF", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const terminal = createNodeInteractiveTerminal(input, output);

    input.end("/status\n/exit\n");

    expect(await settlesWithin(terminal.readLine("first> "))).toBe("/status");
    expect(await settlesWithin(terminal.readLine("second> "))).toBe("/exit");
    expect(await settlesWithin(terminal.readLine("eof> "))).toBeUndefined();

    terminal.close();
    output.destroy();
  });

  it("prompts, reads, and closes cleanly through a simulated TTY", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const setRawMode = vi.fn();
    let rendered = "";

    Object.defineProperties(input, {
      isTTY: { value: true },
      setRawMode: { value: setRawMode },
    });
    Object.defineProperties(output, {
      isTTY: { value: true },
      columns: { value: 80 },
      rows: { value: 24 },
    });
    output.on("data", (chunk: Buffer) => {
      rendered += chunk.toString("utf8");
    });

    const terminal = createNodeInteractiveTerminal(input, output);
    const read = terminal.readLine("ateva-agent[coder]> ");

    expect(rendered).toContain("ateva-agent[coder]> ");
    input.write("inspect this project\r\n");
    expect(await settlesWithin(read)).toBe("inspect this project");
    expect(setRawMode).toHaveBeenCalledWith(true);

    terminal.close();
    expect(setRawMode).toHaveBeenLastCalledWith(false);
    expect(await settlesWithin(terminal.readLine("unreachable> "))).toBeUndefined();

    input.destroy();
    output.destroy();
  });

  it("forwards a simulated TTY Ctrl+C through the interrupt listener", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    Object.defineProperties(input, {
      isTTY: { value: true },
      setRawMode: { value: vi.fn() },
    });
    Object.defineProperties(output, {
      isTTY: { value: true },
      columns: { value: 80 },
      rows: { value: 24 },
    });

    const terminal = createNodeInteractiveTerminal(input, output);
    const interrupted = vi.fn();
    const removeInterrupt = terminal.onInterrupt(interrupted);
    const read = terminal.readLine("ateva-agent[coder]> ");
    input.write("\u0003");

    expect(interrupted).toHaveBeenCalledTimes(1);
    terminal.close();
    expect(await settlesWithin(read)).toBeUndefined();
    removeInterrupt();
    input.destroy();
    output.destroy();
  });

  it("closes the terminal when initial session creation fails", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    runtime.createError = new Error("provider initialization failed");
    const terminal = new ScriptedTerminal(["unreachable"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(["chat"], execution.dependencies)).toBe(1);

    expect(runtime.createCalls).toHaveLength(1);
    expect(terminal.readPrompts).toEqual([]);
    expect(terminal.closed).toBe(true);
    expect(terminal.removeInterruptCalls).toBe(1);
    expect(execution.stderr.text).toContain("ATEVA Agent: provider initialization failed");
  });

  it("forwards all chat options to the initial session", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal, {
      cwd: fixture.home,
      env: { ATEVA_AGENT_API_KEY: "test-secret" },
    });

    expect(
      await runCli(
        [
          "chat",
          "-a",
          "reviewer",
          "-C",
          "workspace",
          "--provider",
          "local",
          "--model",
          "local/approved-model",
          "--thinking",
          "xhigh",
          "--no-session",
        ],
        execution.dependencies,
      ),
    ).toBe(0);

    expect(runtime.createCalls).toHaveLength(1);
    expect(runtime.createCalls[0]).toMatchObject({
      cwd: resolve(fixture.home, "workspace"),
      profile: { id: "reviewer" },
      provider: "local",
      model: "local/approved-model",
      thinkingLevel: "xhigh",
      persistSession: false,
      apiKey: "test-secret",
    });
    expect(runtime.createCalls[0]?.customTools?.map((tool) => tool.name)).toEqual(["subagent"]);
    expect(runtime.createCalls[0]?.onEvent).toBeTypeOf("function");
    expect(execution.stdout.text).not.toContain("test-secret");
  });

  it("leaves configured routing to the runtime so a profile model keeps precedence", async () => {
    const fixture = await createFixture();
    await fixture.store.save({
      ...DEFAULT_CONFIG,
      provider: "configured-provider",
      model: "configured-provider/configured-model",
      defaultAgent: "profile-routed",
    });
    const registry = new AgentRegistry();
    registry.register({
      id: "profile-routed",
      displayName: "Profile-routed Agent",
      description: "Verifies profile model precedence in interactive sessions.",
      systemPrompt: "Use the model selected by this profile.",
      tools: ["read"],
      model: "profile-provider/profile-model",
      timeoutMs: 30_000,
    });
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal, { registry });

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    const createOptions = runtime.createCalls[0];
    expect(createOptions?.profile).toMatchObject({
      id: "profile-routed",
      model: "profile-provider/profile-model",
    });
    expect(Object.hasOwn(createOptions ?? {}, "provider")).toBe(false);
    expect(Object.hasOwn(createOptions ?? {}, "model")).toBe(false);
  });

  it.each([
    {
      name: "inherits the main profile model",
      argv: [] as string[],
      expectedProvider: "profile-provider",
      expectedModel: "profile-provider/profile-model" as string | undefined,
    },
    {
      name: "uses only an explicit provider that conflicts with the main profile model",
      argv: ["--provider", "explicit-provider"],
      expectedProvider: "explicit-provider",
      expectedModel: undefined as string | undefined,
    },
  ])(
    "routes child agents from interactive chat: $name",
    async ({ argv, expectedProvider, expectedModel }) => {
      const fixture = await createFixture();
      const registry = new AgentRegistry();
      registry.register({
        id: "parent-routed",
        displayName: "Parent Routed",
        description: "Parent agent with a fixed model.",
        systemPrompt: "Delegate the isolated inspection.",
        tools: ["read", "subagent"],
        model: "profile-provider/profile-model",
        timeoutMs: 30_000,
      });
      registry.register({
        id: "child-inherit",
        displayName: "Child Inherit",
        description: "Child agent that inherits its caller route.",
        systemPrompt: "Inspect the requested code only.",
        tools: ["read"],
        timeoutMs: 30_000,
      });
      const runtime = new ScriptedRuntime(() => ({
        async prompt(text, session) {
          const tool = session.options.customTools?.find((candidate) => candidate.name === "subagent");
          if (!tool) throw new Error("Expected interactive chat to inject the subagent tool.");
          await tool.execute(
            "child-routing",
            { agent: "child-inherit", task: "inspect routing" },
            undefined,
            undefined,
            {} as never,
          );
          return session.result(`delegated:${text}`);
        },
      }));
      const terminal = new ScriptedTerminal(["delegate routing", "/exit"]);
      const execution = capture(fixture.store, runtime, terminal, { registry });

      expect(
        await runCli(["chat", "--agent", "parent-routed", ...argv], execution.dependencies),
      ).toBe(0);

      const childCall = runtime.runAgent.mock.calls.find(
        ([options]) => options.profile.id === "child-inherit",
      )?.[0];
      expect(childCall).toBeDefined();
      expect(childCall?.model).toBe(expectedModel);
      expect(childCall?.provider ?? childCall?.model?.split("/")[0]).toBe(expectedProvider);
    },
  );

  it("reports the actual provider derived from a runtime-selected model", async () => {
    const fixture = await createFixture();
    await fixture.store.save({
      ...DEFAULT_CONFIG,
      provider: "configured-provider",
      model: "configured-provider/configured-model",
    });
    const runtime = new ScriptedRuntime();
    const createSession = runtime.createSession.bind(runtime);
    vi.spyOn(runtime, "createSession").mockImplementation(async (options) => {
      const session = (await createSession(options)) as FakeSession;
      session.modelReference = "runtime-provider/runtime-selected-model";
      return session;
    });
    const terminal = new ScriptedTerminal(["/status", "/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(["chat", "--provider", "requested-provider"], execution.dependencies),
    ).toBe(0);

    expect(runtime.createCalls[0]?.provider).toBe("requested-provider");
    expect(runtime.createCalls[0]?.model).toBeUndefined();
    expect(execution.stdout.text).toContain("Provider: runtime-provider");
    expect(execution.stdout.text).toContain("Model: runtime-provider/runtime-selected-model");
    expect(execution.stdout.text).not.toContain("Provider: requested-provider");
  });

  it("routes the injected subagent tool through the model selected by /model", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime(() => ({
      async prompt(text, session) {
        const subagentTool = session.options.customTools?.find((tool) => tool.name === "subagent");
        if (!subagentTool) throw new Error("Expected the interactive session to inject subagent.");
        await subagentTool.execute(
          "subagent-call",
          { agent: "scout", task: "inspect the active routing" },
          undefined,
          undefined,
          {} as never,
        );
        return session.result(`delegated:${text}`);
      },
    }));
    const terminal = new ScriptedTerminal([
      "/model switched-provider/switched-model",
      "delegate this task",
      "/exit",
    ]);
    const execution = capture(fixture.store, runtime, terminal, { cwd: fixture.home });

    expect(await runCli(["chat"], execution.dependencies)).toBe(0);

    expect(runtime.sessions[0]?.setModelCalls).toEqual(["switched-provider/switched-model"]);
    expect(runtime.runAgent).toHaveBeenCalledTimes(1);
    expect(runtime.runAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ id: "scout" }),
        task: expect.stringContaining('"objective": "inspect the active routing"'),
        provider: "switched-provider",
        model: "switched-provider/switched-model",
        persistSession: false,
      }),
    );
  });

  it("derives the provider from an explicit model ahead of configured defaults", async () => {
    const fixture = await createFixture();
    await fixture.store.save({
      ...DEFAULT_CONFIG,
      provider: "configured-provider",
      model: "configured-provider/configured-model",
    });
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(
        ["chat", "--model", "explicit-provider/explicit-model"],
        execution.dependencies,
      ),
    ).toBe(0);

    expect(runtime.createCalls[0]).toMatchObject({
      provider: "explicit-provider",
      model: "explicit-provider/explicit-model",
    });
  });

  it("drops an incompatible configured model when only the provider is explicit", async () => {
    const fixture = await createFixture();
    await fixture.store.save({
      ...DEFAULT_CONFIG,
      provider: "configured-provider",
      model: "configured-provider/configured-model",
    });
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(["chat", "--provider", "explicit-provider"], execution.dependencies),
    ).toBe(0);

    expect(runtime.createCalls[0]?.provider).toBe("explicit-provider");
    expect(runtime.createCalls[0]?.model).toBeUndefined();
  });

  it("rejects an explicit provider that conflicts with the explicit model", async () => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(
      await runCli(
        ["chat", "--provider", "alpha", "--model", "beta/approved-model"],
        execution.dependencies,
      ),
    ).toBe(1);

    expect(runtime.createCalls).toHaveLength(0);
    expect(terminal.closed).toBe(true);
    expect(execution.stderr.text).toContain(
      "Provider 'alpha' conflicts with model reference 'beta/approved-model'",
    );
  });

  it.each([
    {
      name: "a positional prompt",
      argv: ["chat", "prompt-is-not-accepted"],
      message: "Interactive chat does not accept a prompt argument",
    },
    {
      name: "JSON output",
      argv: ["chat", "--json"],
      message: "Interactive chat does not support --json",
    },
  ])("rejects $name before opening a session", async ({ argv, message }) => {
    const fixture = await createFixture();
    const runtime = new ScriptedRuntime();
    const terminal = new ScriptedTerminal(["/exit"]);
    const execution = capture(fixture.store, runtime, terminal);

    expect(await runCli(argv, execution.dependencies)).toBe(2);

    expect(runtime.createCalls).toHaveLength(0);
    expect(terminal.readPrompts).toEqual([]);
    expect(execution.stderr.text).toContain(message);
    expect(execution.stderr.text).toContain("Run 'ateva-agent --help' for usage.");
  });
});

type TerminalInput =
  | string
  | undefined
  | ((terminal: ScriptedTerminal) => string | undefined | Promise<string | undefined>);

class ScriptedTerminal implements InteractiveTerminal {
  readonly readPrompts: string[] = [];
  clearCalls = 0;
  closeCalls = 0;
  cancelPendingReadCalls = 0;
  removeInterruptCalls = 0;
  closed = false;
  #interruptListener: (() => void) | undefined;

  constructor(private readonly inputs: TerminalInput[]) {}

  async readLine(prompt: string): Promise<string | undefined> {
    this.readPrompts.push(prompt);
    const input = this.inputs.shift();
    return typeof input === "function" ? await input(this) : input;
  }

  onInterrupt(listener: () => void): () => void {
    this.#interruptListener = listener;
    return () => {
      this.removeInterruptCalls += 1;
      if (this.#interruptListener === listener) this.#interruptListener = undefined;
    };
  }

  interrupt(): void {
    this.#interruptListener?.();
  }

  cancelPendingRead(): void {
    this.cancelPendingReadCalls += 1;
  }

  clear(): void {
    this.clearCalls += 1;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCalls += 1;
  }
}

interface SessionBehavior {
  refreshModels?: (session: FakeSession) => TestModelCatalog;
  prompt?: (text: string, session: FakeSession) => Promise<AtevaPromptResult>;
  abort?: (session: FakeSession) => Promise<void>;
  dispose?: (session: FakeSession) => void;
}

class FakeSession implements AtevaSessionHandle {
  readonly agentId: string;
  readonly prompts: string[] = [];
  readonly setModelCalls: string[] = [];
  readonly setThinkingLevelCalls: ThinkingLevel[] = [];
  refreshModelsCalls = 0;
  #lastModelCatalog: TestModelCatalog = { models: [] };
  modelReference: string | undefined;
  thinkingLevel: ThinkingLevel;
  abortCalls = 0;
  disposeCalls = 0;
  disposed = false;

  constructor(
    readonly sessionId: string,
    readonly options: CreateAtevaSessionOptions,
    private readonly behavior: SessionBehavior = {},
  ) {
    this.agentId = options.profile.id;
    this.modelReference = options.model;
    this.thinkingLevel = options.thinkingLevel ?? DEFAULT_CONFIG.thinkingLevel;
  }

  async prompt(text: string): Promise<AtevaPromptResult> {
    this.prompts.push(text);
    if (this.behavior.prompt) return await this.behavior.prompt(text, this);
    return this.result(`reply(${this.sessionId}):${text}`);
  }

  get modelsJsonError(): string | undefined {
    return this.#lastModelCatalog.error;
  }

  async refreshModels(): Promise<TestModelCatalog> {
    this.refreshModelsCalls += 1;
    this.#lastModelCatalog =
      this.behavior.refreshModels?.(this) ??
      modelCatalog(
        model("local/approved-model", "Approved Model"),
        model("switched-provider/switched-model", "Switched Model"),
      );
    return this.#lastModelCatalog;
  }

  async setModel(reference: string): Promise<void> {
    this.setModelCalls.push(reference);
    this.modelReference = reference;
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.setThinkingLevelCalls.push(level);
    this.thinkingLevel = level;
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    await this.behavior.abort?.(this);
  }

  dispose(): void {
    this.disposeCalls += 1;
    this.disposed = true;
    this.behavior.dispose?.(this);
  }

  emit(event: AtevaSessionEvent): void {
    this.options.onEvent?.(event);
  }

  result(output: string): AtevaPromptResult {
    return {
      sessionId: this.sessionId,
      agentId: this.agentId,
      output,
    };
  }
}

class ScriptedRuntime implements CliRuntime {
  readonly createCalls: CreateAtevaSessionOptions[] = [];
  readonly sessions: FakeSession[] = [];
  readonly runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
    sessionId: "subagent-session",
    agentId: options.profile.id,
    output: "subagent-output",
  }));
  createError: Error | undefined;

  constructor(
    private readonly behaviorFactory: (
      options: CreateAtevaSessionOptions,
      sessionNumber: number,
    ) => SessionBehavior = () => ({}),
  ) {}

  async createSession(options: CreateAtevaSessionOptions): Promise<AtevaSessionHandle> {
    this.createCalls.push(options);
    if (this.createError) throw this.createError;
    const sessionNumber = this.sessions.length + 1;
    const session = new FakeSession(
      `session-${sessionNumber}`,
      options,
      this.behaviorFactory(options, sessionNumber),
    );
    this.sessions.push(session);
    return session;
  }
}

interface TestModelCatalogEntry {
  reference: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

interface TestModelCatalog {
  models: TestModelCatalogEntry[];
  error?: string;
}

function model(reference: string, name: string): TestModelCatalogEntry {
  const separator = reference.indexOf("/");
  return {
    reference,
    provider: reference.slice(0, separator),
    id: reference.slice(separator + 1),
    name,
    reasoning: false,
    contextWindow: 32_768,
    maxTokens: 8_192,
  };
}

function modelCatalog(...models: TestModelCatalogEntry[]): TestModelCatalog {
  return { models };
}

class BufferWriter implements CliWriter {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

async function createFixture(): Promise<{ home: string; store: ConfigStore }> {
  const home = await mkdtemp(join(tmpdir(), "ateva-agent-interactive-test-"));
  cleanup.push(home);
  const store = new ConfigStore(resolveAtevaPaths(home));
  await store.initialize();
  return { home, store };
}

function capture(
  store: ConfigStore,
  runtime: CliRuntime,
  terminal: InteractiveTerminal,
  overrides: Partial<Parameters<typeof runCli>[1]> = {},
) {
  const stdout = new BufferWriter();
  const stderr = new BufferWriter();
  return {
    stdout,
    stderr,
    dependencies: {
      cwd: process.cwd(),
      env: {},
      stdout,
      stderr,
      readStdin: async () => "",
      configStore: store,
      runtime,
      interactiveTerminal: terminal,
      ...overrides,
    },
  };
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Promise did not settle within ${timeoutMs}ms.`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
