import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { ReviewCliUsageError, runReviewGroup } from "../../src/cli/review.js";
import {
  isSvnRepositoryUrl,
  parseSvnLogRevisions,
  parseSvnRevision,
  prepareSvnReviewRepository,
  type ReviewCommandRunner,
} from "../../src/cli/svn-review.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("SVN remote review", () => {
  it("detects standard SVN URLs and parses revision history", () => {
    expect(isSvnRepositoryUrl("svn://svn.example.com/project/trunk")).toBe(true);
    expect(isSvnRepositoryUrl("svn+ssh://svn.example.com/project/trunk")).toBe(true);
    expect(isSvnRepositoryUrl("https://svn.example.com/svn/project/trunk")).toBe(true);
    expect(isSvnRepositoryUrl("https://git.example.com/team/project.git")).toBe(false);
    expect(parseSvnLogRevisions(
      '<?xml version="1.0"?><log><logentry revision="901"/><logentry revision="870"/></log>',
    )).toEqual([901, 870]);
    expect(parseSvnRevision("r870")).toBe(870);
    expect(() => parseSvnRevision("HEAD~1")).toThrow("Invalid SVN base revision");
  });

  it("converts two SVN revisions into a bounded local Git diff", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-svn-review-"));
    temporaryDirectories.push(root);
    const checkoutDirectory = join(root, "checkout");
    const svnCalls: readonly string[][] = [];
    const calls = svnCalls as string[][];

    const runner: ReviewCommandRunner = async (executable, args, options = {}) => {
      if (executable === "fake-svn") {
        calls.push([...args]);
        if (args[0] === "log") {
          return {
            stdout: '<?xml version="1.0"?><log><logentry revision="901"/><logentry revision="870"/></log>',
            stderr: "",
          };
        }
        const target = args.at(-1);
        if (!target) throw new Error("Missing fake SVN target.");
        if (args[0] === "checkout") {
          await mkdir(join(target, ".svn"), { recursive: true });
          await mkdir(join(target, "src"), { recursive: true });
          await writeFile(join(target, "src", "app.c"), "int value(void) { return 1; }\n", "utf8");
          await writeFile(join(target, "src", "removed.c"), "int removed;\n", "utf8");
          return { stdout: "", stderr: "" };
        }
        if (args[0] === "update") {
          await writeFile(join(target, "src", "app.c"), "int value(void) { return 2; }\n", "utf8");
          await rm(join(target, "src", "removed.c"));
          await writeFile(join(target, "src", "added.c"), "int added;\n", "utf8");
          return { stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected fake SVN command: ${args.join(" ")}`);
      }

      const result = await execFileAsync(executable, args, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        encoding: "utf8",
        windowsHide: true,
      });
      return { stdout: result.stdout, stderr: result.stderr };
    };

    const prepared = await prepareSvnReviewRepository({
      repository: "https://svn.example.com/svn/project/trunk",
      checkoutDirectory,
      env: { ATEVA_SVN_COMMAND: "fake-svn" },
      commandRunner: runner,
    });

    expect(prepared).toEqual({
      baseRef: "HEAD~1",
      headRef: "HEAD",
      baseRevision: 870,
      headRevision: 901,
    });
    const diff = await execFileAsync("git", ["diff", "--name-status", "HEAD~1", "HEAD", "--"], {
      cwd: checkoutDirectory,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(diff.stdout).toContain("M\tsrc/app.c");
    expect(diff.stdout).toContain("A\tsrc/added.c");
    expect(diff.stdout).toContain("D\tsrc/removed.c");
    expect(diff.stdout).not.toContain(".svn");
    expect(calls).toEqual([
      expect.arrayContaining(["log", "--limit", "2", "--non-interactive"]),
      expect.arrayContaining(["checkout", "--ignore-externals", "--revision", "870"]),
      expect.arrayContaining(["update", "--ignore-externals", "--revision", "901"]),
    ]);
  });

  it("accepts --peps-svn as a named rule and rejects Git-only branch syntax", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-svn-cli-"));
    temporaryDirectories.push(root);
    const rules = join(root, "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "peps-svn.md"), "# SVN review\n\nReview the changed code.\n", "utf8");

    await expect(runReviewGroup(
      [
        "--repo",
        "https://svn.example.com/svn/project/trunk",
        "--peps-svn",
        "--branch",
        "main",
      ],
      {
        cwd: root,
        env: {},
        stdout: { write() {} },
        runtime: { async runAgent() { throw new Error("not reached"); } },
        registry: new AgentRegistry(),
        reviewRulesDir: rules,
      },
    )).rejects.toThrow(new ReviewCliUsageError(
      "SVN review does not accept --branch; include trunk, branch, or tag in the SVN URL.",
    ));
  });
});
