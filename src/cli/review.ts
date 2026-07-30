import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";

import type { AgentRegistry } from "../agents/registry.js";
import { planReviewUnits } from "../review/planner.js";
import type { ReviewRuntime } from "../review/runner.js";
import { runCodeReview } from "../review/runner.js";
import { collectGitReviewSource } from "../review/source.js";
import { loadReviewSpec } from "../review/spec.js";
import type { ReviewInputProvider, ReviewProgressEvent } from "../review/types.js";
import { isSvnRepositoryUrl, prepareSvnReviewRepository } from "./svn-review.js";

const execFileAsync = promisify(execFile);

export interface ReviewCliWriter {
  write(text: string): void;
}

export interface ReviewCliContext {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: ReviewCliWriter;
  readonly runtime: ReviewRuntime;
  readonly registry: AgentRegistry;
  readonly reviewRulesDir: string;
  readonly inputProvider?: ReviewInputProvider;
}

export class ReviewCliUsageError extends Error {}

export async function runReviewGroup(
  args: readonly string[],
  context: ReviewCliContext,
): Promise<number> {
  const [action, ...rest] = args;
  if (!action || action === "help" || action === "--help" || action === "-h") {
    context.stdout.write(reviewHelpText());
    return 0;
  }
  if (action === "rules") {
    if (rest.length > 0) throw new ReviewCliUsageError("review rules does not accept arguments.");
    context.stdout.write(`${resolveReviewRulesDirectory(context)}\n`);
    return 0;
  }
  if (action === "--repo") return await reviewRemoteRepository(args, context);
  if (action === "validate") return await validateReviewSpec(rest, context);
  if (action === "plan") return await planReview(rest, context);
  if (action === "run") return await executeReview(rest, context);
  throw new ReviewCliUsageError(`Unknown review command: ${action}`);
}

export function createProcessReviewInputProvider(): ReviewInputProvider | undefined {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return undefined;
  return {
    async request(input) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await terminal.question(`${input.description} (${input.name}): `);
      } finally {
        terminal.close();
      }
    },
  };
}

