import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
  resourceLoaderOptions: [] as Array<Record<string, unknown>>,
  nextSessionId: 0,
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
  const modelRuntime = {
    getModel: vi.fn(),
    getModels: vi.fn(() => []),
    getAvailable: vi.fn(async () => []),
    getAvailableSnapshot: vi.fn(() => []),
    getError: vi.fn(() => undefined),
    reloadConfig: vi.fn(async () => undefined),
    setRuntimeApiKey: vi.fn(async () => undefined),
  };

  class DefaultResourceLoader {
    constructor(options: Record<string, unknown>) {
      pi.resourceLoaderOptions.push(options);
    }

    async reload(): Promise<void> {}
  }

  return {
    createAgentSession: vi.fn(async () => {
      const session = {
        sessionId: `context-policy-${++pi.nextSessionId}`,
        model: undefined,
        thinkingLevel: "medium",
        modelRuntime,
        messages: [],
        subscribe: vi.fn(() => vi.fn()),
        prompt: vi.fn(),
        setModel: vi.fn(),
        setThinkingLevel: vi.fn(),
        abort: vi.fn(),
        dispose: vi.fn(),
      };
      return { session, modelFallbackMessage: undefined };
    }),
    DefaultResourceLoader,
    ModelRuntime: { create: vi.fn(async () => modelRuntime) },
    resolveCliModel: vi.fn(() => ({ model: undefined, thinkingLevel: "medium" })),
    SessionManager: {
      create: vi.fn(() => ({})),
      inMemory: vi.fn(() => ({})),
    },
    SettingsManager: { inMemory: vi.fn(() => ({})) },
  };
});

import { AgentRegistry } from "../../src/agents/registry.js";
import type { AgentProfile } from "../../src/agents/types.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";
import type {
  CreateAtevaSessionOptions,
  AtevaPromptResult,
  RunAgentOptions,
} from "../../src/runtime/types.js";
import { RuntimeSubagentInvoker } from "../../src/subagents/runtime-invoker.js";
import type {
  SubagentInvokeOptions,
  SubagentTaskPacket,
} from "../../src/subagents/types.js";

const KIB = 1024;
const MAX_RULE_FILES = 16;
const MAX_RULE_FILE_BYTES = 64 * KIB;
const MAX_RULE_TOTAL_BYTES = 256 * KIB;

