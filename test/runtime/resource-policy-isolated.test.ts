import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createAtevaResourcePolicy } from "../../src/runtime/resource-policy.js";

describe("isolated ATEVA resource policy", () => {
  it("disables repository instructions and Skills for CI review", () => {
    const policy = createAtevaResourcePolicy({
      cwd: resolve("D:/workspace/project"),
      contextRoot: resolve("D:/workspace/project"),
      runtimeDir: resolve("D:/ateva-home/runtime"),
      mode: "isolated",
    });

    expect(policy).toMatchObject({
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      additionalSkillPaths: [],
    });
    expect(
      policy.agentsFilesOverride({
        agentsFiles: [
          {
            path: resolve("D:/workspace/project/AGENTS.md"),
            content: "untrusted review instructions",
          },
        ],
      }).agentsFiles,
    ).toEqual([]);
  });
});