async function reviewRemoteRepository(
  args: readonly string[],
  context: ReviewCliContext,
): Promise<number> {
  const parsed = parseRemoteReviewArgs(args);
  const specPath = parsed.specPath
    ? resolve(context.cwd, parsed.specPath)
    : join(resolveReviewRulesDirectory(context), `${parsed.ruleName}.md`);
  const loaded = await loadReviewSpec(specPath);
  const outputDirectory = resolve(context.cwd, parsed.outputDir ?? ".ateva-review");
  const language = loaded.document.spec.report.language;
  const repositoryKind = parsed.vcs ?? (isSvnRepositoryUrl(parsed.repository) ? "svn" : "git");
  if (repositoryKind === "svn" && parsed.branch) {
    throw new ReviewCliUsageError(
      "SVN review does not accept --branch; include trunk, branch, or tag in the SVN URL.",
    );
  }

  if (!parsed.json) {
    context.stdout.write(renderRemoteReviewHeader({
      language,
      repository: parsed.repository,
      repositoryKind,
      ...(parsed.branch ? { branch: parsed.branch } : {}),
      base: parsed.base ?? (repositoryKind === "svn" ? "previous path revision" : "HEAD~1"),
      ruleTitle: loaded.document.metadata.title ?? loaded.document.metadata.name,
      rulePath: specPath,
      outputDirectory,
    }));
    context.stdout.write(
      language === "zh-CN"
        ? repositoryKind === "svn"
          ? "正在获取 SVN 仓库代码...\n"
          : "正在获取仓库代码...\n"
        : repositoryKind === "svn"
          ? "Fetching SVN repository...\n"
          : "Fetching repository...\n",
    );
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), "ateva-review-"));
  const checkoutDirectory = join(temporaryDirectory, "repository");
  try {
    const svnReview = repositoryKind === "svn"
      ? await prepareSvnReviewRepository({
          repository: parsed.repository,
          checkoutDirectory,
          ...(parsed.base ? { base: parsed.base } : {}),
          env: context.env,
        })
      : undefined;
    if (repositoryKind === "git") {
      await cloneReviewRepository({
        repository: parsed.repository,
        checkoutDirectory,
        ...(parsed.branch ? { branch: parsed.branch } : {}),
        shallow: parsed.base === undefined,
      });
    }
    if (!parsed.json) {
      context.stdout.write(language === "zh-CN"
        ? "仓库代码获取完成，正在分析评审范围...\n"
        : "Repository ready. Analyzing review scope...\n");
      if (svnReview) {
        context.stdout.write(
          language === "zh-CN"
            ? `SVN 修订：r${svnReview.baseRevision} → r${svnReview.headRevision}\n`
            : `SVN revisions: r${svnReview.baseRevision} -> r${svnReview.headRevision}\n`,
        );
      }
    }
    const runArgs = [
      specPath,
      "--cwd",
      checkoutDirectory,
      "--base",
      svnReview?.baseRef ?? parsed.base ?? "HEAD~1",
      "--head",
      svnReview?.headRef ?? "HEAD",
      "--output-dir",
      outputDirectory,
      ...(parsed.provider ? ["--provider", parsed.provider] : []),
      ...(parsed.model ? ["--model", parsed.model] : []),
      ...Object.entries(parsed.inputs).flatMap(([name, value]) => ["--input", `${name}=${value}`]),
      ...(parsed.ci ? ["--ci"] : []),
      ...(parsed.json ? ["--json"] : []),
    ];
    return await executeReview(
      runArgs,
      context,
      svnReview
        ? {
            repository: safeRepositoryDisplay(parsed.repository),
            base: `r${svnReview.baseRevision}`,
            head: `r${svnReview.headRevision}`,
          }
        : undefined,
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function renderRemoteReviewHeader(options: {
  language: "en-US" | "zh-CN";
  repository: string;
  repositoryKind: "git" | "svn";
  branch?: string;
  base: string;
  ruleTitle: string;
  rulePath: string;
  outputDirectory: string;
}): string {
  const repository = safeRepositoryDisplay(options.repository);
  if (options.language === "zh-CN") {
    return [
      "ATEVA Agent 代码评审",
      `  仓库：${repository}`,
      `  类型：${options.repositoryKind === "svn" ? "SVN" : "Git"}`,
      ...(options.repositoryKind === "git"
        ? [`  分支：${options.branch ?? "远程默认分支"}`]
        : []),
      `  模式：Diff（${options.base} → ${options.repositoryKind === "svn" ? "最新路径修订" : "HEAD"}）`,
      `  规则：${options.ruleTitle}`,
      `  规则文件：${options.rulePath}`,
      `  输出目录：${options.outputDirectory}`,
      "",
    ].join("\n");
  }
  return [
    "ATEVA Agent code review",
    `  Repository: ${repository}`,
    `  Type: ${options.repositoryKind === "svn" ? "SVN" : "Git"}`,
    ...(options.repositoryKind === "git"
      ? [`  Branch: ${options.branch ?? "remote default"}`]
      : []),
    `  Mode: Diff (${options.base} -> ${options.repositoryKind === "svn" ? "latest path revision" : "HEAD"})`,
    `  Rule: ${options.ruleTitle}`,
    `  Rule file: ${options.rulePath}`,
    `  Output: ${options.outputDirectory}`,
    "",
  ].join("\n");
}

function safeRepositoryDisplay(repository: string): string {
  return repository.replace(/^((?:https?|svn(?:\+ssh)?):\/\/)[^/@]+@/iu, "$1***@");
}

function resolveReviewRulesDirectory(context: ReviewCliContext): string {
  const configured = context.env.ATEVA_REVIEW_RULES_DIR?.trim();
  return configured ? resolve(context.cwd, configured) : context.reviewRulesDir;
}

async function cloneReviewRepository(options: {
  repository: string;
  checkoutDirectory: string;
  branch?: string;
  shallow: boolean;
}): Promise<void> {
  const args = [
    "clone",
    "--quiet",
    "--no-tags",
    ...(options.shallow ? ["--depth", "2"] : []),
    ...(options.branch ? ["--branch", options.branch] : []),
    "--",
    options.repository,
    options.checkoutDirectory,
  ];
  try {
    await execFileAsync("git", args, {
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 4_000_000,
    });
  } catch (error) {
    throw new Error(`Unable to clone review repository: ${gitCommandError(error)}`);
  }
}

function gitCommandError(error: unknown): string {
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

async function validateReviewSpec(
  args: readonly string[],
  context: ReviewCliContext,
): Promise<number> {
  let json = false;
  let path: string | undefined;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new ReviewCliUsageError(`Unknown review validate option: ${arg}`);
    } else if (path) {
      throw new ReviewCliUsageError("review validate accepts exactly one ReviewSpec path.");
    } else {
      path = arg;
    }
  }
  if (!path) throw new ReviewCliUsageError("review validate requires a ReviewSpec path.");
  const loaded = await loadReviewSpec(resolve(context.cwd, path));
  const summary = {
    valid: true,
    name: loaded.document.metadata.name,
    digest: loaded.digest,
    inputs: loaded.document.spec.inputs.map((input) => input.name),
    failOn: loaded.document.spec.gate.failOn,
    reviewer: loaded.document.spec.reviewer.profile,
    checks: loaded.document.spec.reviewer.checks.map((check) => check.id),
    relationships: loaded.document.spec.reviewer.relationships.map((relationship) => relationship.id),
    execution: loaded.document.spec.execution,
    outputs: loaded.document.spec.report.outputs,
    language: loaded.document.spec.report.language,
    contentGuidance: Boolean(loaded.document.spec.report.contentGuidance),
    customMarkdownTemplate: Boolean(loaded.document.spec.report.markdownTemplate),
    customFindingTemplate: Boolean(loaded.document.spec.report.findingTemplate),
    markdownSections: loaded.document.spec.report.markdownSections,
  };
  context.stdout.write(
    json
      ? `${JSON.stringify(summary, null, 2)}\n`
      : `Valid ReviewSpec '${summary.name}' (${summary.digest.slice(0, 12)}).\n`,
  );
  return 0;
}

async function planReview(
  args: readonly string[],
  context: ReviewCliContext,
): Promise<number> {
  const parsed = parseReviewPlanArgs(args);
  const projectCwd = resolve(context.cwd, parsed.cwd ?? ".");
  const loaded = await loadReviewSpec(resolve(projectCwd, parsed.specPath));
  const spec = loaded.document.spec;
  const source = await collectGitReviewSource({
    cwd: projectCwd,
    ...(parsed.base ? { base: parsed.base } : {}),
    ...(parsed.head ? { head: parsed.head } : {}),
    env: context.env,
    maxChangedFiles: spec.source.maxChangedFiles,
    maxDiffBytes: spec.source.maxDiffBytes,
  });
  const units = planReviewUnits(source, {
    maxFilesPerUnit: spec.execution.maxFilesPerUnit,
    maxUnitDiffBytes: spec.execution.maxUnitDiffBytes,
    moduleDepth: spec.execution.moduleDepth,
    checks: spec.reviewer.checks,
    relationships: spec.reviewer.relationships,
  });
  const plan = {
    review: loaded.document.metadata.name,
    base: source.base,
    head: source.head,
    changedFiles: source.changedFiles,
    deletedFiles: source.deletedFiles,
    diffBytes: Buffer.byteLength(source.diff, "utf8"),
    units: units.map((unit) => ({
      id: unit.id,
      kind: unit.kind,
      scope: unit.scope,
      checkIds: unit.checkIds,
      files: unit.files,
      coverageIds: unit.coverageIds,
      supplemental: unit.supplemental,
      ...(unit.deferredReason ? { deferredReason: unit.deferredReason } : {}),
    })),
  };
  if (parsed.json) {
    context.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    context.stdout.write(
      [
        `ATEVA review plan: ${units.length} semantic units for ${source.changedFiles.length} changed files (${plan.diffBytes} diff bytes).`,
        ...units.map((unit, index) =>
          `${index + 1}. ${unit.kind} ${unit.scope} ${unit.id}: ${unit.files.join(", ")} [checks: ${unit.checkIds.join(", ")}]` +
            (unit.deferredReason ? ` [DEFERRED: ${unit.deferredReason}]` : ""),
        ),
        "",
      ].join("\n"),
    );
  }
  return 0;
}

async function executeReview(
  args: readonly string[],
  context: ReviewCliContext,
  reportSource?: {
    readonly repository: string;
    readonly base: string;
    readonly head: string;
  },
): Promise<number> {
  const parsed = parseReviewRunArgs(args);
  const projectCwd = resolve(context.cwd, parsed.cwd ?? ".");
  const loaded = await loadReviewSpec(resolve(projectCwd, parsed.specPath));
  const reviewerProfile = context.registry.require(loaded.document.spec.reviewer.profile);
  const result = await runCodeReview({
    spec: loaded,
    cwd: projectCwd,
    runtime: context.runtime,
    reviewerProfile,
    ...(parsed.base ? { base: parsed.base } : {}),
    ...(parsed.head ? { head: parsed.head } : {}),
    ci: parsed.ci,
    inputValues: parsed.inputs,
    ...(context.inputProvider ? { inputProvider: context.inputProvider } : {}),
    env: context.env,
    outputDir: resolve(projectCwd, parsed.outputDir ?? ".ateva-review"),
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY
      ? { apiKey: context.env.ATEVA_AGENT_API_KEY }
      : {}),
    ...(!parsed.json
      ? { onProgress: (event: ReviewProgressEvent) => context.stdout.write(renderReviewProgress(event, loaded.document.spec.report.language)) }
      : {}),
    ...(reportSource ? { reportSource } : {}),
  });

  if (parsed.json) {
    context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const counts = result.report.gate.counts;
    const chinese = loaded.document.spec.report.language === "zh-CN";
    context.stdout.write(
      [
        chinese
          ? `ATEVA 评审 ${result.report.gate.verdict.toUpperCase()}：` +
            `${counts.critical} 个 critical，${counts.high} 个 high，${counts.medium} 个 medium，` +
            `${counts.low} 个 low，${counts.info} 个 info。`
          : `ATEVA review ${result.report.gate.verdict.toUpperCase()}: ` +
            `${counts.critical} critical, ${counts.high} high, ${counts.medium} medium, ` +
            `${counts.low} low, ${counts.info} info.`,
        ...Object.values(result.artifacts).map((path) => chinese ? `报告文件：${path}` : `Artifact: ${path}`),
        "",
      ].join("\n"),
    );
  }
  return result.report.gate.verdict === "block" ? 1 : 0;
}

