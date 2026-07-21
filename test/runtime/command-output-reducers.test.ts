import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  COMMAND_OUTPUT_REDUCERS,
  parseShellCommandInvocation,
  runCommandReducer,
} from "../../src/runtime/reducers/index.js";

interface GoldenMeta {
  reducer: string;
  executable: string;
  args: string[];
  exit_code: number;
}

const GOLDEN_FIXTURES = [
  "git_status_clean",
  "git_status_dirty",
  "git_status_conflicts",
  "git_log_simple",
  "git_diff_stat",
  "dotnet_build_errors",
  "dotnet_build_success",
  "dotnet_test_failures",
  "tsc_errors",
  "kubectl_get_pods",
  "kubectl_describe_crash",
  "pnpm_install_conflict",
] as const;

describe("Hypa-compatible command-output reducers", () => {
  it("registers every upstream reducer in priority order", () => {
    expect(COMMAND_OUTPUT_REDUCERS.map((reducer) => reducer.id)).toEqual([
      "git",
      "dotnet-build",
      "dotnet-test",
      "tsc",
      "kubectl",
      "pkg-manager",
      "generic",
    ]);
  });

  it.each(GOLDEN_FIXTURES)("matches the %s golden fixture", async (fixture) => {
    const root = new URL(`../fixtures/hypa-reducers/${fixture}/`, import.meta.url);
    const meta = JSON.parse(
      await readFile(new URL("meta.json", root), "utf8"),
    ) as GoldenMeta;
    const input = normalize(await readFile(new URL("input.txt", root), "utf8"));
    const expected = normalize(
      await readFile(new URL(`${fixture}.verified.txt`, root), "utf8"),
    );

    const result = runCommandReducer({
      invocation: {
        executable: meta.executable,
        arguments: meta.args,
        originalCommand: `${meta.executable} ${meta.args.join(" ")}`,
      },
      output: { stdout: input, stderr: "", exitCode: meta.exit_code },
    });

    expect(result.reducerId).toBe(meta.reducer);
    expect(normalize(result.text)).toBe(expected);
  });

  it("runs all generic stages and preserves important middle lines", () => {
    const lines = Array.from({ length: 600 }, (_, index) =>
      index === 300 ? "\u001B[31merror: motor controller failed\u001B[0m" : `line ${index}`
    );
    const result = runCommandReducer({
      invocation: { executable: "custom-tool", arguments: [] },
      output: { stdout: lines.join("\n"), stderr: "", exitCode: 1 },
    });

    expect(result.reducerId).toBe("generic");
    expect(result.stagesApplied).toEqual([
      "strip-ansi",
      "collapse-blank-lines",
      "filter-progress",
      "deduplicate",
      "truncate",
    ]);
    expect(result.wasTruncated).toBe(true);
    expect(result.text).toContain("error: motor controller failed");
    expect(result.text).toContain("safety-relevant lines preserved");
    expect(result.text).not.toContain("\u001B");
  });

  it("collapses only consecutive runs of at least three generic lines", () => {
    const repeated = "a sufficiently long repeated output line";
    const result = runCommandReducer({
      invocation: { executable: "custom-tool", arguments: [] },
      output: { stdout: [repeated, repeated, repeated, "b", "b"].join("\n"), stderr: "", exitCode: 0 },
    });

    expect(result.text).toBe([repeated, "[... repeated 2 times]", "b", "b"].join("\n"));
  });

  it("uses package-manager path and Windows shim matching exactly", () => {
    const accepted = [
      "/usr/local/bin/npm",
      "C:\\tools\\PNPM.CMD",
      "C:\\tools\\yarn.exe",
      "npm.bat",
    ];
    for (const executable of accepted) {
      const result = runCommandReducer({
        invocation: { executable, arguments: ["install"] },
        output: { stdout: "ok", stderr: "", exitCode: 0 },
      });
      expect(result.reducerId).toBe("passthrough");
    }

    const rejected = runCommandReducer({
      invocation: { executable: "npm.sh", arguments: ["install"] },
      output: { stdout: "ok", stderr: "", exitCode: 0 },
    });
    expect(rejected.reducerId).toBe("generic");
  });

  it("keeps upstream passthrough token accounting before trailing trim", () => {
    const result = runCommandReducer({
      invocation: { executable: "npm", arguments: ["install"] },
      output: { stdout: "ok          ", stderr: "", exitCode: 0 },
    });

    expect(result.text).toBe("ok");
    expect(result.originalTokens).toBe(3);
    expect(result.compressedTokens).toBe(result.originalTokens);
  });
  it("parses environment prefixes, quoted executables, and command boundaries", () => {
    expect(parseShellCommandInvocation('MODE=test "C:\\tools\\pnpm.cmd" install | tee log')).toEqual({
      executable: "C:\\tools\\pnpm.cmd",
      arguments: ["install"],
      originalCommand: 'MODE=test "C:\\tools\\pnpm.cmd" install | tee log',
    });
    expect(parseShellCommandInvocation("env -i MODE=test npx tsc --noEmit")).toMatchObject({
      executable: "npx",
      arguments: ["tsc", "--noEmit"],
    });
  });

  it("applies the kubectl get 300-line head/tail policy", () => {
    const stdout = [
      "NAME STATUS",
      ...Array.from({ length: 350 }, (_, index) => `pod-${index} Running`),
    ].join("\n");
    const result = runCommandReducer({
      invocation: { executable: "kubectl", arguments: ["get", "pods"] },
      output: { stdout, stderr: "", exitCode: 0 },
    });

    expect(result.reducerId).toBe("kubectl-get");
    expect(result.wasTruncated).toBe(true);
    expect(result.text).toContain("[... 51 lines omitted ...]");
    expect(result.text).toContain("pod-0 Running");
    expect(result.text).toContain("pod-349 Running");
  });
});

function normalize(text: string): string {
  return text
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .trimEnd();
}
