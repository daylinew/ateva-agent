import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { runCli, type CliRuntime, type CliWriter } from "../../src/cli/app.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("review CLI", () => {
  it("validates a ReviewSpec and returns one when the deterministic gate blocks", async () => {
    const fixture = await createFixture();
    const runtime: CliRuntime = {
      async runAgent(options) {
        if (options.profile.id.endsWith("-verifier")) {
          return {
            sessionId: "cli-verify",
            agentId: options.profile.id,
            output: JSON.stringify({
              decisions: [{
                id: "CLI-1",
                status: "confirmed",
                reason: "The changed implementation dereferences undefined input.",
              }],
            }),
          };
        }
        return {
          sessionId: "cli-review",
          agentId: options.profile.id,
          output: JSON.stringify({
            summary: "A high-severity regression was found.",
            findings: [{
              id: "CLI-1",
              severity: "high",
              title: "Changed function throws for undefined",
              category: "correctness",
              path: "src/app.ts",
              line: 2,
              evidence: "The new line invokes trim through a non-null assertion.",
              impact: "Undefined input now throws.",
              recommendation: "Keep the optional fallback.",
              confidence: 0.97,
            }],
            checkedAreas: ["null handling"],
            limitations: [],
          }),
        };
      },
    };

    const validated = createExecution(fixture, runtime);
    expect(await runCli(["review", "validate", "review.md"], validated.dependencies)).toBe(0);
    expect(validated.stdout.text).toContain("Valid ReviewSpec");

    const reviewed = createExecution(fixture, runtime);
    expect(
      await runCli(
        [
          "review",
          "run",
          "review.md",
          "--ci",
          "--base",
          fixture.base,
          "--head",
          fixture.head,
          "--output-dir",
          "artifacts",
        ],
        reviewed.dependencies,
      ),
    ).toBe(1);
    expect(reviewed.stdout.text).toContain("ATEVA review plan:");
    expect(reviewed.stdout.text).toContain("Changed files:\n  - src/app.ts");
    expect(reviewed.stdout.text).toContain("Checks: general-correctness");
    expect(reviewed.stdout.text).toContain("Files:\n    - src/app.ts");
    expect(reviewed.stdout.text).toContain("Verifying 1 candidate finding for");
    expect(reviewed.stdout.text).toContain("after verification");
    expect(reviewed.stdout.text).toContain("ATEVA review BLOCK");
    expect(reviewed.stderr.text).toBe("");
  });

  it("previews semantic units without invoking a model", async () => {
    const fixture = await createFixture();
    const execution = createExecution(fixture, {
      async runAgent() {
        throw new Error("review plan must not invoke the model runtime");
      },
    });

    expect(await runCli([
      "review",
      "plan",
      "review.md",
      "--base",
      fixture.base,
      "--head",
      fixture.head,
      "--json",
    ], execution.dependencies)).toBe(0);
    const plan = JSON.parse(execution.stdout.text) as {
      changedFiles: string[];
      units: Array<{ kind: string; files: string[] }>;
    };
    expect(plan.changedFiles).toEqual(["src/app.ts"]);
    expect(plan.units).toEqual([
      expect.objectContaining({
        kind: "component",
        scope: "src",
        checkIds: ["general-correctness"],
        files: ["src/app.ts"],
      }),
    ]);
  });

  it("resolves a named Markdown rule and reviews Git with one command", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.store.paths.reviewRulesDir, "peps.md"), plainChineseRule, "utf8");
    const execution = createExecution(fixture, {
      async runAgent(options) {
        if (options.profile.id.endsWith("-verifier")) {
          return {
            sessionId: "remote-verify",
            agentId: options.profile.id,
            output: JSON.stringify({ decisions: [] }),
          };
        }
        return {
          sessionId: "remote-review",
          agentId: options.profile.id,
          output: JSON.stringify({
            summary: "No defects found.",
            findings: [],
            checkedAreas: ["changed implementation"],
            limitations: [],
          }),
        };
      },
    });

    expect(await runCli([
      "review",
      "--repo",
      fixture.root,
      "--peps",
      "--branch",
      "main",
      "--output-dir",
      "remote-artifacts",
    ], execution.dependencies)).toBe(0);
    expect(execution.stdout.text).toContain("ATEVA Agent 代码评审");
    expect(execution.stdout.text).toContain("仓库：");
    expect(execution.stdout.text).toContain("分支：main");
    expect(execution.stdout.text).toContain("正在获取仓库代码...");
    expect(execution.stdout.text).toContain("仓库代码获取完成，正在分析评审范围...");
    expect(execution.stdout.text).toContain("评审计划：1 个变更文件");
    expect(execution.stdout.text).toContain("变更文件：\n  - src/app.ts");
    expect(execution.stdout.text).toContain("检查项：general-correctness");
    expect(execution.stdout.text).toContain("ATEVA 评审 PASS");
    expect(execution.stdout.text).toContain(join(fixture.root, "remote-artifacts", "review-report.md"));
    const htmlPath = join(fixture.root, "remote-artifacts", "review-report.html");
    expect(execution.stdout.text).toContain(htmlPath);
    expect(await readFile(htmlPath, "utf8")).toContain("ATEVA Agent 代码评审报告");
    expect(await readFile(htmlPath, "utf8")).toContain("<h2>问题清单 · 0</h2>");
    expect(execution.stderr.text).toBe("");
  });

  it("prints the configured named-rule directory", async () => {
    const fixture = await createFixture();
    const execution = createExecution(fixture, {
      async runAgent() {
        throw new Error("not reached");
      },
    });

    expect(await runCli(["review", "rules"], execution.dependencies)).toBe(0);
    expect(execution.stdout.text.trim()).toBe(fixture.store.paths.reviewRulesDir);
  });

  it("returns usage status for an incomplete review command", async () => {
    const fixture = await createFixture();
    const execution = createExecution(fixture, {
      async runAgent() {
        throw new Error("not reached");
      },
    });

    expect(await runCli(["review", "run"], execution.dependencies)).toBe(2);
    expect(execution.stderr.text).toContain("requires a ReviewSpec path");
  });
});