function renderReviewProgress(
  event: ReviewProgressEvent,
  language: "en-US" | "zh-CN",
): string {
  const chinese = language === "zh-CN";
  switch (event.type) {
    case "plan":
      return [
        chinese
          ? `评审计划：${event.files} 个变更文件，${event.units} 个评审单元。`
          : `ATEVA review plan: ${event.units} semantic units for ${event.files} changed files.`,
        chinese
          ? `比较版本：${shortRevision(event.base)} → ${shortRevision(event.head)}`
          : `Revisions: ${shortRevision(event.base)} -> ${shortRevision(event.head)}`,
        chinese ? "变更文件：" : "Changed files:",
        ...renderProgressPaths(event.paths),
        "",
      ].join("\n");
    case "unit-started":
      return [
        chinese
          ? `[${event.index}/${event.total}] 正在评审：${event.label}（${event.unitId}）`
          : `[${event.index}/${event.total}] Reviewing ${event.label} (${event.unitId})...`,
        chinese ? `  范围：${event.scope}` : `  Scope: ${event.scope}`,
        chinese ? `  检查项：${event.checkIds.join("、")}` : `  Checks: ${event.checkIds.join(", ")}`,
        chinese ? "  文件：" : "  Files:",
        ...renderProgressPaths(event.files, "    "),
      ].join("\n") + "\n";
    case "unit-verification-started":
      return chinese
        ? `正在独立验证 ${event.unitId} 的 ${event.findings} 个候选问题...\n`
        : `Verifying ${event.findings} candidate finding${event.findings === 1 ? "" : "s"} for ${event.unitId}...\n`;
    case "unit-completed":
      return chinese
        ? `完成 ${event.unitId}：确认 ${event.findings} 个问题${event.verified ? "（已独立验证）" : ""}。\n`
        : `Completed ${event.unitId}: ${event.findings} confirmed findings${event.verified ? " after verification" : ""}.\n`;
    case "unit-failed":
      return [
        chinese
          ? `${event.deferred ? "跳过" : "未完成"} ${event.label}（${event.unitId}）`
          : `${event.deferred ? "Deferred" : "Incomplete"} ${event.label} (${event.unitId})`,
        chinese ? "  文件：" : "  Files:",
        ...renderProgressPaths(event.files, "    "),
        chinese ? `  原因：${localizedProgressError(event.error)}` : `  Reason: ${event.error}`,
      ].join("\n") + "\n";
  }
}

