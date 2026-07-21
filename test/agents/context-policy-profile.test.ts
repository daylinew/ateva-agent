import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadAgentRegistry } from "../../src/agents/load-registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";

describe("AgentProfile contextPolicy", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("loads and freezes the explicit project-rules allowlist", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-agent-context-policy-profile-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const store = new ConfigStore(resolveAtevaPaths(join(root, "home")));
    await Promise.all([store.ensureDirectories(), mkdir(workspace, { recursive: true })]);
    await writeFile(
      join(store.paths.agentsDir, "controlled-reviewer.yaml"),
      `apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: controlled-reviewer
  displayName: Controlled Reviewer
spec:
  description: Review with an explicit project-rule allowlist.
  systemPrompt: Work read-only.
  tools: [read, grep]
  contextPolicy:
    projectRules:
      - rules/shared.md
      - rules/automotive-review.md
`,
      "utf8",
    );

    const registry = await loadAgentRegistry({ cwd: workspace, configStore: store });
    const profile = registry.require("controlled-reviewer");

    expect(profile.contextPolicy).toEqual({
      projectRules: ["rules/shared.md", "rules/automotive-review.md"],
    });
    expect(Object.isFrozen(profile.contextPolicy)).toBe(true);
    expect(Object.isFrozen(profile.contextPolicy?.projectRules)).toBe(true);
  });
});
