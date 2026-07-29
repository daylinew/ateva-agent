import { describe, expect, it } from "vitest";

import { planReviewUnits } from "../../src/review/planner.js";
import type { GitReviewSource } from "../../src/review/types.js";

describe("review unit planner", () => {
  it("creates module components and only the relationship requested by ReviewSpec", () => {
    const source: GitReviewSource = {
      repository: "/repo",
      base: "a".repeat(40),
      head: "b".repeat(40),
      changedFiles: ["server/user.controller.ts", "web/api/user-client.ts"],
      deletedFiles: [],
      diff: [
        "diff --git a/server/user.controller.ts b/server/user.controller.ts",
        "index 1111111..2222222 100644",
        "--- a/server/user.controller.ts",
        "+++ b/server/user.controller.ts",
        "@@ -1 +1 @@",
        "-return { answerTimeMinutes: value };",
        "+return { answerTimeSeconds: value };",
        "diff --git a/web/api/user-client.ts b/web/api/user-client.ts",
        "index 3333333..4444444 100644",
        "--- a/web/api/user-client.ts",
        "+++ b/web/api/user-client.ts",
        "@@ -1 +1 @@",
        "-type Result = { answerTimeMinutes: number };",
        "+type Result = { answerTimeMinutes: string };",
        "",
      ].join("\n"),
    };

    const units = planReviewUnits(source, {
      maxFilesPerUnit: 8,
      maxUnitDiffBytes: 120_000,
      moduleDepth: 1,
      checks: [
        {
          id: "server-correctness",
          focus: "Review server behavior.",
          include: ["server/**"],
          exclude: [],
        },
        {
          id: "web-correctness",
          focus: "Review web behavior.",
          include: ["web/**"],
          exclude: [],
        },
      ],
      relationships: [{
        id: "api-contract",
        focus: "Review the changed provider and consumer contract.",
        include: ["server/**", "web/**"],
        exclude: [],
        minFiles: 2,
        groupByModule: false,
      }],
    });

    expect(units.map((unit) => unit.kind)).toEqual([
      "component",
      "component",
      "relationship",
    ]);
    expect(units.slice(0, 2).map((unit) => unit.scope)).toEqual(["server", "web"]);
    expect(units[0]?.checkIds).toEqual(["server-correctness"]);
    expect(units[1]?.checkIds).toEqual(["web-correctness"]);
    expect(units[2]).toMatchObject({
      scope: "api-contract",
      checkIds: ["api-contract"],
      supplemental: true,
      files: ["server/user.controller.ts", "web/api/user-client.ts"],
    });
    expect(units.flatMap((unit) => unit.coverageIds)).toContain(
      "server/user.controller.ts:1:1:hunk-1",
    );
  });

  it("applies only user-defined embedded checks to matching paths", () => {
    const source: GitReviewSource = {
      repository: "/repo",
      base: "a".repeat(40),
      head: "b".repeat(40),
      changedFiles: ["src/ecu/main.c", "generated/ecu_cfg.c"],
      deletedFiles: [],
      diff: [
        "diff --git a/src/ecu/main.c b/src/ecu/main.c",
        "--- a/src/ecu/main.c",
        "+++ b/src/ecu/main.c",
        "@@ -1 +1 @@",
        "-uint8_t value = 1U;",
        "+uint8_t value = input;",
        "diff --git a/generated/ecu_cfg.c b/generated/ecu_cfg.c",
        "--- a/generated/ecu_cfg.c",
        "+++ b/generated/ecu_cfg.c",
        "@@ -1 +1 @@",
        "-const int cfg = 1;",
        "+const int cfg = 2;",
        "",
      ].join("\n"),
    };

    const units = planReviewUnits(source, {
      maxFilesPerUnit: 8,
      maxUnitDiffBytes: 120_000,
      moduleDepth: 2,
      checks: [{
        id: "c-safety",
        focus: "Check C undefined behavior and integer conversion.",
        include: ["**/*.c"],
        exclude: ["generated/**"],
      }],
      relationships: [],
    });

    expect(units.map((unit) => ({ scope: unit.scope, checks: unit.checkIds }))).toEqual([
      { scope: "src/ecu", checks: ["c-safety"] },
      { scope: "generated", checks: ["general-correctness"] },
    ]);
    expect(units.every((unit) => unit.kind === "component")).toBe(true);
  });

  it("keeps excluded files separate when they share a module with matched files", () => {
    const source: GitReviewSource = {
      repository: "/repo",
      base: "a".repeat(40),
      head: "b".repeat(40),
      changedFiles: ["src/main.c", "src/generated/cfg.c"],
      deletedFiles: [],
      diff: [
        "diff --git a/src/main.c b/src/main.c",
        "--- a/src/main.c",
        "+++ b/src/main.c",
        "@@ -1 +1 @@",
        "-int main(void) { return 0; }",
        "+int main(void) { return run(); }",
        "diff --git a/src/generated/cfg.c b/src/generated/cfg.c",
        "--- a/src/generated/cfg.c",
        "+++ b/src/generated/cfg.c",
        "@@ -1 +1 @@",
        "-const int cfg = 1;",
        "+const int cfg = 2;",
        "",
      ].join("\n"),
    };

    const units = planReviewUnits(source, {
      maxFilesPerUnit: 8,
      maxUnitDiffBytes: 120_000,
      moduleDepth: 1,
      checks: [{
        id: "handwritten-c",
        focus: "Review handwritten C only.",
        include: ["src/**/*.c"],
        exclude: ["src/generated/**"],
      }],
      relationships: [],
    });

    expect(units).toHaveLength(2);
    expect(units.map((unit) => ({ files: unit.files, checks: unit.checkIds }))).toEqual([
      { files: ["src/main.c"], checks: ["handwritten-c"] },
      { files: ["src/generated/cfg.c"], checks: ["general-correctness"] },
    ]);
  });

  it("marks binary patches as deferred instead of claiming source coverage", () => {
    const source: GitReviewSource = {
      repository: "/repo",
      base: "a".repeat(40),
      head: "b".repeat(40),
      changedFiles: ["docs/archive.zip"],
      deletedFiles: [],
      diff: [
        "diff --git a/docs/archive.zip b/docs/archive.zip",
        "index 1111111..2222222 100644",
        "Binary files a/docs/archive.zip and b/docs/archive.zip differ",
        "",
      ].join("\n"),
    };

    const units = planReviewUnits(source, {
      maxFilesPerUnit: 8,
      maxUnitDiffBytes: 120_000,
      moduleDepth: 1,
      checks: [],
      relationships: [],
    });

    expect(units).toHaveLength(1);
    expect(units[0]).toMatchObject({
      kind: "component",
      scope: "docs",
      files: ["docs/archive.zip"],
      deferredReason: expect.stringContaining("binary patch"),
    });
  });
});