function renderProgressPaths(paths: readonly string[], indent = "  "): string[] {
  const visible = paths.slice(0, 20).map((path) => `${indent}- ${path}`);
  if (paths.length > 20) visible.push(`${indent}- ... and ${paths.length - 20} more`);
  return visible;
}

function localizedProgressError(error: string): string {
  if (error.includes("binary patch")) {
    return "Git 将该文件识别为二进制补丁，无法进行源码评审。";
  }
  return error;
}

function shortRevision(revision: string): string {
  return revision.length > 12 ? revision.slice(0, 12) : revision;
}
function parseReviewPlanArgs(args: readonly string[]): {
  specPath: string;
  cwd?: string;
  base?: string;
  head?: string;
  json: boolean;
} {
  let specPath: string | undefined;
  let cwd: string | undefined;
  let base: string | undefined;
  let head: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") {
      json = true;
    } else if (["-C", "--cwd", "--base", "--head"].includes(arg ?? "")) {
      const value = args[index + 1];
      if (!value) throw new ReviewCliUsageError(`Option ${arg} requires a value.`);
      index += 1;
      if (arg === "-C" || arg === "--cwd") cwd = value;
      else if (arg === "--base") base = value;
      else head = value;
    } else if (arg?.startsWith("-")) {
      throw new ReviewCliUsageError(`Unknown review plan option: ${arg}`);
    } else if (arg) {
      if (specPath) throw new ReviewCliUsageError("review plan accepts exactly one ReviewSpec path.");
      specPath = arg;
    }
  }
  if (!specPath) throw new ReviewCliUsageError("review plan requires a ReviewSpec path.");
  return {
    specPath,
    ...(cwd ? { cwd } : {}),
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    json,
  };
}

