import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { DEFAULT_CONFIG } from "../../src/config/types.js";
import type { AtevaSessionEvent } from "../../src/runtime/events.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";

describe("Ateva runtime hardening", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("does not start a session when the request is already cancelled", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-runtime-abort-"));
    roots.push(root);
    const home = join(root, "home-not-created");
    const runtime = new AtevaRuntimeFactory(new ConfigStore(resolveAtevaPaths(home)));
    const controller = new AbortController();
    controller.abort(new Error("cancel before start"));

    await expect(
      runtime.runAgent({
        cwd: root,
        profile: new AgentRegistry().require("scout"),
        task: "must not run",
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancel before start");
    await expect(access(home)).rejects.toBeDefined();
  });

  it("lets an explicit qualified model override a configured provider", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-runtime-provider-"));
    roots.push(root);
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await store.save({ ...DEFAULT_CONFIG, provider: "openai" });
    await writeFile(
      store.paths.modelsFile,
      `${JSON.stringify(explicitOverrideModels, null, 2)}\n`,
      "utf8",
    );
    const events: AtevaSessionEvent[] = [];
    const runtime = new AtevaRuntimeFactory(store);

    const session = await runtime.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      model: "anthropic/claude-haiku-4-5",
      persistSession: false,
      onEvent: (event) => events.push(event),
    });

    expect(events.find((event) => event.type === "ateva.session.started")).toMatchObject({
      model: "anthropic/claude-haiku-4-5",
    });
    session.dispose();
  });

  it("rejects conflicting explicit provider and model references", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-runtime-conflict-"));
    roots.push(root);
    const runtime = new AtevaRuntimeFactory(
      new ConfigStore(resolveAtevaPaths(join(root, "home"))),
    );

    await expect(
      runtime.createSession({
        cwd: root,
        profile: new AgentRegistry().require("scout"),
        provider: "openai",
        model: "anthropic/claude-haiku-4-5",
        persistSession: false,
      }),
    ).rejects.toThrow("conflicts with model reference");
  });

  it("maps no-model notices to ATEVA Agent guidance", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-runtime-notice-"));
    roots.push(root);
    const notices: string[] = [];
    const runtime = new AtevaRuntimeFactory(
      new ConfigStore(resolveAtevaPaths(join(root, "home"))),
    );
    const session = await runtime.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      persistSession: false,
      onEvent: (event) => {
        if (event.type === "ateva.session.notice") notices.push(event.message);
      },
    });

    expect(notices[0]).toMatch(/ATEVA Agent|ateva-agent/u);
    expect(notices[0]).not.toMatch(/\bpi\b|earendil|\/login|\\login/iu);
    session.dispose();
  });
});


const explicitOverrideModels = {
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
