import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";


import {
  collectProjectSkillPaths,
  createAtevaResourcePolicy,
  type AtevaContextFile,
} from "../../src/runtime/resource-policy.js";

describe("ATEVA resource policy", () => {
  it("enables AGENTS.md and ignores missing Skill directories", () => {
    const workspace = resolve("D:/workspace/project");
    const nested = join(workspace, "packages", "ecu");
    const runtimeDir = resolve("D:/ateva-home/runtime");
    const policy = createAtevaResourcePolicy({
      cwd: nested,
      contextRoot: workspace,
      runtimeDir,
    });

    expect(policy).toMatchObject({
      noExtensions: true,
      noSkills: false,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: false,
    });
    expect(policy.additionalSkillPaths).toEqual([]);
  });

  it("keeps only AGENTS.md files from the workspace or ATEVA runtime directory", () => {
    const workspace = resolve("D:/workspace/project");
    const runtimeDir = resolve("D:/ateva-home/runtime");
    const policy = createAtevaResourcePolicy({
      cwd: workspace,
      contextRoot: workspace,
      runtimeDir,
    });
    const files: AtevaContextFile[] = [
      { path: join(workspace, "AGENTS.md"), content: "workspace" },
      { path: join(workspace, "src", "AGENTS.MD"), content: "nested" },
      { path: join(runtimeDir, "AGENTS.md"), content: "user" },
      { path: join(workspace, "CLAUDE.md"), content: "not requested" },
      { path: resolve("D:/outside/AGENTS.md"), content: "outside" },
    ];

    expect(policy.agentsFilesOverride({ agentsFiles: files }).agentsFiles).toEqual(files.slice(0, 3));
  });

  it("does not report missing Skill directories at the context root", () => {
    const workspace = resolve("D:/workspace/project");

    expect(collectProjectSkillPaths(resolve("D:/outside"), workspace)).toEqual([]);
  });
  it("loads workspace AGENTS.md and SKILL.md through the Pi resource loader", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-resource-policy-"));
    try {
      const workspace = join(root, "workspace");
      const runtimeDir = join(root, "runtime");
      const skillDir = join(workspace, ".ateva-agent", "skills", "diagnostics");
      await Promise.all([
        mkdir(workspace, { recursive: true }),
        mkdir(runtimeDir, { recursive: true }),
        mkdir(skillDir, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(join(workspace, "AGENTS.md"), "WORKSPACE_AGENTS_RULE", "utf8"),
        writeFile(join(workspace, "CLAUDE.md"), "CLAUDE_MUST_NOT_LOAD", "utf8"),
        writeFile(
          join(skillDir, "SKILL.md"),
          "---\nname: diagnostics\ndescription: Diagnose ECU software failures.\n---\n\n# Diagnostics\n",
          "utf8",
        ),
      ]);

      const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
      const loader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir: runtimeDir,
        settingsManager,
        ...createAtevaResourcePolicy({
          cwd: workspace,
          contextRoot: workspace,
          runtimeDir,
        }),
        systemPrompt: "TEST_PROFILE_PROMPT",
      });
      await loader.reload();

      expect(loader.getAgentsFiles().agentsFiles).toEqual([
        { path: join(workspace, "AGENTS.md"), content: "WORKSPACE_AGENTS_RULE" },
      ]);
      expect(loader.getSkills().skills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "diagnostics",
            filePath: join(skillDir, "SKILL.md"),
          }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