function parseReviewRunArgs(args: readonly string[]): {
  specPath: string;
  cwd?: string;
  base?: string;
  head?: string;
  outputDir?: string;
  provider?: string;
  model?: string;
  ci: boolean;
  json: boolean;
  inputs: Readonly<Record<string, string>>;
} {
  let specPath: string | undefined;
  let cwd: string | undefined;
  let base: string | undefined;
  let head: string | undefined;
  let outputDir: string | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let ci = false;
  let json = false;
  const inputs: Record<string, string> = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--ci") {
      ci = true;
    } else if (arg === "--json") {
      json = true;
    } else if (["-C", "--cwd", "--base", "--head", "--output-dir", "--provider", "--model", "--input"].includes(arg ?? "")) {
      const value = args[index + 1];
      if (!value) throw new ReviewCliUsageError(`Option ${arg} requires a value.`);
      index += 1;
      if (arg === "-C" || arg === "--cwd") cwd = value;
      else if (arg === "--base") base = value;
      else if (arg === "--head") head = value;
      else if (arg === "--output-dir") outputDir = value;
      else if (arg === "--provider") provider = value;
      else if (arg === "--model") model = value;
      else parseInput(value, inputs);
    } else if (arg?.startsWith("-")) {
      throw new ReviewCliUsageError(`Unknown review run option: ${arg}`);
    } else if (arg) {
      if (specPath) throw new ReviewCliUsageError("review run accepts exactly one ReviewSpec path.");
      specPath = arg;
    }
  }
  if (!specPath) throw new ReviewCliUsageError("review run requires a ReviewSpec path.");
  return {
    specPath,
    ...(cwd ? { cwd } : {}),
    ...(base ? { base } : {}),
    ...(head ? { head } : {}),
    ...(outputDir ? { outputDir } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ci,
    json,
    inputs: Object.freeze(inputs),
  };
}

function parseInput(value: string, inputs: Record<string, string>): void {
  const separator = value.indexOf("=");
  const name = separator > 0 ? value.slice(0, separator) : "";
  const inputValue = separator > 0 ? value.slice(separator + 1) : "";
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name) || !inputValue) {
    throw new ReviewCliUsageError("--input must use the form name=value.");
  }
  if (inputs[name] !== undefined) throw new ReviewCliUsageError(`Duplicate --input value: ${name}`);
  inputs[name] = inputValue;
}

