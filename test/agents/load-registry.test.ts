import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadAgentRegistry } from "../../src/agents/load-registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { DEFAULT_CONFIG } from "../../src/config/types.js";

describe("loadAgentRegistry", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("loads branded user profiles and gates repository-controlled profiles", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-agents-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await store.ensureDirectories();
    await mkdir(join(workspace, ".ateva-agent", "agents"), { recursive: true });
    await writeFile(join(store.paths.agentsDir, "user-reviewer.yaml"), profileYaml("user-reviewer"), "utf8");
    await writeFile(
      join(workspace, ".ateva-agent", "agents", "project-reviewer.yaml"),
      profileYaml("project-reviewer"),
      "utf8",
    );
    await store.save({ ...DEFAULT_CONFIG, allowProjectAgents: false });

    const safeRegistry = await loadAgentRegistry({ cwd: workspace, configStore: store });
    expect(safeRegistry.get("user-reviewer")).toBeDefined();
    expect(safeRegistry.get("project-reviewer")).toBeUndefined();

    await store.save({ ...DEFAULT_CONFIG, allowProjectAgents: true });
    const trustedRegistry = await loadAgentRegistry({ cwd: workspace, configStore: store });
    expect(trustedRegistry.get("project-reviewer")).toBeDefined();
  });

  it("loads an independent model and system prompt for every user agent profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-agent-models-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await Promise.all([store.ensureDirectories(), mkdir(workspace, { recursive: true })]);
    await Promise.all([
      writeFile(
        join(store.paths.agentsDir, "can-reviewer.yaml"),
        profileYaml("can-reviewer", {
          model: "anthropic/claude-sonnet-4-5",
          systemPrompt: "Review CAN and UDS code against the automotive safety rules.\nRequire file and line evidence for every finding.",
        }),
        "utf8",
      ),
      writeFile(
        join(store.paths.agentsDir, "fast-scout.yaml"),
        profileYaml("fast-scout", {
          model: "openai/gpt-5.4-mini",
          systemPrompt: "Locate the smallest relevant source surface and report evidence only.",
        }),
        "utf8",
      ),
    ]);

    const registry = await loadAgentRegistry({ cwd: workspace, configStore: store });

    expect(registry.require("can-reviewer")).toMatchObject({
      model: "anthropic/claude-sonnet-4-5",
      systemPrompt: "Review CAN and UDS code against the automotive safety rules.\nRequire file and line evidence for every finding.",
    });
    expect(registry.require("fast-scout")).toMatchObject({
      model: "openai/gpt-5.4-mini",
      systemPrompt: "Locate the smallest relevant source surface and report evidence only.",
    });
  });

  it.each([
    ["an empty model", ""],
    ["a model without a provider", "/claude-sonnet-4-5"],
    ["a model without an id", "anthropic/"],
  ])("rejects %s", async (_case, model) => {
    const root = await mkdtemp(join(tmpdir(), "ateva-agent-invalid-model-"));
    roots.push(root);
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await store.ensureDirectories();
    await writeFile(
      join(store.paths.agentsDir, "invalid-model.yaml"),
      profileYaml("invalid-model", { model }),
      "utf8",
    );

    await expect(loadAgentRegistry({ cwd: root, configStore: store })).rejects.toThrow(
      "Agent invalid-model model must use the form provider/model.",
    );
  });
});

function profileYaml(
  name: string,
  options: { model?: string; systemPrompt?: string } = {},
): string {
  const prompt = (options.systemPrompt ?? "Work read-only.")
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: ${name}
  displayName: ${name}
spec:
  description: Test profile
  systemPrompt: |-
${prompt}
  tools: [read, grep, find, ls]
${options.model !== undefined ? `  model: ${options.model}\n` : ""}
`;
}

