import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { DEFAULT_CONFIG } from "../../src/config/types.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";

describe("Ateva session controls", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("switches model and thinking level without replacing the session", async () => {
    const root = await createRoot(roots, "ateva-runtime-controls-");
    const runtime = createRuntime(root);
    const session = await runtime.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "anthropic",
      model: "anthropic/claude-haiku-4-5",
      apiKey: "test-key",
      thinkingLevel: "low",
      persistSession: false,
    });
    const sessionId = session.sessionId;

    expect(session.modelReference).toBe("anthropic/claude-haiku-4-5");
    expect(session.thinkingLevel).toBe("low");

    await session.setModel("  anthropic/claude-sonnet-4-5  ");
    session.setThinkingLevel("high");

    expect(session.sessionId).toBe(sessionId);
    expect(session.modelReference).toBe("anthropic/claude-sonnet-4-5");
    expect(session.thinkingLevel).toBe("high");
    session.dispose();
  });

  it("returns branded model errors and rejects controls after disposal", async () => {
    const root = await createRoot(roots, "ateva-runtime-control-errors-");
    const session = await createRuntime(root).createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "anthropic",
      model: "anthropic/claude-haiku-4-5",
      apiKey: "test-key",
      persistSession: false,
    });

    await expect(session.setModel("anthropic/not-a-real-model")).rejects.toThrow(
      "ATEVA Agent model 'anthropic/not-a-real-model' is not available.",
    );
    await expect(session.setModel("invalid-reference")).rejects.toThrow(
      "ATEVA Agent model references must use the form provider/model.",
    );

    session.dispose();
    await expect(session.setModel("anthropic/claude-sonnet-4-5")).rejects.toThrow(
      "ATEVA Agent session is already disposed.",
    );
    expect(() => session.setThinkingLevel("high")).toThrow(
      "ATEVA Agent session is already disposed.",
    );
  });

  it("lets an explicit provider ignore a configured model from another provider", async () => {
    const root = await createRoot(roots, "ateva-runtime-provider-priority-");
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await store.save({
      ...DEFAULT_CONFIG,
      provider: "anthropic",
      model: "anthropic/claude-haiku-4-5",
    });
    const runtime = new AtevaRuntimeFactory(store);

    const session = await runtime.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "openai",
      apiKey: "test-key",
      persistSession: false,
    });

    expect(session.modelReference).toMatch(/^openai\//u);
    session.dispose();
  });

  it("prefers an agent profile model over the global configured model", async () => {
    const root = await createRoot(roots, "ateva-runtime-profile-priority-");
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await store.save({
      ...DEFAULT_CONFIG,
      provider: "openai",
      model: "openai/gpt-5.4-mini",
    });
    const baseProfile = new AgentRegistry().require("scout");
    const session = await new AtevaRuntimeFactory(store).createSession({
      cwd: root,
      profile: { ...baseProfile, model: "anthropic/claude-haiku-4-5" },
      apiKey: "test-key",
      persistSession: false,
    });

    expect(session.modelReference).toBe("anthropic/claude-haiku-4-5");
    session.dispose();
  });

  it("lets an explicit provider ignore a conflicting profile model", async () => {
    const root = await createRoot(roots, "ateva-runtime-profile-provider-");
    const baseProfile = new AgentRegistry().require("scout");
    const session = await createRuntime(root).createSession({
      cwd: root,
      profile: { ...baseProfile, model: "anthropic/claude-haiku-4-5" },
      provider: "openai",
      apiKey: "test-key",
      persistSession: false,
    });

    expect(session.modelReference?.startsWith("openai/")).toBe(true);
    session.dispose();
  });

  it("prefers an explicit model over the agent profile model", async () => {
    const root = await createRoot(roots, "ateva-runtime-explicit-model-");
    const baseProfile = new AgentRegistry().require("scout");
    const session = await createRuntime(root).createSession({
      cwd: root,
      profile: { ...baseProfile, model: "anthropic/claude-haiku-4-5" },
      model: "anthropic/claude-sonnet-4-5",
      apiKey: "test-key",
      persistSession: false,
    });

    expect(session.modelReference).toBe("anthropic/claude-sonnet-4-5");
    session.dispose();
  });

  it("rejects conflicting explicit provider and model values", async () => {
    const root = await createRoot(roots, "ateva-runtime-explicit-conflict-");
    const baseProfile = new AgentRegistry().require("scout");

    await expect(
      createRuntime(root).createSession({
        cwd: root,
        profile: { ...baseProfile, model: "anthropic/claude-haiku-4-5" },
        provider: "openai",
        model: "anthropic/claude-sonnet-4-5",
        apiKey: "test-key",
        persistSession: false,
      }),
    ).rejects.toThrow(
      "Provider 'openai' conflicts with model reference 'anthropic/claude-sonnet-4-5'",
    );
  });
});

const explicitTestModels = {
  providers: {
    anthropic: {
      baseUrl: "https://api.anthropic.com/v1",
      api: "openai-completions",
      apiKey: "test-anthropic-key",
      models: [
        {
          id: "claude-haiku-4-5",
          name: "Claude Haiku 4.5",
          reasoning: true,
          contextWindow: 200000,
          maxTokens: 8192,
        },
        {
          id: "claude-sonnet-4-5",
          name: "Claude Sonnet 4.5",
          reasoning: true,
          contextWindow: 200000,
          maxTokens: 16384,
        },
      ],
    },
    openai: {
      baseUrl: "https://api.openai.com/v1",
      api: "openai-completions",
      apiKey: "test-openai-key",
      models: [
        {
          id: "gpt-5.4-mini",
          name: "GPT 5.4 Mini",
          reasoning: true,
          contextWindow: 128000,
          maxTokens: 16384,
        },
      ],
    },
  },
};

async function createRoot(roots: string[], prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
  await store.ensureDirectories();
  await writeFile(
    store.paths.modelsFile,
    `${JSON.stringify(explicitTestModels, null, 2)}\n`,
    "utf8",
  );
  return root;
}

function createRuntime(root: string): AtevaRuntimeFactory {
  return new AtevaRuntimeFactory(
    new ConfigStore(resolveAtevaPaths(join(root, "home"))),
  );
}
