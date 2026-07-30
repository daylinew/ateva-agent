import { execFile } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ReviewCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export type ReviewCommandRunner = (
  executable: string,
  args: readonly string[],
  options?: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
) => Promise<ReviewCommandResult>;

export interface PreparedSvnReview {
  readonly baseRef: "HEAD~1";
  readonly headRef: "HEAD";
  readonly baseRevision: number;
  readonly headRevision: number;
}

export function isSvnRepositoryUrl(repository: string): boolean {
  try {
    const url = new URL(repository);
    if (url.protocol === "svn:" || url.protocol === "svn+ssh:") return true;
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.pathname.split("/").some((segment) => segment.toLowerCase() === "svn")
    );
  } catch {
    return false;
  }
}

export function parseSvnLogRevisions(xml: string): readonly number[] {
  const revisions: number[] = [];
  const seen = new Set<number>();
  for (const match of xml.matchAll(/<logentry\s+revision=(?:"|')(\d+)(?:"|')/gu)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value >= 0 && !seen.has(value)) {
      revisions.push(value);
      seen.add(value);
    }
  }
  return Object.freeze(revisions);
}

export function parseSvnRevision(value: string): number {
  const normalized = value.replace(/^r/iu, "");
  if (!/^\d+$/u.test(normalized)) {
    throw new Error(`Invalid SVN base revision '${value}'. Use a numeric revision such as 123 or r123.`);
  }
  const revision = Number(normalized);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error(`Invalid SVN base revision '${value}'.`);
  }
  return revision;
}

export async function prepareSvnReviewRepository(options: {
  readonly repository: string;
  readonly checkoutDirectory: string;
  readonly base?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly commandRunner?: ReviewCommandRunner;
}): Promise<PreparedSvnReview> {
  const run = options.commandRunner ?? runCommand;
  const svn = await resolveSvnCommand(options.env);
  const svnEnvironment = { ...process.env, ...options.env };
  const commonSvnArgs = ["--non-interactive"];
  let log: ReviewCommandResult;
  try {
    log = await run(
      svn,
      ["log", "--xml", "--limit", options.base ? "1" : "2", ...commonSvnArgs, "--", options.repository],
      { env: svnEnvironment },
    );
  } catch (error) {
    throw new Error(`Unable to read SVN repository history: ${commandError(error, svn)}`);
  }

  const revisions = parseSvnLogRevisions(log.stdout);
  const headRevision = revisions[0];
  const baseRevision = options.base
    ? parseSvnRevision(options.base)
    : revisions[1];
  if (headRevision === undefined || baseRevision === undefined) {
    throw new Error(
      "SVN review requires two revisions that changed the selected repository path. " +
        "Pass --base <revision> when the path history contains only one revision.",
    );
  }
  if (baseRevision >= headRevision) {
    throw new Error(
      `SVN base revision r${baseRevision} must be older than head revision r${headRevision}.`,
    );
  }

  try {
    await run(
      svn,
      [
        "checkout",
        "--quiet",
        "--ignore-externals",
        "--revision",
        String(baseRevision),
        ...commonSvnArgs,
        "--",
        options.repository,
        options.checkoutDirectory,
      ],
      { env: svnEnvironment },
    );
    await git(run, ["init", "--quiet", "--initial-branch=review"], options.checkoutDirectory, svnEnvironment);
    await git(run, ["config", "user.email", "review@ateva-agent.local"], options.checkoutDirectory, svnEnvironment);
    await git(run, ["config", "user.name", "ATEVA Agent Review"], options.checkoutDirectory, svnEnvironment);
    await writeFile(join(options.checkoutDirectory, ".git", "info", "exclude"), ".svn/\n", "utf8");
    await git(run, ["add", "--all", "--", "."], options.checkoutDirectory, svnEnvironment);
    await git(
      run,
      ["commit", "--quiet", "--allow-empty", "--message", `SVN base r${baseRevision}`],
      options.checkoutDirectory,
      svnEnvironment,
    );

    await run(
      svn,
      [
        "update",
        "--quiet",
        "--ignore-externals",
        "--revision",
        String(headRevision),
        ...commonSvnArgs,
        "--",
        options.checkoutDirectory,
      ],
      { env: svnEnvironment },
    );
    await git(run, ["add", "--all", "--", "."], options.checkoutDirectory, svnEnvironment);
    await git(
      run,
      ["commit", "--quiet", "--allow-empty", "--message", `SVN head r${headRevision}`],
      options.checkoutDirectory,
      svnEnvironment,
    );
  } catch (error) {
    throw new Error(`Unable to prepare SVN review checkout: ${commandError(error, svn)}`);
  }

  return {
    baseRef: "HEAD~1",
    headRef: "HEAD",
    baseRevision,
    headRevision,
  };
}

async function resolveSvnCommand(env: NodeJS.ProcessEnv): Promise<string> {
  const configured = env.ATEVA_SVN_COMMAND?.trim();
  if (configured) return configured;
  if (process.platform !== "win32") return "svn";

  const programFiles = env.ProgramFiles ?? process.env.ProgramFiles ?? "C:\\Program Files";
  const candidates = [
    join(programFiles, "TortoiseSVN", "bin", "svn.exe"),
    join(programFiles, "SlikSvn", "bin", "svn.exe"),
    join(programFiles, "VisualSVN Server", "bin", "svn.exe"),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next well-known Windows installation path.
    }
  }
  return "svn";
}

async function git(
  run: ReviewCommandRunner,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    await run("git", args, { cwd, env });
  } catch (error) {
    throw new Error(`Git command failed: ${genericCommandError(error, "git")}`);
  }
}

async function runCommand(
  executable: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ReviewCommandResult> {
  const result = await execFileAsync(executable, args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 4_000_000,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

function commandError(error: unknown, executable: string): string {
  const detail = genericCommandError(error, executable);
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  ) {
    return (
      `SVN CLI '${executable}' was not found. Install an SVN command-line client or set ` +
      "ATEVA_SVN_COMMAND to its executable path."
    );
  }
  return detail;
}

function genericCommandError(error: unknown, executable: string): string {
  if (
    error !== null &&
    typeof error === "object" &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    error.stderr.trim()
  ) {
    return error.stderr.trim();
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  ) {
    return `Command-line executable '${executable}' was not found.`;
  }
  return error instanceof Error ? error.message : String(error);
}