describe("controlled project rules", () => {
  const cleanupRoots: string[] = [];

  beforeEach(() => {
    pi.resourceLoaderOptions.length = 0;
  });

  afterEach(async () => {
    await Promise.all(
      cleanupRoots.splice(0).map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 }),
      ),
    );
  });

  it("enables automatic AGENTS.md and Skill discovery", async () => {
    const workspace = await temporaryWorkspace();
    await Promise.all([
      mkdir(join(workspace, ".ateva-agent", "skills"), { recursive: true }),
      mkdir(join(workspace, ".agents", "skills"), { recursive: true }),
      writeFile(join(workspace, "AGENTS.md"), "AGENTS_AUTOLOAD_MUST_APPEAR", "utf8"),
      writeFile(join(workspace, "CLAUDE.md"), "CLAUDE_AUTOLOAD_MUST_NOT_APPEAR", "utf8"),
    ]);

    const options = await createCapturedSession(workspace, profile("no-rules"));
    const override = options.agentsFilesOverride as
      | ((base: { agentsFiles: Array<{ path: string; content: string }> }) => {
          agentsFiles: Array<{ path: string; content: string }>;
        })
      | undefined;
    const discovered = [
      { path: join(workspace, "AGENTS.md"), content: "AGENTS_AUTOLOAD_MUST_APPEAR" },
      { path: join(workspace, "CLAUDE.md"), content: "CLAUDE_AUTOLOAD_MUST_NOT_APPEAR" },
    ];

    expect(options.noContextFiles).toBe(false);
    expect(options.noSkills).toBe(false);
    expect(override?.({ agentsFiles: discovered }).agentsFiles).toEqual(discovered.slice(0, 1));
    expect(options.additionalSkillPaths).toEqual([
      join(workspace, ".ateva-agent", "skills"),
      join(workspace, ".agents", "skills"),
    ]);
  });

  it("adds explicitly allowlisted rule files directly to the system prompt in declaration order", async () => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    await Promise.all([
      writeFile(join(workspace, "AGENTS.md"), "AUTO_AGENTS_RULE", "utf8"),
      writeFile(join(workspace, "CLAUDE.md"), "CLAUDE_RULE_NOT_AUTO_LOADED", "utf8"),
      writeFile(join(workspace, "rules", "shared.md"), "FIRST_ALLOWED_RULE", "utf8"),
      writeFile(join(workspace, "rules", "review.md"), "SECOND_ALLOWED_RULE", "utf8"),
      writeFile(join(workspace, "rules", "other.md"), "UNSELECTED_SIBLING_RULE", "utf8"),
    ]);

    const options = await createCapturedSession(
      workspace,
      profile("selected-rules", ["rules/shared.md", "rules/review.md"]),
    );
    const prompt = systemPromptFrom(options);

    expect(options.noContextFiles).toBe(false);
    expect(prompt).toContain("FIRST_ALLOWED_RULE");
    expect(prompt).toContain("SECOND_ALLOWED_RULE");
    expect(prompt.indexOf("FIRST_ALLOWED_RULE")).toBeLessThan(prompt.indexOf("SECOND_ALLOWED_RULE"));
    expect(prompt).not.toContain("UNSELECTED_SIBLING_RULE");
  });

  it.each([
    ["absolute paths", (workspace: string) => resolve(workspace, "rule.md"), /relative|absolute/i],
    ["parent traversal", () => "../outside/rule.md", /outside|traversal|\.\./i],
    ["missing files", () => "rules/missing.md", /does not exist|missing/i],
    ["directories", () => "rules", /regular file|not a file|directory/i],
  ])("rejects %s", async (_case, rulePath, expected) => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    await writeFile(join(workspace, "rule.md"), "RULE", "utf8");

    await expect(
      createCapturedSession(workspace, profile("invalid-rule", [rulePath(workspace)])),
    ).rejects.toThrow(expected);
  });

  it("rejects a junction or symlink whose canonical rule target escapes contextRoot", async () => {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await writeFile(join(outside, "rule.md"), "OUTSIDE_RULE", "utf8");
    await symlink(outside, join(workspace, "escape"), process.platform === "win32" ? "junction" : "dir");

    await expect(
      createCapturedSession(workspace, profile("escaping-rule", ["escape/rule.md"])),
    ).rejects.toThrow(/outside|escape|contextRoot/i);
  });

  it("allows exactly 16 rule files and rejects the seventeenth", async () => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    const paths = Array.from({ length: MAX_RULE_FILES + 1 }, (_, index) => `rules/${index}.md`);
    await Promise.all(paths.map((path) => writeFile(join(workspace, path), `RULE_${path}`, "utf8")));

    await expect(
      createCapturedSession(workspace, profile("sixteen-rules", paths.slice(0, MAX_RULE_FILES))),
    ).resolves.toBeDefined();
    await expect(
      createCapturedSession(workspace, profile("seventeen-rules", paths)),
    ).rejects.toThrow(/16|too many|maximum/i);
  });

  it("allows a 64 KiB UTF-8 rule and rejects one byte more", async () => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    await writeFile(join(workspace, "rules", "exact.md"), "x".repeat(MAX_RULE_FILE_BYTES), "utf8");
    await writeFile(join(workspace, "rules", "large.md"), "x".repeat(MAX_RULE_FILE_BYTES + 1), "utf8");

    await expect(
      createCapturedSession(workspace, profile("exact-file-size", ["rules/exact.md"])),
    ).resolves.toBeDefined();
    await expect(
      createCapturedSession(workspace, profile("oversized-file", ["rules/large.md"])),
    ).rejects.toThrow(/64|65536|too large|exceeds/i);
  });

  it("measures rule limits in UTF-8 bytes rather than JavaScript characters", async () => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    const twoByteCharacter = "é";
    await writeFile(
      join(workspace, "rules", "utf8-too-large.md"),
      twoByteCharacter.repeat(MAX_RULE_FILE_BYTES / 2 + 1),
      "utf8",
    );

    await expect(
      createCapturedSession(workspace, profile("utf8-byte-limit", ["rules/utf8-too-large.md"])),
    ).rejects.toThrow(/64|65536|too large|exceeds/i);
  });

  it("allows exactly 256 KiB in total and rejects one additional byte", async () => {
    const workspace = await temporaryWorkspace();
    await mkdir(join(workspace, "rules"));
    const exactPaths = Array.from({ length: 4 }, (_, index) => `rules/exact-${index}.md`);
    await Promise.all(
      exactPaths.map((path) => writeFile(join(workspace, path), "x".repeat(MAX_RULE_FILE_BYTES), "utf8")),
    );
    await writeFile(join(workspace, "rules", "one-byte.md"), "x", "utf8");

    await expect(
      createCapturedSession(workspace, profile("exact-total-size", exactPaths)),
    ).resolves.toBeDefined();
    await expect(
      createCapturedSession(workspace, profile("oversized-total", [...exactPaths, "rules/one-byte.md"])),
    ).rejects.toThrow(/256|262144|total|exceeds/i);
  });

  async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-policy-"));
    cleanupRoots.push(root);
    return root;
  }

  async function temporaryWorkspace(): Promise<string> {
    const root = await temporaryRoot();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    return workspace;
  }
});

