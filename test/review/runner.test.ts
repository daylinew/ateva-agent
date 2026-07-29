import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { runCodeReview, type ReviewRuntime } from "../../src/review/runner.js";
import { parseReviewSpec } from "../../src/review/spec.js";
import type { RunAgentOptions } from "../../src/runtime/types.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("code review runner", () => {
  it("runs an isolated review over a real Git diff and writes blocking artifacts", async () => {
    const repository = await createGitFixture();
    const calls: RunAgentOptions[] = [];
    const runtime: ReviewRuntime = {
      async runAgent(options) {
        calls.push(options);
        if (options.profile.id.endsWith("-verifier")) {
          return {
            sessionId: "verify-session",
            agentId: options.profile.id,
            provider: "test",
            model: "review-model",
            output: JSON.stringify({
              decisions: [{
                id: "NULL-1",
                status: "confirmed",
                reason: "The head implementation calls trim when value is undefined.",
              }],
            }),
          };
        }
        return {
          sessionId: "review-session",
          agentId: options.profile.id,
          provider: "test",
          model: "review-model",
          output: JSON.stringify({
            summary: "The changed null handling introduces a runtime failure.",
            findings: [
              {
                id: "NULL-1",
                severity: "high",
                title: "Optional value is dereferenced",
                category: "correctness",
                path: "src/app.ts",
                line: 2,
                evidence: "The changed line uses a non-null assertion before trim().",
                impact: "Undefined input throws instead of returning an empty string.",
                recommendation: "Restore optional chaining and the empty-string fallback.",
                confidence: 0.99,
              },
            ],
            checkedAreas: ["null handling", "runtime behavior"],
            limitations: [],
          }),
        };
      },
    };
    const spec = parseReviewSpec(validSpec, join(repository.root, "review.md"));
    const result = await runCodeReview({
      spec,
      cwd: repository.root,
      runtime,
      reviewerProfile: new AgentRegistry().require("reviewer"),
      base: repository.base,
      head: repository.head,
      ci: true,
      outputDir: join(repository.root, ".ateva-review"),
    });

    expect(result.report.gate.verdict).toBe("block");
    expect(result.report.source.changedFiles).toEqual(["src/app.ts"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.resourcePolicyMode).toBe("isolated");
    expect(calls[0]?.profile.tools).toEqual(["read", "grep", "find", "ls"]);
    expect(calls[0]?.task).toContain("<git_diff>");
    expect(calls[0]?.task).toContain("return value!.trim()");
    expect(calls[1]?.profile.id).toBe("reviewer-verifier");
    expect(result.report.schemaVersion).toBe(2);
    expect(result.report.coverage.status).toBe("complete");
    expect(result.report.verification).toEqual({
      enabled: true,
      candidates: 1,
      confirmed: 1,
      rejected: 0,
      failed: 0,
    });

    const json = JSON.parse(await readFile(result.artifacts.json!, "utf8")) as {
      gate: { verdict: string };
    };
    const codeQuality = JSON.parse(
      await readFile(result.artifacts.gitlabCodeQuality!, "utf8"),
    ) as Array<{ severity: string; location: { path: string } }>;
    expect(json.gate.verdict).toBe("block");
    expect(codeQuality).toEqual([
      expect.objectContaining({
        severity: "critical",
        location: expect.objectContaining({ path: "src/app.ts" }),
      }),
    ]);
    expect(await readFile(result.artifacts.markdown!, "utf8")).toContain(
      "**Gate:** BLOCK",
    );
    const coverage = JSON.parse(await readFile(result.artifacts.coverage!, "utf8")) as {
      status: string;
      reviewedFiles: number;
    };
    expect(coverage).toMatchObject({ status: "complete", reviewedFiles: 1 });
  });
  it("runs independent component and cross-layer review sessions instead of one whole-diff call", async () => {
    const repository = await createCrossLayerGitFixture();
    const calls: RunAgentOptions[] = [];
    const runtime: ReviewRuntime = {
      async runAgent(options) {
        calls.push(options);
        return {
          sessionId: `review-${calls.length}`,
          agentId: options.profile.id,
          output: JSON.stringify({
            summary: "No concrete defect was found in this bounded unit.",
            findings: [],
            checkedAreas: ["bounded change unit"],
            limitations: [],
          }),
        };
      },
    };

    const result = await runCodeReview({
      spec: parseReviewSpec(validSpec, join(repository.root, "review.md")),
      cwd: repository.root,
      runtime,
      reviewerProfile: new AgentRegistry().require("reviewer"),
      base: repository.base,
      head: repository.head,
      ci: true,
      outputDir: join(repository.root, ".ateva-review"),
    });

    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.profile.id === "reviewer-reviewer")).toBe(true);
    expect(result.report.coverage.units.map((unit) => unit.kind)).toEqual([
      "component",
      "component",
      "relationship",
    ]);
    expect(result.report.coverage.units.map((unit) => unit.scope)).toEqual([
      "server",
      "web",
      "api-contract",
    ]);
    expect(result.report.coverage.status).toBe("complete");
    expect(result.report.gate.verdict).toBe("pass");
  });

  it("blocks when binary changes leave required coverage incomplete", async () => {
    const repository = await createBinaryGitFixture();
    let calls = 0;
    const result = await runCodeReview({
      spec: parseReviewSpec(validSpec, join(repository.root, "review.md")),
      cwd: repository.root,
      runtime: {
        async runAgent() {
          calls += 1;
          throw new Error("binary units must not invoke a reviewer");
        },
      },
      reviewerProfile: new AgentRegistry().require("reviewer"),
      base: repository.base,
      head: repository.head,
      ci: true,
      outputDir: join(repository.root, ".ateva-review"),
    });

    expect(calls).toBe(0);
    expect(result.report.coverage).toMatchObject({
      status: "incomplete",
      reviewedFiles: 0,
      deferredFiles: 1,
    });
    expect(result.report.gate.verdict).toBe("block");
    expect(result.report.gate.blockingReasons).toEqual(["incomplete-coverage"]);
  });
});

