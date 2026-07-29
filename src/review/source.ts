import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

import type { GitReviewSource } from "./types.js";

const execFileAsync = promisify(execFile);

export async function collectGitReviewSource(options: {
  readonly cwd: string;
  readonly base?: string;
  readonly head?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxChangedFiles: number;
  readonly maxDiffBytes: number;
}): Promise<GitReviewSource> {
  const cwd = await realpath(options.cwd);
  const baseRef = options.base ?? options.env?.CI_MERGE_REQUEST_DIFF_BASE_SHA;
  const headRef = options.head ?? options.env?.CI_COMMIT_SHA ?? "HEAD";
  if (!baseRef) {
    throw new Error(
      "A review base is required. Pass --base <ref> or set CI_MERGE_REQUEST_DIFF_BASE_SHA.",
    );
  }
  validateGitRef(baseRef, "base");
  validateGitRef(headRef, "head");

  const base = await resolveCommit(cwd, baseRef);
  const head = await resolveCommit(cwd, headRef);
  const checkedOutHead = await resolveCommit(cwd, "HEAD");
  if (head !== checkedOutHead) {
    throw new Error(
      `Review head ${headRef} (${head}) is not checked out at HEAD (${checkedOutHead}). ` +
        "Check out the merge request head before review so Agent tools inspect the reviewed revision.",
    );
  }
  const repository = (await git(cwd, ["rev-parse", "--show-toplevel"], options.maxDiffBytes)).trim();
  const changed = await git(
    cwd,
    ["diff", "--name-only", "--diff-filter=ACDMRTUXB", "-z", base, head, "--"],
    Math.max(options.maxDiffBytes, 1_000_000),
  );
  const changedFiles = changed.split("\0").filter(Boolean);
  if (changedFiles.length === 0) throw new Error(`No changed files found between ${baseRef} and ${headRef}.`);
  const deleted = await git(
    cwd,
    ["diff", "--name-only", "--diff-filter=D", "-z", base, head, "--"],
    Math.max(options.maxDiffBytes, 1_000_000),
  );
  const deletedFiles = deleted.split("\0").filter(Boolean);
  if (changedFiles.length > options.maxChangedFiles) {
    throw new Error(
      `Review diff contains ${changedFiles.length} files; ReviewSpec allows ${options.maxChangedFiles}.`,
    );
  }

  const diff = await git(
    cwd,
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--unified=60",
      base,
      head,
      "--",
    ],
    options.maxDiffBytes + 1,
  );
  const diffBytes = Buffer.byteLength(diff, "utf8");
  if (diffBytes > options.maxDiffBytes) {
    throw new Error(
      `Review diff is ${diffBytes} bytes; ReviewSpec allows ${options.maxDiffBytes}. Split the change or raise the trusted limit.`,
    );
  }

  return {
    repository,
    base,
    head,
    changedFiles: Object.freeze(changedFiles),
    deletedFiles: Object.freeze(deletedFiles),
    diff,
  };
}

async function resolveCommit(cwd: string, reference: string): Promise<string> {
  const output = await git(
    cwd,
    ["rev-parse", "--verify", "--end-of-options", `${reference}^{commit}`],
    128_000,
  );
  const commit = output.trim();
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) {
    throw new Error(`Git reference '${reference}' did not resolve to a commit.`);
  }
  return commit;
}

async function git(cwd: string, args: readonly string[], maxBuffer: number): Promise<string> {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer,
      windowsHide: true,
    });
    return result.stdout;
  } catch (error) {
    throw new Error(`Git command failed: ${gitError(error)}`);
  }
}

function validateGitRef(reference: string, role: "base" | "head"): void {
  if (!reference.trim() || reference.startsWith("-") || /[\u0000-\u001f\u007f\s]/u.test(reference)) {
    throw new Error(`Invalid Git ${role} reference.`);
  }
}

function gitError(error: unknown): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    error.stderr.trim()
  ) {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
