import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { validateReviewCandidate } from "../../src/review/report.js";
import { collectGitReviewSource } from "../../src/review/source.js";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Git review source", () => {
  it("rejects a head revision that is not checked out for Agent tool inspection", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-review-source-"));
    temporaryDirectories.push(root);
    await git(root, ["init", "--initial-branch=main"]);
    await git(root, ["config", "user.email", "review-test@example.invalid"]);
    await git(root, ["config", "user.name", "Review Test"]);
    await writeFile(join(root, "app.ts"), "export const value = 1;\n", "utf8");
    await git(root, ["add", "app.ts"]);
    await git(root, ["commit", "-m", "base"]);
    const base = (await git(root, ["rev-parse", "HEAD"])).trim();
    await writeFile(join(root, "app.ts"), "export const value = 2;\n", "utf8");
    await git(root, ["add", "app.ts"]);
    await git(root, ["commit", "-m", "head"]);
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    await git(root, ["checkout", "--detach", base]);

    await expect(collectGitReviewSource({
      cwd: root,
      base,
      head,
      maxChangedFiles: 10,
      maxDiffBytes: 100_000,
    })).rejects.toThrow("is not checked out at HEAD");
  });
  it("tracks deleted files and validates findings against the base revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-review-deleted-"));
    temporaryDirectories.push(root);
    await git(root, ["init", "--initial-branch=main"]);
    await git(root, ["config", "user.email", "review-test@example.invalid"]);
    await git(root, ["config", "user.name", "Review Test"]);
    await writeFile(join(root, "removed.ts"), "export const removed = true;\n", "utf8");
    await git(root, ["add", "removed.ts"]);
    await git(root, ["commit", "-m", "base"]);
    const base = (await git(root, ["rev-parse", "HEAD"])).trim();
    await rm(join(root, "removed.ts"));
    await git(root, ["add", "removed.ts"]);
    await git(root, ["commit", "-m", "remove file"]);
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    const source = await collectGitReviewSource({
      cwd: root,
      base,
      head,
      maxChangedFiles: 10,
      maxDiffBytes: 100_000,
    });

    expect(source.changedFiles).toEqual(["removed.ts"]);
    expect(source.deletedFiles).toEqual(["removed.ts"]);
    const validated = await validateReviewCandidate({
      summary: "The deletion removes required behavior.",
      findings: [{
        id: "DELETE-1",
        severity: "high",
        title: "Required module was deleted",
        category: "correctness",
        path: "removed.ts",
        side: "base",
        line: 1,
        evidence: "The base revision exported the required value.",
        impact: "Imports of the module fail.",
        recommendation: "Restore the module or migrate all consumers.",
        confidence: 0.95,
      }],
      checkedAreas: ["deleted source"],
      limitations: [],
    }, source, root);
    expect(validated.findings[0]?.side).toBe("base");

    await expect(validateReviewCandidate({
      ...validated,
      findings: validated.findings.map((finding) => ({ ...finding, side: "head" as const })),
    }, source, root)).rejects.toThrow("must use side 'base'");
  });
});

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.stdout;
}