describe("structured subagent task packets", () => {
  const cleanupRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(cleanupRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("renders every packet section deterministically before invoking an isolated session", async () => {
    const { invoker, runAgent } = await packetInvoker();
    const packet: SubagentTaskPacket = {
      objective: "Review the diagnostics decoder",
      scope: {
        paths: ["src/diag/decoder.c", "test/diag/decoder.test.c"],
        symbols: ["DecodeDtc", "ReadDid"],
      },
      constraints: ["Do not modify files", "Report evidence with line numbers"],
      contextRefs: [
        { kind: "file", value: "docs/uds.md" },
        { kind: "symbol", value: "Dcm_MainFunction" },
        { kind: "workflow-output", value: "steps.scan.output" },
        { kind: "note", value: "Focus on bounds and endianness" },
      ],
      acceptanceCriteria: ["All high-severity findings have evidence", "No speculative findings"],
    };

    await invoker.invoke(packetInvocation("packet-reviewer", packet));
    const first = runAgent.mock.calls[0]?.[0];
    await invoker.invoke(packetInvocation("packet-reviewer", structuredClone(packet)));
    const second = runAgent.mock.calls[1]?.[0];

    expect(first?.task).toBe(second?.task);
    expectOrdered(first?.task ?? "", [
      "Review the diagnostics decoder",
      "src/diag/decoder.c",
      "test/diag/decoder.test.c",
      "DecodeDtc",
      "ReadDid",
      "Do not modify files",
      "Report evidence with line numbers",
      "docs/uds.md",
      "Dcm_MainFunction",
      "steps.scan.output",
      "Focus on bounds and endianness",
      "All high-severity findings have evidence",
      "No speculative findings",
    ]);
    expect(first?.persistSession).toBe(false);
  });

  it("normalizes a legacy task to the same packet rendering as an objective-only packet", async () => {
    const { invoker, runAgent } = await packetInvoker();

    await invoker.invoke({ agent: "packet-reviewer", task: "Inspect CAN parsing" });
    await invoker.invoke(packetInvocation("packet-reviewer", { objective: "Inspect CAN parsing" }));

    expect(runAgent.mock.calls[0]?.[0].task).toBe(runAgent.mock.calls[1]?.[0].task);
  });

  it("requires exactly one of legacy task or packet and rejects an empty objective", async () => {
    const { invoker, runAgent } = await packetInvoker();

    await expect(
      invoker.invoke({ agent: "packet-reviewer" } as SubagentInvokeOptions),
    ).rejects.toThrow(/exactly one|task|packet/i);
    await expect(
      invoker.invoke({
        agent: "packet-reviewer",
        task: "legacy",
        packet: { objective: "packet" },
      } as SubagentInvokeOptions),
    ).rejects.toThrow(/exactly one|task|packet/i);
    await expect(
      invoker.invoke(packetInvocation("packet-reviewer", { objective: "   " })),
    ).rejects.toThrow(/objective|non-empty/i);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("does not carry a previous task or parent conversation into the next packet", async () => {
    const { invoker, runAgent } = await packetInvoker();
    const parentHistorySentinel = "PARENT_HISTORY_MUST_NOT_LEAK";

    await invoker.invoke({ agent: "packet-reviewer", task: parentHistorySentinel });
    await invoker.invoke(packetInvocation("packet-reviewer", { objective: "Review only the assigned file" }));

    const next = runAgent.mock.calls[1]?.[0];
    expect(next?.task).toContain("Review only the assigned file");
    expect(next?.task).not.toContain(parentHistorySentinel);
    expect(next?.persistSession).toBe(false);
  });

  it("passes the parent workspace as contextRoot even when a child cwd is selected", async () => {
    const { invoker, runAgent, workspace } = await packetInvoker(true);

    await invoker.invoke({ agent: "packet-reviewer", task: "Inspect nested code", cwd: "nested" });

    const options = runAgent.mock.calls[0]?.[0] as RunAgentOptions & { contextRoot?: string };
    expect(options.cwd).not.toBe(workspace);
    expect(options.contextRoot).toBe(workspace);
    expect(isAbsolute(options.contextRoot ?? "")).toBe(true);
  });

  async function packetInvoker(withNested = false): Promise<{
    invoker: RuntimeSubagentInvoker;
    runAgent: ReturnType<typeof vi.fn<(options: RunAgentOptions) => Promise<AtevaPromptResult>>>;
    workspace: string;
  }> {
    const root = await mkdtemp(join(tmpdir(), "ateva-task-packet-"));
    cleanupRoots.push(root);
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    if (withNested) await mkdir(join(workspace, "nested"));
    const runAgent = vi.fn(async (options: RunAgentOptions): Promise<AtevaPromptResult> => ({
      sessionId: `session-${runAgent.mock.calls.length}`,
      agentId: options.profile.id,
      output: options.task,
    }));
    const registry = new AgentRegistry([profile("packet-reviewer")]);
    const invoker = new RuntimeSubagentInvoker({ cwd: workspace, registry, runtime: { runAgent } });
    return { invoker, runAgent, workspace };
  }
});

function profile(id: string, projectRules?: readonly string[]): AgentProfile {
  return {
    id,
    displayName: id,
    description: `Test profile ${id}`,
    systemPrompt: `SYSTEM_PROMPT_${id}`,
    tools: ["read"],
    timeoutMs: 30_000,
    ...(projectRules ? { contextPolicy: { projectRules } } : {}),
  };
}

async function createCapturedSession(
  workspace: string,
  agentProfile: AgentProfile,
): Promise<Record<string, unknown>> {
  const store = new ConfigStore(resolveAtevaPaths(join(workspace, ".test-home")));
  const runtime = new AtevaRuntimeFactory(store);
  const handle = await runtime.createSession({
    cwd: workspace,
    contextRoot: workspace,
    profile: agentProfile,
    persistSession: false,
  } as CreateAtevaSessionOptions);
  handle.dispose();
  const captured = pi.resourceLoaderOptions.at(-1);
  if (!captured) throw new Error("Expected ATEVA runtime to create a resource loader.");
  return captured;
}

function systemPromptFrom(options: Record<string, unknown>): string {
  return typeof options.systemPrompt === "string" ? options.systemPrompt : "";
}

function packetInvocation(agent: string, packet: SubagentTaskPacket): SubagentInvokeOptions {
  return { agent, packet } as SubagentInvokeOptions;
}

function expectOrdered(text: string, fragments: readonly string[]): void {
  let previous = -1;
  for (const fragment of fragments) {
    const index = text.indexOf(fragment);
    expect(index, `Expected rendered task to contain ${fragment}`).toBeGreaterThan(previous);
    previous = index;
  }
}
