import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AcpStdioOptions } from "../../src/acp/server.js";
import { AgentRegistry } from "../../src/agents/registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import type { RunAgentOptions } from "../../src/runtime/types.js";
import { helpText, runCli, sanitizeUserFacingError, type CliRuntime } from "../../src/cli/app.js";
import type { DoctorReport } from "../../src/cli/doctor.js";
import type { RunPiInteractiveOptions } from "../../src/cli/pi-interactive.js";
import type { WorkflowRunner } from "../../src/cli/workflow-adapter.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("ATEVA Agent CLI", () => {
  it("shows branded help and version without exposing the internal engine", async () => {
    const help = capture();
    expect(await runCli(["--help"], help.dependencies)).toBe(0);
    expect(help.stdout.text).toContain("ATEVA Agent");
    expect(help.stdout.text).toContain("workflow validate");
    expect(help.stdout.text).toContain("session list");
    expect(help.stdout.text).toContain("acp");
    expect(help.stdout.text).toContain("lsp diagnostics");
    expect(help.stdout.text).not.toMatch(/\bpi\b/iu);
    expect(helpText()).not.toContain(".pi");

    const version = capture();
    expect(await runCli(["--version"], version.dependencies)).toBe(0);
    expect(version.stdout.text).toBe("ateva-agent 0.1.0\n");
  });

  it("initializes and shows configuration under the ATEVA Agent home", async () => {
    const fixture = await createFixture();
    const initialized = capture({ configStore: fixture.store });
    expect(await runCli(["config", "init"], initialized.dependencies)).toBe(0);
    expect(initialized.stdout.text).toContain("Initialized ATEVA Agent configuration");

    const persisted = JSON.parse(await readFile(fixture.store.paths.configFile, "utf8")) as {
      defaultAgent: string;
      telemetry: boolean;
    };
    expect(persisted.defaultAgent).toBe("coder");
    expect(persisted.telemetry).toBe(false);

    const shown = capture({ configStore: fixture.store });
    expect(await runCli(["config", "show"], shown.dependencies)).toBe(0);
    const shownConfig = JSON.parse(shown.stdout.text) as { home: string };
    expect(shownConfig.home).toBe(fixture.store.paths.home);
    expect(shown.stdout.text).not.toContain("credentials");
  });

  it("lists profiles and runs the default or a named agent", async () => {
    const fixture = await createFixture(true);
    const calls: RunAgentOptions[] = [];
    const runtime: CliRuntime = {
      async runAgent(options) {
        calls.push(options);
        options.onEvent?.({
          type: "ateva.message.delta",
          sessionId: "session-1",
          text: "done",
        });
        return {
          sessionId: "session-1",
          agentId: options.profile.id,
          output: "done",
          stopReason: "stop",
        };
      },
    };

    const listed = capture({ configStore: fixture.store, runtime });
    expect(await runCli(["agent", "list"], listed.dependencies)).toBe(0);
    expect(listed.stdout.text).toContain("automotive-reviewer");
    expect(listed.stdout.text).toContain("coder");

    const run = capture({ configStore: fixture.store, runtime });
    expect(await runCli(["run", "inspect", "the", "project"], run.dependencies)).toBe(0);
    expect(run.stdout.text).toBe("done\n");
    expect(calls[0]?.profile.id).toBe("coder");
    expect(calls[0]?.task).toBe("inspect the project");
    expect(calls[0]?.customTools?.map((tool) => tool.name)).toContain("subagent");

    const named = capture({ configStore: fixture.store, runtime });
    expect(await runCli(["agent", "run", "reviewer", "review", "changes"], named.dependencies)).toBe(0);
    expect(calls[1]?.profile.id).toBe("reviewer");
    expect(calls[1]?.task).toBe("review changes");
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
    "routes child agents from agent run: $name",
    async ({ argv, expectedProvider, expectedModel }) => {
      const fixture = await createFixture(true);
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
      const calls: RunAgentOptions[] = [];
      const runtime: CliRuntime = {
        async runAgent(options) {
          calls.push(options);
          if (options.profile.id === "parent-routed") {
            const tool = options.customTools?.find((candidate) => candidate.name === "subagent");
            if (!tool) throw new Error("Expected agent run to inject the subagent tool.");
            await tool.execute(
              "child-routing",
              { agent: "child-inherit", task: "inspect routing" },
              undefined,
              undefined,
              {} as never,
            );
          }
          return {
            sessionId: `session-${options.profile.id}`,
            agentId: options.profile.id,
            output: options.profile.id,
          };
        },
      };
      const execution = capture({ configStore: fixture.store, registry, runtime });

      expect(
        await runCli(
          ["agent", "run", "parent-routed", ...argv, "delegate routing"],
          execution.dependencies,
        ),
      ).toBe(0);

      const childCall = calls.find((options) => options.profile.id === "child-inherit");
      expect(childCall).toBeDefined();
      expect(childCall?.model).toBe(expectedModel);
      expect(childCall?.provider ?? childCall?.model?.split("/")[0]).toBe(expectedProvider);
    },
  );

  it("reads a run prompt from stdin and forwards model options", async () => {
    const fixture = await createFixture(true);
    const runAgent = vi.fn(async (options: RunAgentOptions) => ({
      sessionId: "session-stdin",
      agentId: options.profile.id,
      output: "stdin-ok",
    }));
    const execution = capture({
      configStore: fixture.store,
      runtime: { runAgent },
      readStdin: async () => "task from stdin\n",
      env: { ATEVA_AGENT_API_KEY: "secret-value" },
    });
    expect(
      await runCli(
        ["run", "--provider", "local", "--model", "local/test", "--thinking", "low", "--no-session"],
        execution.dependencies,
      ),
    ).toBe(0);
    const options = runAgent.mock.calls[0]?.[0];
    expect(options?.task).toBe("task from stdin");
    expect(options?.provider).toBe("local");
    expect(options?.model).toBe("local/test");
    expect(options?.thinkingLevel).toBe("low");
    expect(options?.persistSession).toBe(false);
    expect(options?.apiKey).toBe("secret-value");
    expect(execution.stdout.text).not.toContain("secret-value");
  });

  it("lists and validates branded workflow definitions", async () => {
    const fixture = await createFixture(true);
    await writeFile(
      join(fixture.store.paths.workflowsDir, "review.yaml"),
      validWorkflow,
      "utf8",
    );

    const listed = capture({ configStore: fixture.store });
    expect(await runCli(["workflow", "list"], listed.dependencies)).toBe(0);
    expect(listed.stdout.text).toContain("code-review");
    expect(listed.stdout.text).toContain("Code Review");

    const validated = capture({ configStore: fixture.store });
    expect(await runCli(["workflow", "validate", "code-review"], validated.dependencies)).toBe(0);
    expect(validated.stdout.text).toContain("Valid workflow: code-review 1.0.0");
  });

  it("runs a workflow through the isolated workflow adapter", async () => {
    const fixture = await createFixture(true);
    await writeFile(
      join(fixture.store.paths.workflowsDir, "review.yaml"),
      validWorkflow,
      "utf8",
    );
    const runner = vi.fn<WorkflowRunner>(async (options) => ({
      runId: "run-1",
      workflowName: options.definition.metadata.name,
      status: "succeeded",
      startedAt: "2026-07-14T00:00:00.000Z",
      finishedAt: "2026-07-14T00:00:01.000Z",
      steps: {},
      output: {
        format: "text",
        value: `review:${String(options.inputs.topic)}`,
        uri: "memory://run-1/review",
        evidence: [],
        consumedOutputs: [],
      },
    }));
    const execution = capture({
      configStore: fixture.store,
      runtime: fakeRuntime(),
      workflowRunner: runner,
    });
    expect(
      await runCli(
        ["workflow", "run", "code-review", "--input", "topic=brakes"],
        execution.dependencies,
      ),
    ).toBe(0);
    expect(execution.stdout.text).toBe("review:brakes\n");
    expect(runner).toHaveBeenCalledOnce();
  });

  it("routes the default interactive command through the Pi TUI bridge", async () => {
    const fixture = await createFixture(true);
    const piInteractive = vi.fn(async (_options: RunPiInteractiveOptions) => 0);
    const execution = capture({
      configStore: fixture.store,
      interactive: true,
      piInteractive,
    });

    expect(
      await runCli(
        ["chat", "--model", "local/test", "--thinking", "high", "--no-session"],
        execution.dependencies,
      ),
    ).toBe(0);
    expect(piInteractive).toHaveBeenCalledOnce();
    expect(piInteractive.mock.calls[0]?.[0]).toMatchObject({
      cwd: process.cwd(),
      model: "local/test",
      thinkingLevel: "high",
      persistSession: false,
    });
  });

  it("opens the session center when the interactive app starts without a command", async () => {
    const fixture = await createFixture(true);
    const piInteractive = vi.fn(async (_options: RunPiInteractiveOptions) => 0);
    const execution = capture({
      configStore: fixture.store,
      interactive: true,
      piInteractive,
    });

    expect(await runCli([], execution.dependencies)).toBe(0);
    expect(piInteractive).toHaveBeenCalledOnce();
    expect(piInteractive.mock.calls[0]?.[0]).toMatchObject({
      showSessionCenterOnStart: true,
    });
  });

  it("routes projectless chat and run sessions through the managed global workspace", async () => {
    const fixture = await createFixture(true);
    const piInteractive = vi.fn(async (_options: RunPiInteractiveOptions) => 0);
    const chat = capture({
      configStore: fixture.store,
      interactive: true,
      piInteractive,
    });

    expect(await runCli(["chat", "--global"], chat.dependencies)).toBe(0);
    expect(piInteractive.mock.calls[0]?.[0].cwd).toBe(fixture.store.paths.globalWorkspaceDir);

    const runAgent = vi.fn(async (options: RunAgentOptions) => ({
      sessionId: "session-global",
      agentId: options.profile.id,
      output: "global-ok",
    }));
    const run = capture({
      configStore: fixture.store,
      runtime: { runAgent },
    });

    expect(await runCli(["run", "--global", "inspect"], run.dependencies)).toBe(0);
    expect(runAgent.mock.calls[0]?.[0].cwd).toBe(fixture.store.paths.globalWorkspaceDir);

    const invalid = capture({
      configStore: fixture.store,
      interactive: true,
      piInteractive,
    });
    expect(
      await runCli(
        ["chat", "--global", "--cwd", process.cwd()],
        invalid.dependencies,
      ),
    ).toBe(2);
    expect(invalid.stderr.text).toContain("--global cannot be combined with --cwd");
  });

  it("starts the ACP stdio adapter without writing non-protocol output", async () => {
    const fixture = await createFixture(true);
    const acpRunner = vi.fn(async (_options: AcpStdioOptions) => undefined);
    const runtime: CliRuntime = {
      async runAgent() { throw new Error("not used"); },
      async createSession() { throw new Error("not used by the injected ACP runner"); },
    };
    const execution = capture({ configStore: fixture.store, runtime, acpRunner });
    expect(await runCli(["acp", "--agent", "reviewer", "--no-session"], execution.dependencies)).toBe(0);
    expect(execution.stdout.text).toBe("");
    expect(acpRunner).toHaveBeenCalledOnce();
    expect(acpRunner.mock.calls[0]?.[0]).toMatchObject({
      profile: { id: "reviewer" },
      persistSession: false,
    });
  });

  it("lists built-in LSP server definitions without starting them", async () => {
    const fixture = await createFixture(true);
    const execution = capture({ configStore: fixture.store });
    expect(await runCli(["lsp", "list"], execution.dependencies)).toBe(0);
    expect(execution.stdout.text).toContain("clangd");
    expect(execution.stdout.text).toContain("typescript-language-server");
  });
  it("prints deterministic doctor output and returns failure for required checks", async () => {
    const fixture = await createFixture();
    const report: DoctorReport = {
      checks: [
        { name: "Node.js", status: "ok", message: "22.19.0" },
        { name: "Bash", status: "error", message: "not found" },
      ],
    };
    const diagnostics = capture({
      configStore: fixture.store,
      doctor: async () => report,
    });
    expect(await runCli(["doctor"], diagnostics.dependencies)).toBe(1);
    expect(diagnostics.stdout.text).toContain("ATEVA Agent diagnostics");
    expect(diagnostics.stdout.text).toContain("[FAIL] Bash: not found");
  });

  it("sanitizes internal engine names in user-facing errors", () => {
    const message = sanitizeUserFacingError(
      new Error("@earendil-works/pi-coding-agent read .pi/settings and PI_OFFLINE"),
    );
    expect(message).toBe("ATEVA Agent engine read .ateva-agent/settings and ATEVA_AGENT_OFFLINE");
    expect(message).not.toMatch(/\bpi\b/iu);
  });
});

function capture(overrides: Partial<Parameters<typeof runCli>[1]> = {}) {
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
      registry: new AgentRegistry(),
      ...overrides,
    },
  };
}

class BufferWriter {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

async function createFixture(initialize = false): Promise<{ home: string; store: ConfigStore }> {
  const home = await mkdtemp(join(tmpdir(), "ateva-agent-cli-"));
  temporaryDirectories.push(home);
  const store = new ConfigStore(resolveAtevaPaths(home));
  if (initialize) await store.initialize();
  return { home, store };
}

function fakeRuntime(): CliRuntime {
  return {
    async runAgent(options) {
      return {
        sessionId: "session-fake",
        agentId: options.profile.id,
        output: "ok",
      };
    },
  };
}

const validWorkflow = `apiVersion: ateva-agent/v1
kind: Workflow
metadata:
  name: code-review
  displayName: Code Review
  version: 1.0.0
spec:
  inputs:
    topic:
      type: string
      required: true
  root:
    id: review
    type: single
    role: reviewer
    task: Review {{ inputs.topic }}
  result:
    step: review
`;