async function createGitFixture(): Promise<{ root: string; base: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "ateva-review-runner-"));
  temporaryDirectories.push(root);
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
  await git(root, ["commit", "-m", "introduce regression"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  return { root, base, head };
}

async function createCrossLayerGitFixture(): Promise<{ root: string; base: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "ateva-review-cross-layer-"));
  temporaryDirectories.push(root);
  await git(root, ["init", "--initial-branch=main"]);
  await git(root, ["config", "user.email", "review-test@example.invalid"]);
  await git(root, ["config", "user.name", "Review Test"]);
  await mkdir(join(root, "server"), { recursive: true });
  await mkdir(join(root, "web", "api"), { recursive: true });
  await writeFile(join(root, "server", "user.controller.ts"), "export const unit = 'minutes';\n", "utf8");
  await writeFile(join(root, "web", "api", "user-client.ts"), "export const unit = 'minutes';\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "initial"]);
  const base = (await git(root, ["rev-parse", "HEAD"])).trim();
  await writeFile(join(root, "server", "user.controller.ts"), "export const unit = 'seconds';\n", "utf8");
  await writeFile(join(root, "web", "api", "user-client.ts"), "export const unit = 'seconds';\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "change contract"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  return { root, base, head };
}

async function createBinaryGitFixture(): Promise<{ root: string; base: string; head: string }> {
  const root = await mkdtemp(join(tmpdir(), "ateva-review-binary-"));
  temporaryDirectories.push(root);
  await git(root, ["init", "--initial-branch=main"]);
  await git(root, ["config", "user.email", "review-test@example.invalid"]);
  await git(root, ["config", "user.name", "Review Test"]);
  await writeFile(join(root, "README.md"), "fixture\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "initial"]);
  const base = (await git(root, ["rev-parse", "HEAD"])).trim();
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "archive.zip"), Buffer.from([0, 1, 2, 3, 0, 255]));
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "add binary archive"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  return { root, base, head };
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.stdout;
}

const validSpec = `---
apiVersion: ateva-agent/v1
kind: ReviewSpec
metadata:
  name: test-review
  title: Test Review
spec:
  reviewer:
    profile: reviewer
    checks:
      - id: correctness
        focus: Find concrete runtime and contract regressions.
        include: ["**/*"]
    relationships:
      - id: api-contract
        focus: Check provider and consumer field, type, unit, and failure compatibility.
        include: ["server/**", "web/**"]
        minFiles: 2
        groupByModule: false
  gate:
    failOn: [critical, high]
  report:
    outputs: [json, markdown, gitlab-code-quality, coverage]
---
# Review requirements

Find concrete correctness regressions in the supplied diff.
`;
