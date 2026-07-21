import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelRuntime, resolveCliModel } from
  "@earendil-works/pi-coding-agent";

import { AgentRegistry } from "../../src/agents/registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";

describe("Ateva runtime model catalog", () => {
  const roots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("hot-reloads authenticated models and persists a selection without replacing the session", async () => {
    const { root, store } = await createFixture(roots, "ateva-model-refresh-");
    await writeModels(store, validModelsJson("ateva-local", "coder-v0"));
    const session = await new AtevaRuntimeFactory(store).createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "ateva-local",
      model: "ateva-local/coder-v0",
      persistSession: false,
    });
    const sessionId = session.sessionId;

    await writeModels(store, validModelsJson("ateva-local", "coder-v1"));

    const catalog = await session.refreshModels();
    expect(catalog.error).toBeUndefined();
    expect(catalog.models).toContainEqual({
      reference: "ateva-local/coder-v1",
      provider: "ateva-local",
      id: "coder-v1",
      name: "Ateva Local Coder",
      reasoning: false,
      contextWindow: 32768,
      maxTokens: 8192,
    });

    await session.setModel("ateva-local/coder-v1");

    expect(session.sessionId).toBe(sessionId);
    expect(session.modelReference).toBe("ateva-local/coder-v1");
    await expect(store.load()).resolves.toMatchObject({
      provider: "ateva-local",
      model: "ateva-local/coder-v1",
    });
    session.dispose();
  });

  it("exposes only models declared in models.json when built-in provider credentials exist", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "authenticated-but-not-allowlisted");
    const { root, store } = await createFixture(roots, "ateva-model-allowlist-");
    await writeModels(store, validModelsJson("apiyi", "gpt-5.6-sol"));

    const session = await new AtevaRuntimeFactory(store).createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "apiyi",
      model: "apiyi/gpt-5.6-sol",
      persistSession: false,
    });
    try {
      const catalog = await session.refreshModels();
      expect(catalog.error).toBeUndefined();
      expect(catalog.models.map((model) => model.reference)).toEqual([
        "apiyi/gpt-5.6-sol",
      ]);
      expect(catalog.models.some((model) => model.provider === "anthropic")).toBe(false);
    } finally {
      session.dispose();
    }
  });

  it("does not auto-select an authenticated built-in provider absent from models.json", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "authenticated-but-not-allowlisted");
    const { root, store } = await createFixture(roots, "ateva-model-no-builtin-fallback-");
    await writeModels(store, validModelsJson("apiyi", "gpt-5.6-sol"));

    let outcome: Error | "resolved";
    try {
      const session = await new AtevaRuntimeFactory(store).createSession({
        cwd: root,
        profile: new AgentRegistry().require("scout"),
        provider: "anthropic",
        persistSession: false,
      });
      session.dispose();
      outcome = "resolved";
    } catch (error) {
      outcome = error instanceof Error ? error : new Error(String(error));
    }

    expect(outcome).toBeInstanceOf(Error);
    if (outcome instanceof Error) {
      expect(outcome.message).toMatch(/anthropic/iu);
      expect(outcome.message).toMatch(/models\.json|not (?:configured|available)/iu);
    }
  });

  it("rejects an undeclared model id instead of creating a provider fallback", async () => {
    const { store } = await createFixture(roots, "ateva-model-no-id-fallback-");
    await writeModels(store, validModelsJson("apiyi", "gpt-5.6-sol"));
    const modelRuntime = await ModelRuntime.create({
      authPath: store.paths.credentialsFile,
      modelsPath: store.paths.modelsFile,
      allowModelNetwork: false,
    });

    const resolved = resolveCliModel({
      cliProvider: "apiyi",
      cliModel: "apiyi/arbitrary-unlisted-id",
      modelRuntime,
    });

    expect(resolved.model).toBeUndefined();
    expect(resolved.warning).toBeUndefined();
    expect(resolved.error).toBe(
      'Model "apiyi/arbitrary-unlisted-id" not found. Use --list-models to see available models.',
    );
  });

  it("reports an invalid models.json schema at startup and succeeds after it is corrected", async () => {
    const { root, store } = await createFixture(roots, "ateva-model-schema-");
    await writeModels(store, {
      providers: {
        "ateva-local": {
          baseUrl: "http://127.0.0.1:8000/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ name: "Missing model id" }],
        },
      },
    });
    const factory = new AtevaRuntimeFactory(store);

    await expect(
      factory.createSession({
        cwd: root,
        profile: new AgentRegistry().require("scout"),
        provider: "ateva-local",
        model: "ateva-local/coder-invalid",
        persistSession: false,
      }),
    ).rejects.toThrow(/ATEVA Agent could not load models\.json[\s\S]*Invalid models\.json schema/u);

    await writeModels(store, validModelsJson("ateva-local", "coder-fixed"));
    const session = await factory.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "ateva-local",
      model: "ateva-local/coder-fixed",
      persistSession: false,
    });
    try {
      expect(session.modelsJsonError).toBeUndefined();
      expect((await session.refreshModels()).models.map((model) => model.reference)).toEqual([
        "ateva-local/coder-fixed",
      ]);
    } finally {
      session.dispose();
    }
  });

  it("includes models.json parse diagnostics when a requested model cannot be loaded", async () => {
    const { root, store } = await createFixture(roots, "ateva-model-parse-");
    await writeModels(store, validModelsJson("ateva-local", "coder-v0"));
    const session = await new AtevaRuntimeFactory(store).createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      provider: "ateva-local",
      model: "ateva-local/coder-v0",
      persistSession: false,
    });
    await writeFile(store.paths.modelsFile, "{ invalid json", "utf8");

    await expect(session.setModel("ateva-local/missing")).rejects.toThrow(
      /Failed to parse models\.json/u,
    );
    expect(session.modelsJsonError).toMatch(/ATEVA Agent could not load models\.json/u);
    session.dispose();
  });
});

async function createFixture(
  roots: string[],
  prefix: string,
): Promise<{ root: string; store: ConfigStore }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
  await store.ensureDirectories();
  return { root, store };
}

async function writeModels(store: ConfigStore, value: unknown): Promise<void> {
  await writeFile(store.paths.modelsFile, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function validModelsJson(provider: string, id: string): unknown {
  return {
    providers: {
      [provider]: {
        baseUrl: "http://127.0.0.1:8000/v1",
        api: "openai-completions",
        apiKey: "test-key",
        models: [
          {
            id,
            name: "Ateva Local Coder",
            reasoning: false,
            contextWindow: 32768,
            maxTokens: 8192,
          },
        ],
      },
    },
  };
}