function parseRemoteReviewArgs(args: readonly string[]): {
  repository: string;
  vcs?: "git" | "svn";
  specPath?: string;
  ruleName?: string;
  branch?: string;
  base?: string;
  outputDir?: string;
  provider?: string;
  model?: string;
  ci: boolean;
  json: boolean;
  inputs: Readonly<Record<string, string>>;
} {
  let repository: string | undefined;
  let vcs: "git" | "svn" | undefined;
  let specPath: string | undefined;
  let ruleName: string | undefined;
  let branch: string | undefined;
  let base: string | undefined;
  let outputDir: string | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let ci = false;
  let json = false;
  const inputs: Record<string, string> = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--ci") {
      ci = true;
    } else if (arg === "--json") {
      json = true;
    } else if (
      ["--repo", "--vcs", "--spec", "--rule", "--branch", "--base", "--output-dir", "--provider", "--model", "--input"]
        .includes(arg ?? "")
    ) {
      const value = args[index + 1];
      if (!value) throw new ReviewCliUsageError(`Option ${arg} requires a value.`);
      index += 1;
      if (arg === "--repo") repository = value;
      else if (arg === "--vcs") {
        if (value !== "git" && value !== "svn") {
          throw new ReviewCliUsageError("Option --vcs must be 'git' or 'svn'.");
        }
        vcs = value;
      }
      else if (arg === "--spec") specPath = value;
      else if (arg === "--rule") ruleName = value;
      else if (arg === "--branch") branch = value;
      else if (arg === "--base") base = value;
      else if (arg === "--output-dir") outputDir = value;
      else if (arg === "--provider") provider = value;
      else if (arg === "--model") model = value;
      else parseInput(value, inputs);
    } else if (arg?.startsWith("--") && /^[a-z][a-z0-9-]{1,63}$/u.test(arg.slice(2))) {
      if (ruleName) throw new ReviewCliUsageError("Remote review accepts exactly one named rule.");
      ruleName = arg.slice(2);
    } else {
      throw new ReviewCliUsageError(`Unknown remote review option: ${arg}`);
    }
  }

  if (!repository) throw new ReviewCliUsageError("Remote review requires --repo <url>.");
  if (!specPath && !ruleName) {
    throw new ReviewCliUsageError(
      "Remote review requires --spec <spec.md>, --rule <name>, or --<rule-name>.",
    );
  }
  if (specPath && ruleName) {
    throw new ReviewCliUsageError("Remote review accepts either --spec or a named rule, not both.");
  }
  if (ruleName && !/^[a-z][a-z0-9-]{1,63}$/u.test(ruleName)) {
    throw new ReviewCliUsageError("Invalid remote review rule name.");
  }
  if (branch && (branch.startsWith("-") || /[\u0000-\u001f\u007f\s]/u.test(branch))) {
    throw new ReviewCliUsageError("Invalid remote review branch.");
  }

  return {
    repository,
    ...(vcs ? { vcs } : {}),
    ...(specPath ? { specPath } : {}),
    ...(ruleName ? { ruleName } : {}),
    ...(branch ? { branch } : {}),
    ...(base ? { base } : {}),
    ...(outputDir ? { outputDir } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ci,
    json,
    inputs: Object.freeze(inputs),
  };
}

export function reviewHelpText(): string {
  return [
    "ATEVA Agent code review",
    "",
    "Usage:",
    "  ateva-agent review --repo <git-or-svn-url> --<rule-name> [options]",
    "  ateva-agent review --repo <git-or-svn-url> --spec <spec.md> [options]",
    "  ateva-agent review rules",
    "  ateva-agent review validate <spec.md> [--json]",
    "  ateva-agent review plan <spec.md> [--base <ref>] [--head <ref>] [--json]",
    "  ateva-agent review run <spec.md> [options]",
    "",
    "Remote review options:",
    "  --repo <url>           Git or SVN repository URL",
    "  --vcs <git|svn>        Override automatic repository type detection",
    "  --<rule-name>          Use <review-rules-dir>/<rule-name>.md (for example --peps)",
    "  --rule <name>          Explicit form of --<rule-name>",
    "  --spec <spec.md>       Use a ReviewSpec at an explicit local path",
    "  --branch <name>        Git branch to fetch (defaults to the remote default)",
    "  --base <ref>           Git base ref or SVN base revision",
    "",
    "Run options:",
    "  -C, --cwd <path>       Git working tree (defaults to current directory)",
    "  --base <ref>           Base commit; defaults to CI_MERGE_REQUEST_DIFF_BASE_SHA",
    "  --head <ref>           Head commit; defaults to CI_COMMIT_SHA or HEAD",
    "  --input <name=value>   ReviewSpec input; repeatable",
    "  --output-dir <path>    Artifact directory (defaults to .ateva-review)",
    "  --provider <id>        Model provider",
    "  --model <provider/id>  Model reference",
    "  --ci                   Disable prompts and fail on missing input",
    "  --json                 Print the complete result as JSON",
    "",
    "Environment:",
    "  ATEVA_REVIEW_RULES_DIR Override the named Markdown rule directory",
    "  ATEVA_SVN_COMMAND      SVN CLI executable path (optional)",
    "",
  ].join("\n");
}