function createExecution(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  runtime: CliRuntime,
): {
  stdout: BufferWriter;
  stderr: BufferWriter;
  dependencies: Parameters<typeof runCli>[1];
} {
  const stdout = new BufferWriter();
  const stderr = new BufferWriter();
  return {
    stdout,
    stderr,
    dependencies: {
      cwd: fixture.root,
      env: {},
      stdout,
      stderr,
      configStore: fixture.store,
      registry: new AgentRegistry(),
      runtime,
    },
  };
}

class BufferWriter implements CliWriter {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}

async function createFixture(): Promise<{
  root: string;
  store: ConfigStore;
  base: string;
  head: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "ateva-review-cli-"));
  temporaryDirectories.push(root);
  const store = new ConfigStore(resolveAtevaPaths(join(root, "ateva-home")));
  await store.initialize();
  await git(root, ["init", "--initial-branch=main"]);
  await git(root, ["config", "user.email", "review-test@example.invalid"]);
  await git(root, ["config", "user.name", "Review Test"]);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(
    join(root, "src", "app.ts"),
    'export function normalize(value?: string): string {\n  return value?.trim() ?? "";\n}\n',
    "utf8",
  );
  await git(root, ["add", "src/app.ts"]);
  await git(root, ["commit", "-m", "initial"]);
  const base = (await git(root, ["rev-parse", "HEAD"])).trim();
  await writeFile(
    join(root, "src", "app.ts"),
    "export function normalize(value?: string): string {\n  return value!.trim();\n}\n",
    "utf8",
  );
  await git(root, ["add", "src/app.ts"]);
  await git(root, ["commit", "-m", "regression"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  await writeFile(join(root, "review.md"), validSpec, "utf8");
  return { root, store, base, head };
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.stdout;
}

const plainChineseRule = `# 基础代码评审

检查正确性、安全性和兼容性，使用简体中文输出 Markdown 和美观的 HTML 报告。
`;

const validSpec = `---
apiVersion: ateva-agent/v1
kind: ReviewSpec
metadata:
  name: cli-review
spec:
  gate:
    failOn: [critical, high]
---
# Review requirements

Find concrete runtime regressions.
`;
