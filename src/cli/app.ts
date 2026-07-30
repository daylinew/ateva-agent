import { join, resolve } from "node:path";

import { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { AgentRegistry } from "../agents/registry.js";
import { runAcpStdio } from "../acp/server.js";
import type { AgentProfile } from "../agents/types.js";
import { BRAND } from "../brand.js";
import { resolveAtevaHome, resolveAtevaPaths } from "../config/paths.js";
import { ConfigStore } from "../config/store.js";
import { parseConfig, type AtevaConfig, type ThinkingLevel } from "../config/types.js";
import { ExecutionRunStore } from "../harness/run-store.js";
import { LspClientManager } from "../lsp/manager.js";
import type { LspOperation } from "../lsp/types.js";
import type { AtevaSessionEvent } from "../runtime/events.js";
import { AtevaRuntimeFactory } from "../runtime/ateva-runtime.js";
import type {
  AtevaPromptResult,
  AtevaSessionHandle,
  CreateAtevaSessionOptions,
  RunAgentOptions,
} from "../runtime/types.js";
import type { ReviewInputProvider } from "../review/types.js";
import {
  SessionService,
  resolveProjectInfo,
  type AtevaSessionRecord,
  type SessionListFilter,
} from "../session/index.js";
import { SubagentOrchestrator } from "../subagents/orchestrator.js";
import { RuntimeSubagentInvoker } from "../subagents/runtime-invoker.js";
import { createSubagentTool } from "../subagents/tool.js";
import type { SubagentInvoker } from "../subagents/types.js";
import { WorkflowRunStore, type StoredWorkflowRunStatus } from "../workflow/run-store.js";
import { AtevaUpdateService } from "../update/service.js";
import type { WorkflowEvent, WorkflowRunResult } from "../workflow/types.js";
import {
  createDoctorReport,
  doctorExitCode,
  type DoctorReport,
} from "./doctor.js";
import {
  runWorkflowWithEngine,
  type WorkflowRunner,
} from "./workflow-adapter.js";
import {
  createNodeInteractiveTerminal,
  runInteractiveSession,
  type InteractiveRuntime,
  type InteractiveTerminal,
} from "./interactive.js";
import { runPiInteractive } from "./pi-interactive.js";
import {
  createProcessReviewInputProvider,
  ReviewCliUsageError,
  runReviewGroup,
} from "./review.js";
import {
  discoverWorkflows,
  parseWorkflowInputs,
  resolveWorkflow,
} from "./workflows.js";

export interface CliWriter {
  write(text: string): void;
}

export interface CliRuntime {
  runAgent(options: RunAgentOptions): Promise<AtevaPromptResult>;
  createSession?(options: CreateAtevaSessionOptions): Promise<AtevaSessionHandle>;
}

export interface CliDependencies {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: CliWriter;
  stderr?: CliWriter;
  readStdin?: () => Promise<string>;
  configStore?: ConfigStore;
  registry?: AgentRegistry;
  piInteractive?: typeof runPiInteractive;
  acpRunner?: typeof runAcpStdio;
  runtime?: CliRuntime;
  workflowRunner?: WorkflowRunner;
  doctor?: (store: ConfigStore, registry: AgentRegistry) => Promise<DoctorReport>;
  interactive?: boolean;
  interactiveTerminal?: InteractiveTerminal;
  reviewInputProvider?: ReviewInputProvider;
}

interface CliContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: CliWriter;
  stderr: CliWriter;
  readStdin: () => Promise<string>;
  store: ConfigStore;
  config: AtevaConfig;
  registry: AgentRegistry;
  runtime: CliRuntime;
  workflowRunner: WorkflowRunner;
  doctor: (store: ConfigStore, registry: AgentRegistry) => Promise<DoctorReport>;
  reviewInputProvider?: ReviewInputProvider;
}

export async function runCli(
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  try {
    if (argv.length === 0) {
      const interactive =
        dependencies.interactive ??
        (stdout === process.stdout && process.stdin.isTTY === true && process.stdout.isTTY === true);
      if (!interactive) {
        stdout.write(helpText());
        return 0;
      }
      const context = await createContext(dependencies, stdout, stderr);
      return await runChatCommand(
        [],
        context,
        dependencies.interactiveTerminal,
        dependencies.piInteractive,
        true,
      );
    }
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
      stdout.write(helpText());
      return 0;
    }
    if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
      stdout.write(`${BRAND.cliName} ${BRAND.version}\n`);
      return 0;
    }

    const context = await createContext(dependencies, stdout, stderr);
    const [command, ...args] = argv;
    switch (command) {
      case "chat":
        return await runChatCommand(
          args,
          context,
          dependencies.interactiveTerminal,
          dependencies.piInteractive,
        );
      case "run":
        return await runAgentCommand(args, context);
      case "agent":
        return await runAgentGroup(args, context);
      case "workflow":
        return await runWorkflowGroup(args, context);
      case "review":
        return await runReviewGroup(args, {
          ...context,
          reviewRulesDir: context.store.paths.reviewRulesDir,
          ...(context.reviewInputProvider
            ? { inputProvider: context.reviewInputProvider }
            : {}),
        });
      case "task":
        return await runTaskGroup(args, context);
      case "session":
        return await runSessionGroup(args, context);
      case "config":
        return await runConfigGroup(args, context);
      case "model":
        return await runModelGroup(args, context);
      case "acp":
        return await runAcpCommand(args, context, dependencies.acpRunner);
      case "lsp":
        return await runLspCommand(args, context);
      case "doctor":
        return await runDoctorCommand(args, context);
      case "update":
        return await runUpdateCommand(args, context);
      default:
        throw new UsageError(`Unknown command: ${command}`);
    }
  } catch (error) {
    const exitCode = error instanceof UsageError || error instanceof ReviewCliUsageError ? 2 : 1;
    stderr.write(`ATEVA Agent: ${sanitizeUserFacingError(error)}\n`);
    if (error instanceof UsageError || error instanceof ReviewCliUsageError) {
      stderr.write(`Run '${BRAND.cliName} --help' for usage.\n`);
    }
    return exitCode;
  }
}

async function createContext(
  dependencies: CliDependencies,
  stdout: CliWriter,
  stderr: CliWriter,
): Promise<CliContext> {
  const env = dependencies.env ?? process.env;
  const cwd = resolve(dependencies.cwd ?? process.cwd());
  const store =
    dependencies.configStore ??
    new ConfigStore(resolveAtevaPaths(resolveAtevaHome({ env })));
  const config = await store.load();
  const registry = dependencies.registry ?? new AgentRegistry();
  await registry.loadDirectory(store.paths.agentsDir);
  if (config.allowProjectAgents) {
    await registry.loadDirectory(join(cwd, ".ateva-agent", "agents"));
  }
  const reviewInputProvider = dependencies.reviewInputProvider ?? createProcessReviewInputProvider();
  return {
    cwd,
    env,
    stdout,
    stderr,
    readStdin: dependencies.readStdin ?? readProcessStdin,
    store,
    config,
    registry,
    runtime: dependencies.runtime ?? new AtevaRuntimeFactory(store),
    workflowRunner: dependencies.workflowRunner ?? runWorkflowWithEngine,
    doctor: dependencies.doctor ?? createDoctorReport,
    ...(reviewInputProvider ? { reviewInputProvider } : {}),
  };
}

async function runChatCommand(
  args: readonly string[],
  context: CliContext,
  terminal?: InteractiveTerminal,
  piInteractive?: typeof runPiInteractive,
  showSessionCenterOnStart = false,
): Promise<number> {
  const parsed = parseAgentRunArguments(args);
  if (parsed.help) {
    context.stdout.write(chatHelp());
    return 0;
  }
  if (parsed.json) {
    throw new UsageError("Interactive chat does not support --json. Use 'ateva-agent run --json'.");
  }
  if (parsed.prompt.length > 0) {
    throw new UsageError("Interactive chat does not accept a prompt argument. Enter it after the prompt appears.");
  }

  const workspaceCwd = parsed.global
    ? context.store.paths.globalWorkspaceDir
    : resolveWorkspaceCwd(context.cwd, parsed.cwd);
  const useNativePiTui =
    terminal === undefined &&
    context.stdout === process.stdout &&
    context.stderr === process.stderr &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true;
  if (piInteractive || useNativePiTui) {
    const runner = piInteractive ?? runPiInteractive;
    return await runner({
      cwd: workspaceCwd,
      env: context.env,
      stdout: context.stdout,
      stderr: context.stderr,
      config: context.config,
      configStore: context.store,
      registry: context.registry,
      workflowRunner: context.workflowRunner,
      ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(parsed.thinkingLevel
        ? { thinkingLevel: parsed.thinkingLevel }
        : {}),
      ...(parsed.noSession ? { persistSession: false } : {}),
      ...(showSessionCenterOnStart
        ? { showSessionCenterOnStart: true }
        : {}),
    });
  }

  if (!context.runtime.createSession) {
    throw new Error("Interactive sessions are unavailable with the configured ATEVA Agent runtime.");
  }

  const createSession = context.runtime.createSession;
  const runtime: InteractiveRuntime = {
    runAgent: (options) => context.runtime.runAgent(options),
    createSession: (options) => createSession.call(context.runtime, options),
  };
  return await runInteractiveSession(
    {
      cwd: workspaceCwd,
      env: context.env,
      stdout: context.stdout,
      stderr: context.stderr,
      config: context.config,
      registry: context.registry,
      runtime,
    },
    {
      ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
      ...(parsed.noSession ? { persistSession: false } : {}),
    },
    terminal ?? createNodeInteractiveTerminal(),
  );
}

async function runAgentGroup(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "list") {
    const json = parseOnlyJsonOption(rest);
    const profiles = context.registry.list();
    if (json) {
      context.stdout.write(`${JSON.stringify(profiles, null, 2)}\n`);
    } else {
      const width = Math.max(5, ...profiles.map((profile) => profile.id.length));
      for (const profile of profiles) {
        context.stdout.write(`${profile.id.padEnd(width)}  ${profile.displayName} — ${profile.description}\n`);
      }
    }
    return 0;
  }
  if (subcommand === "run") {
    const agentId = rest[0];
    if (!agentId || agentId.startsWith("-")) {
      throw new UsageError("Usage: ateva-agent agent run <agent-id> [options] <prompt>");
    }
    return runAgentCommand(rest.slice(1), context, agentId);
  }
  throw new UsageError("Usage: ateva-agent agent <list|run>");
}

async function runAgentCommand(
  args: readonly string[],
  context: CliContext,
  forcedAgentId?: string,
): Promise<number> {
  const parsed = parseAgentRunArguments(args);
  if (parsed.help) {
    context.stdout.write(agentRunHelp());
    return 0;
  }
  const agentId = forcedAgentId ?? parsed.agentId ?? context.config.defaultAgent;
  const profile = context.registry.require(agentId);
  const cwd = parsed.global
    ? context.store.paths.globalWorkspaceDir
    : resolveWorkspaceCwd(context.cwd, parsed.cwd);
  const task = parsed.prompt.join(" ").trim() || (await context.readStdin()).trim();
  if (!task) throw new UsageError("A non-empty prompt is required.");

  const invoker = createSubagentInvoker(
    context,
    cwd,
    {
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
    },
    profile,
  );
  const orchestrator = new SubagentOrchestrator(invoker, {
    maxConcurrency: context.config.maxParallelAgents,
  });
  const subagentTool = createSubagentTool(orchestrator);
  let sawDelta = false;
  const onEvent = (event: AtevaSessionEvent): void => {
    if (parsed.json) {
      context.stdout.write(`${JSON.stringify(event)}\n`);
      return;
    }
    if (event.type === "ateva.message.delta") {
      sawDelta = true;
      context.stdout.write(event.text);
    }
  };

  const result = await context.runtime.runAgent({
    cwd,
    profile,
    task,
    customTools: [subagentTool],
    onEvent,
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
    ...(parsed.noSession ? { persistSession: false } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY
      ? { apiKey: context.env.ATEVA_AGENT_API_KEY }
      : {}),
  });

  if (parsed.json) {
    context.stdout.write(`${JSON.stringify({ type: "ateva.run.result", result })}\n`);
  } else if (!sawDelta) {
    context.stdout.write(`${result.output}\n`);
  } else {
    context.stdout.write("\n");
  }
  return result.stopReason === "error" || result.stopReason === "aborted" ? 1 : 0;
}

async function runTaskGroup(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  const store = new ExecutionRunStore(context.store.paths.executionRunsFile);
  try {
    store.recoverStale(Date.now() - context.config.harnessWatchdogTimeoutMs * 2);
    if (subcommand === "list") {
      const json = rest.includes("--json");
      if (rest.some((value) => value !== "--json")) throw new UsageError("Usage: ateva-agent task list [--json]");
      const runs = store.list();
      if (json) context.stdout.write(JSON.stringify(runs, null, 2) + "\n");
      else if (runs.length === 0) context.stdout.write("No durable ATEVA task runs found.\n");
      else for (const run of runs) context.stdout.write(`${run.id}  ${run.status.padEnd(11)}  ${run.kind}  ${run.cwd}\n`);
      return 0;
    }
    if (subcommand === "show") {
      if (rest.length !== 1 || !rest[0]) throw new UsageError("Usage: ateva-agent task show <run-id>");
      const run = store.get(rest[0]);
      if (!run) throw new Error(`Unknown ATEVA task run: ${rest[0]}`);
      context.stdout.write(JSON.stringify({ run, events: store.listEvents(run.id) }, null, 2) + "\n");
      return 0;
    }
    if (subcommand === "resume") {
      const runId = rest.find((value) => !value.startsWith("-"));
      const confirmed = rest.includes("--confirm-side-effects");
      const json = rest.includes("--json");
      const known = new Set([runId, "--confirm-side-effects", "--json"]);
      if (!runId || rest.some((value) => !known.has(value))) {
        throw new UsageError("Usage: ateva-agent task resume <run-id> --confirm-side-effects [--json]");
      }
      if (!confirmed) throw new UsageError("Resuming may repeat side effects; pass --confirm-side-effects.");
      const run = store.get(runId);
      if (!run) throw new Error(`Unknown ATEVA task run: ${runId}`);
      if (run.status === "running") throw new Error("Task still has a live heartbeat and cannot be resumed.");
      const request = asRecord(run.request);
      const checkpoint = asRecord(run.checkpoint);
      const agentId = typeof request?.agentId === "string" ? request.agentId : undefined;
      const task = typeof request?.task === "string" ? request.task : undefined;
      const sessionId = typeof checkpoint?.sessionId === "string" ? checkpoint.sessionId : undefined;
      if (!agentId || !task || !sessionId) throw new Error("Task has no resumable AgentHarness checkpoint.");
      const profile = context.registry.require(agentId);
      store.close();
      const result = await context.runtime.runAgent({
        cwd: run.cwd,
        profile,
        task: `Resume the interrupted task from its saved conversation. Re-check external state before repeating mutations. Original objective:\n\n${task}`,
        persistSession: true,
        resumeSessionId: sessionId,
        ...(json ? { onEvent: (event) => context.stdout.write(JSON.stringify(event) + "\n") } : {}),
      });
      if (!json) context.stdout.write(result.output + "\n");
      return result.stopReason === "error" || result.stopReason === "aborted" ? 1 : 0;
    }
    throw new UsageError("Usage: ateva-agent task <list|show|resume>");
  } finally {
    try { store.close(); } catch { /* resume closes before starting the new process */ }
  }
}
async function runWorkflowGroup(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "runs") {
    const parsed = parseWorkflowRunHistoryArguments(rest, false);
    const store = new WorkflowRunStore(context.store.paths.workflowRunsFile);
    try {
      const records = store.list({
        ...(parsed.status ? { status: parsed.status } : {}),
        ...(parsed.workflowName ? { workflowName: parsed.workflowName } : {}),
        ...(parsed.limit ? { limit: parsed.limit } : {}),
      });
      if (parsed.json) {
        context.stdout.write(JSON.stringify(records, null, 2) + "\n");
      } else if (records.length === 0) {
        context.stdout.write("No persisted ATEVA workflow runs found.\n");
      } else {
        for (const record of records) {
          const snapshot = record.snapshot;
          context.stdout.write([
            snapshot.runId,
            snapshot.status.padEnd(10),
            snapshot.workflowName,
            snapshot.startedAt,
            record.cwd,
          ].join("  ") + "\n");
        }
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (subcommand === "show") {
    const parsed = parseWorkflowRunHistoryArguments(rest, true);
    const store = new WorkflowRunStore(context.store.paths.workflowRunsFile);
    try {
      const record = store.get(parsed.runId);
      if (!record) throw new Error(`Unknown ATEVA workflow run: ${parsed.runId}`);
      const events = parsed.events ? store.listEvents(parsed.runId) : undefined;
      if (parsed.json) {
        context.stdout.write(JSON.stringify({ run: record, ...(events ? { events } : {}) }, null, 2) + "\n");
      } else {
        context.stdout.write([
          `Run: ${record.snapshot.runId}`,
          `Workflow: ${record.snapshot.workflowName}`,
          `Status: ${record.snapshot.status}`,
          `Started: ${record.snapshot.startedAt}`,
          `Finished: ${record.snapshot.finishedAt ?? "-"}`,
          `Working directory: ${record.cwd}`,
          `Steps: ${Object.keys(record.snapshot.steps).length}`,
          ...(events ? [`Events: ${events.length}`] : []),
        ].join("\n") + "\n");
      }
      return 0;
    } finally {
      store.close();
    }
  }

  if (subcommand === "resume") {
    const parsed = parseWorkflowResumeArguments(rest);
    const store = new WorkflowRunStore(context.store.paths.workflowRunsFile);
    let stored;
    try {
      stored = store.get(parsed.runId);
    } finally {
      store.close();
    }
    if (!stored) throw new Error(`Unknown ATEVA workflow run: ${parsed.runId}`);
    const result = await context.workflowRunner({
      definition: stored.definition,
      cwd: stored.cwd,
      inputs: stored.inputs,
      registry: context.registry,
      runtime: asRuntimeFactory(context.runtime),
      maxConcurrentAgents: context.config.maxParallelAgents,
      runsFile: context.store.paths.workflowRunsFile,
      resumeRun: stored,
      confirmSideEffects: parsed.confirmSideEffects,
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(context.env.ATEVA_AGENT_API_KEY ? { apiKey: context.env.ATEVA_AGENT_API_KEY } : {}),
      ...(parsed.json ? {
        onEvent: (event: WorkflowEvent) => context.stdout.write(`${JSON.stringify(event)}\n`),
      } : {}),
    });
    printWorkflowResult(result, parsed.json, context);
    return result.status === "succeeded" ? 0 : 1;
  }
  if (subcommand === "list") {
    const parsed = parseWorkflowCommonArguments(rest, false);
    const cwd = resolveWorkspaceCwd(context.cwd, parsed.cwd);
    const records = await discoverWorkflows(
      context.store.paths,
      cwd,
      context.registry,
      context.config.maxWorkflowSteps,
    );
    if (parsed.json) {
      context.stdout.write(
        `${JSON.stringify(
          records.map((record) => ({
            path: record.path,
            ...(record.definition
              ? {
                  name: record.definition.metadata.name,
                  displayName: record.definition.metadata.displayName,
                  version: record.definition.metadata.version,
                  valid: true,
                }
              : { valid: false, error: record.error }),
          })),
          null,
          2,
        )}\n`,
      );
    } else if (records.length === 0) {
      context.stdout.write("No ATEVA Agent workflows found.\n");
    } else {
      for (const record of records) {
        if (record.definition) {
          context.stdout.write(
            `${record.definition.metadata.name}  ${record.definition.metadata.displayName}  ${record.definition.metadata.version}\n`,
          );
        } else {
          context.stdout.write(`${record.path}  invalid\n`);
        }
      }
    }
    return records.some((record) => !record.definition) ? 1 : 0;
  }

  if (subcommand === "validate") {
    const parsed = parseWorkflowCommonArguments(rest, true);
    const cwd = resolveWorkspaceCwd(context.cwd, parsed.cwd);
    const record = await resolveWorkflow(
      parsed.reference,
      context.store.paths,
      cwd,
      context.registry,
      context.config.maxWorkflowSteps,
    );
    if (!record.definition) throw new Error(record.error ?? "Workflow is invalid.");
    if (parsed.json) {
      context.stdout.write(
        `${JSON.stringify({ valid: true, path: record.path, workflow: record.definition.metadata }, null, 2)}\n`,
      );
    } else {
      context.stdout.write(
        `Valid workflow: ${record.definition.metadata.name} ${record.definition.metadata.version}\n`,
      );
    }
    return 0;
  }

  if (subcommand === "run") {
    const parsed = parseWorkflowRunArguments(rest);
    const cwd = resolveWorkspaceCwd(context.cwd, parsed.cwd);
    const record = await resolveWorkflow(
      parsed.reference,
      context.store.paths,
      cwd,
      context.registry,
      context.config.maxWorkflowSteps,
    );
    if (!record.definition) throw new Error(record.error ?? "Workflow is invalid.");
    const inputs = parseWorkflowInputs(record.definition, parsed.inputs);
    const result = await context.workflowRunner({
      definition: record.definition,
      cwd,
      inputs,
      registry: context.registry,
      runtime: asRuntimeFactory(context.runtime),
      maxConcurrentAgents: context.config.maxParallelAgents,
      runsFile: context.store.paths.workflowRunsFile,
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      ...(context.env.ATEVA_AGENT_API_KEY ? { apiKey: context.env.ATEVA_AGENT_API_KEY } : {}),
      ...(parsed.json
        ? {
            onEvent: (event: WorkflowEvent) =>
              context.stdout.write(`${JSON.stringify(event)}\n`),
          }
        : {}),
    });
    printWorkflowResult(result, parsed.json, context);
    return result.status === "succeeded" ? 0 : 1;
  }

  throw new UsageError("Usage: ateva-agent workflow <list|validate|run|resume|runs|show>");
}

async function runSessionGroup(
  args: readonly string[],
  context: CliContext,
): Promise<number> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    context.stdout.write(sessionHelp());
    return 0;
  }

  const sessions = new SessionService(context.store.paths);
  try {
    if (subcommand === "sync") {
      if (rest.length > 0) throw new UsageError("Usage: ateva-agent session sync");
      const result = await sessions.reconcile();
      context.stdout.write(
        "Indexed " + result.indexed + " of " + result.discovered + " ATEVA Agent sessions.\n",
      );
      return 0;
    }

    await sessions.reconcile();
    if (subcommand === "list") {
      const parsed = parseSessionListOptions(rest, context.cwd);
      const records = sessions.list(parsed.filter);
      if (parsed.json) {
        context.stdout.write(JSON.stringify(records, null, 2) + "\n");
        return 0;
      }
      context.stdout.write(formatSessionTable(records));
      return 0;
    }

    if (subcommand === "projects") {
      if (rest.length > 0) throw new UsageError("Usage: ateva-agent session projects");
      const projects = sessions.listProjects();
      if (projects.length === 0) {
        context.stdout.write("No indexed projects.\n");
        return 0;
      }
      context.stdout.write(
        projects.map((project) =>
          [
            project.name,
            String(project.activeSessions),
            String(project.archivedSessions),
            project.root,
            project.id,
          ].join("\t")
        ).join("\n") + "\n",
      );
      return 0;
    }

    if (subcommand === "show") {
      if (rest.length !== 1 || !rest[0]) {
        throw new UsageError("Usage: ateva-agent session show <session-id>");
      }
      context.stdout.write(JSON.stringify(sessions.catalog.require(rest[0]), null, 2) + "\n");
      return 0;
    }

    if (subcommand === "archive" || subcommand === "restore") {
      if (rest.length !== 1 || !rest[0]) {
        throw new UsageError(
          "Usage: ateva-agent session " + subcommand + " <session-id>",
        );
      }
      const record = subcommand === "archive"
        ? sessions.archive(rest[0])
        : sessions.restore(rest[0]);
      context.stdout.write(
        (subcommand === "archive" ? "Archived " : "Restored ") +
          record.id + ": " + record.title + "\n",
      );
      return 0;
    }

    if (subcommand === "rename") {
      const [sessionId, ...titleParts] = rest;
      const title = titleParts.join(" ").trim();
      if (!sessionId || !title) {
        throw new UsageError("Usage: ateva-agent session rename <session-id> <title>");
      }
      const record = sessions.rename(sessionId, title);
      context.stdout.write("Renamed " + record.id + ": " + record.title + "\n");
      return 0;
    }

    if (subcommand === "delete") {
      if (rest.length !== 1 || !rest[0]) {
        throw new UsageError("Usage: ateva-agent session delete <session-id>");
      }
      await sessions.delete(rest[0]);
      context.stdout.write("Deleted session " + rest[0] + ".\n");
      return 0;
    }

    throw new UsageError(
      "Usage: ateva-agent session <list|projects|show|sync|archive|restore|rename|delete>",
    );
  } finally {
    sessions.close();
  }
}

function parseSessionListOptions(
  args: readonly string[],
  cwd: string,
): { json: boolean; filter: SessionListFilter } {
  let json = false;
  const filter: SessionListFilter = { archived: "active" };
  let scopeSelected = false;
  let archiveSelected = false;

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--json") {
      json = true;
      continue;
    }
    if (option === "--archived" || option === "--all") {
      if (archiveSelected) throw new UsageError("Use only one of --archived or --all.");
      archiveSelected = true;
      filter.archived = option === "--archived" ? "archived" : "all";
      continue;
    }
    if (option === "--global") {
      if (scopeSelected) throw new UsageError("Use only one session scope filter.");
      scopeSelected = true;
      filter.scope = "global";
      continue;
    }
    if (option === "--project") {
      if (scopeSelected) throw new UsageError("Use only one session scope filter.");
      const projectPath = args[index + 1];
      if (!projectPath) throw new UsageError("--project requires a path.");
      index += 1;
      scopeSelected = true;
      filter.scope = "project";
      filter.projectId = resolveProjectInfo(resolve(cwd, projectPath)).id;
      continue;
    }
    if (option === "--search") {
      const search = args[index + 1];
      if (!search) throw new UsageError("--search requires text.");
      index += 1;
      filter.search = search;
      continue;
    }
    if (option === "--limit" || option === "-n") {
      const rawLimit = args[index + 1];
      const limit = Number(rawLimit);
      if (!rawLimit || !Number.isInteger(limit) || limit < 1 || limit > 5_000) {
        throw new UsageError("--limit must be an integer from 1 to 5000.");
      }
      index += 1;
      filter.limit = limit;
      continue;
    }
    throw new UsageError("Unknown session list option: " + option);
  }
  return { json, filter };
}

function formatSessionTable(sessions: readonly AtevaSessionRecord[]): string {
  if (sessions.length === 0) return "No sessions found.\n";
  const header = [
    tableCell("State", 9),
    tableCell("Title", 38),
    tableCell("Project", 22),
    tableCell("Updated", 19),
    tableCell("Msgs", 6),
    "Session ID",
  ].join("  ");
  const rows = sessions.map((session) => [
    tableCell(session.archivedAt === undefined ? "active" : "archived", 9),
    tableCell(session.title, 38),
    tableCell(session.scope === "global" ? "No project" : session.projectName ?? "Unknown", 22),
    tableCell(formatSessionDate(session.updatedAt), 19),
    tableCell(String(session.messageCount), 6),
    session.id,
  ].join("  "));
  return [header, "-".repeat(header.length), ...rows].join("\n") + "\n";
}

function tableCell(value: string, width: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  const clipped = normalized.length > width
    ? normalized.slice(0, Math.max(1, width - 1)) + "…"
    : normalized;
  return clipped.padEnd(width);
}

function formatSessionDate(timestamp: number): string {
  return new Date(timestamp).toISOString().replace("T", " ").slice(0, 19);
}

async function runConfigGroup(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === "init") {
    if (rest.length > 0) throw new UsageError(`Unexpected option: ${rest[0]}`);
    const config = await context.store.initialize();
    context.stdout.write(`Initialized ATEVA Agent configuration: ${context.store.paths.configFile}\n`);
    context.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    return 0;
  }
  if (subcommand === "show") {
    if (rest.length > 0) throw new UsageError(`Unexpected option: ${rest[0]}`);
    context.stdout.write(
      `${JSON.stringify(
        {
          product: BRAND.productName,
          home: context.store.paths.home,
          configFile: context.store.paths.configFile,
          settings: context.config,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (subcommand === "set") {
    if (rest.length !== 2) throw new UsageError("Usage: ateva-agent config set <key> <value>");
    const [key, rawValue] = rest;
    if (!key || rawValue === undefined) throw new UsageError("Usage: ateva-agent config set <key> <value>");
    const config = updateConfigValue(context.config, key, rawValue, context.registry);
    await context.store.save(config);
    context.config = config;
    context.stdout.write(`Updated ATEVA Agent setting ${key}.\n`);
    return 0;
  }
  throw new UsageError("Usage: ateva-agent config <init|show|set>");
}

async function runUpdateCommand(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand !== "check" && subcommand !== "install") {
    throw new UsageError("Usage: ateva-agent update <check|install> [--yes] [--json]");
  }
  let yes = false;
  let json = false;
  for (const option of rest) {
    if (option === "--yes") yes = true;
    else if (option === "--json") json = true;
    else throw new UsageError(`Unknown option: ${option}`);
  }
  if (subcommand === "check" && yes) throw new UsageError("--yes is only valid with update install.");
  if (subcommand === "install" && !yes) {
    throw new UsageError("Update installation changes the installed release. Re-run with --yes to confirm.");
  }
  const updater = new AtevaUpdateService({ env: context.env });
  const check = await updater.check();
  if (subcommand === "install" && check.updateAvailable) await updater.install(check);
  if (json) context.stdout.write(JSON.stringify(check, null, 2) + "\n");
  else if (!check.updateAvailable) context.stdout.write(`ATEVA Agent ${check.currentVersion} is current.\n`);
  else if (subcommand === "install") context.stdout.write(`Updated ATEVA Agent to ${check.latestVersion}; the new version is active on the next invocation.\n`);
  else context.stdout.write(`ATEVA Agent ${check.latestVersion} is available (current ${check.currentVersion}).\n`);
  return 0;
}
async function runAcpCommand(
  args: readonly string[],
  context: CliContext,
  acpRunner: typeof runAcpStdio = runAcpStdio,
): Promise<number> {
  const parsed = parseAgentRunArguments(args);
  if (parsed.help) {
    context.stdout.write(acpHelp());
    return 0;
  }
  if (parsed.json) throw new UsageError("ACP owns stdout framing; --json is not supported.");
  if (parsed.prompt.length > 0) throw new UsageError("ACP does not accept a prompt argument.");
  if (parsed.cwd) throw new UsageError("ACP clients provide an absolute cwd in session/new; -C is not supported.");
  if (parsed.global) {
    throw new UsageError("ACP clients provide session cwd; --global is not supported.");
  }
  if (!context.runtime.createSession) {
    throw new Error("ACP sessions are unavailable with the configured ATEVA Agent runtime.");
  }
  const profile = context.registry.require(parsed.agentId ?? context.config.defaultAgent);
  const createSession = context.runtime.createSession;
  await acpRunner({
    runtime: {
      createSession: (options) => createSession.call(context.runtime, options),
    },
    profile,
    stderr: context.stderr,
    ...(parsed.provider ? { provider: parsed.provider } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.thinkingLevel ? { thinkingLevel: parsed.thinkingLevel } : {}),
    ...(parsed.noSession ? { persistSession: false } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY ? { apiKey: context.env.ATEVA_AGENT_API_KEY } : {}),
  });
  return 0;
}

async function runLspCommand(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    context.stdout.write(lspHelp(context.store.paths.lspFile));
    return 0;
  }
  if (subcommand === "config") {
    if (rest.length > 0) throw new UsageError("Usage: ateva-agent lsp config");
    context.stdout.write(`${context.store.paths.lspFile}\n`);
    return 0;
  }

  const parsed = parseLspArguments(rest);
  const cwd = resolveWorkspaceCwd(context.cwd, parsed.cwd);
  const manager = new LspClientManager({
    cwd,
    configFile: context.store.paths.lspFile,
    env: context.env,
  });
  try {
    if (subcommand === "list") {
      if (parsed.path || parsed.line !== undefined || parsed.character !== undefined || parsed.server) {
        throw new UsageError("Usage: ateva-agent lsp list [--json] [-C <path>]");
      }
      const servers = await manager.listServers();
      if (parsed.json) context.stdout.write(`${JSON.stringify(servers, null, 2)}\n`);
      else {
        for (const server of servers) {
          context.stdout.write(
            `${server.id}  ${server.command} ${server.args.join(" ")}  ${server.extensions.join(", ")}\n`,
          );
        }
      }
      return 0;
    }

    const operations: readonly LspOperation[] = ["diagnostics", "definition", "references", "hover"];
    if (!operations.includes(subcommand as LspOperation)) {
      throw new UsageError("Usage: ateva-agent lsp <list|config|diagnostics|definition|references|hover>");
    }
    if (!parsed.path) throw new UsageError(`Usage: ateva-agent lsp ${subcommand} <file> [options]`);
    const result = await manager.query({
      operation: subcommand as LspOperation,
      path: parsed.path,
      ...(parsed.line !== undefined ? { line: parsed.line } : {}),
      ...(parsed.character !== undefined ? { character: parsed.character } : {}),
      ...(parsed.server ? { server: parsed.server } : {}),
    });
    context.stdout.write(`${JSON.stringify(parsed.json ? result : result.result, null, 2)}\n`);
    return 0;
  } finally {
    await manager.dispose();
  }
}

interface LspArguments {
  path?: string;
  cwd?: string;
  server?: string;
  line?: number;
  character?: number;
  json: boolean;
}

function parseLspArguments(args: readonly string[]): LspArguments {
  const parsed: LspArguments = { json: false };
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--json") parsed.json = true;
    else if (value === "--cwd" || value === "-C") parsed.cwd = requireOptionValue(args, ++index, value);
    else if (value === "--server") parsed.server = requireOptionValue(args, ++index, value);
    else if (value === "--line") parsed.line = parsePositiveInteger(requireOptionValue(args, ++index, value), value);
    else if (value === "--character") parsed.character = parsePositiveInteger(requireOptionValue(args, ++index, value), value);
    else if (value?.startsWith("-")) throw new UsageError(`Unknown option: ${value}`);
    else if (value && !parsed.path) parsed.path = value;
    else if (value) throw new UsageError(`Unexpected argument: ${value}`);
  }
  return parsed;
}

function parsePositiveInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new UsageError(`${option} must be a positive integer.`);
  return parsed;
}
async function runDoctorCommand(args: readonly string[], context: CliContext): Promise<number> {
  const json = parseOnlyJsonOption(args);
  const report = await context.doctor(context.store, context.registry);
  if (json) {
    context.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    context.stdout.write("ATEVA Agent diagnostics\n");
    for (const check of report.checks) {
      const marker = check.status === "ok" ? "OK" : check.status === "warning" ? "WARN" : "FAIL";
      context.stdout.write(`[${marker}] ${check.name}: ${check.message}\n`);
    }
  }
  return doctorExitCode(report);
}

function createSubagentInvoker(
  context: CliContext,
  workspaceCwd: string,
  modelSelection: { provider?: string; model?: string } = {},
  parentProfile: AgentProfile,
): SubagentInvoker {
  return new RuntimeSubagentInvoker({
    cwd: workspaceCwd,
    registry: context.registry,
    runtime: context.runtime,
    parentProfile,
    ...(modelSelection.provider ? { provider: modelSelection.provider } : {}),
    ...(modelSelection.model ? { model: modelSelection.model } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY
      ? { apiKey: context.env.ATEVA_AGENT_API_KEY }
      : {}),
  });
}

function asRuntimeFactory(runtime: CliRuntime): Pick<AtevaRuntimeFactory, "runAgent"> {
  return runtime;
}

interface AgentRunArguments {
  agentId?: string;
  cwd?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  noSession: boolean;
  global: boolean;
  json: boolean;
  help: boolean;
  prompt: string[];
}

function parseAgentRunArguments(args: readonly string[]): AgentRunArguments {
  const parsed: AgentRunArguments = {
    noSession: false,
    global: false,
    json: false,
    help: false,
    prompt: [],
  };
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === undefined) continue;
    if (positionalOnly) {
      parsed.prompt.push(value);
      continue;
    }
    if (value === "--") {
      positionalOnly = true;
    } else if (value === "--help" || value === "-h") {
      parsed.help = true;
    } else if (value === "--json") {
      parsed.json = true;
    } else if (value === "--no-session") {
      parsed.noSession = true;
    } else if (value === "--global") {
      parsed.global = true;
    } else if (value === "--agent" || value === "-a") {
      parsed.agentId = requireOptionValue(args, ++index, value);
    } else if (value === "--cwd" || value === "-C") {
      parsed.cwd = requireOptionValue(args, ++index, value);
    } else if (value === "--provider") {
      parsed.provider = requireOptionValue(args, ++index, value);
    } else if (value === "--model") {
      parsed.model = requireOptionValue(args, ++index, value);
    } else if (value === "--thinking") {
      parsed.thinkingLevel = parseThinkingLevel(requireOptionValue(args, ++index, value));
    } else if (value.startsWith("-")) {
      throw new UsageError(`Unknown option: ${value}`);
    } else {
      parsed.prompt.push(value);
    }
  }
  if (parsed.global && parsed.cwd) {
    throw new UsageError("--global cannot be combined with --cwd.");
  }
  return parsed;
}

interface WorkflowCommonArguments {
  reference: string;
  cwd?: string;
  json: boolean;
}

function parseWorkflowCommonArguments(
  args: readonly string[],
  requiresReference: boolean,
): WorkflowCommonArguments {
  let reference = "";
  let cwd: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--json") json = true;
    else if (value === "--cwd" || value === "-C") cwd = requireOptionValue(args, ++index, value);
    else if (value?.startsWith("-")) throw new UsageError(`Unknown option: ${value}`);
    else if (value && !reference) reference = value;
    else if (value) throw new UsageError(`Unexpected argument: ${value}`);
  }
  if (requiresReference && !reference) {
    throw new UsageError("A workflow name or file is required.");
  }
  return { reference, ...(cwd ? { cwd } : {}), json };
}

interface WorkflowRunArguments extends WorkflowCommonArguments {
  inputs: string[];
  provider?: string;
  model?: string;
}

function parseWorkflowRunArguments(args: readonly string[]): WorkflowRunArguments {
  const inputs: string[] = [];
  const common: string[] = [];
  let provider: string | undefined;
  let model: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--input" || value === "-i") {
      inputs.push(requireOptionValue(args, ++index, value));
    } else if (value === "--provider") {
      provider = requireOptionValue(args, ++index, value);
    } else if (value === "--model") {
      model = requireOptionValue(args, ++index, value);
    } else if (value !== undefined) {
      common.push(value);
    }
  }
  return {
    ...parseWorkflowCommonArguments(common, true),
    inputs,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
}

interface WorkflowResumeArguments {
  runId: string;
  confirmSideEffects: boolean;
  provider?: string;
  model?: string;
  json: boolean;
}

function parseWorkflowResumeArguments(args: readonly string[]): WorkflowResumeArguments {
  let runId = "";
  let confirmSideEffects = false;
  let provider: string | undefined;
  let model: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--confirm-side-effects") confirmSideEffects = true;
    else if (value === "--json") json = true;
    else if (value === "--provider") provider = requireOptionValue(args, ++index, value);
    else if (value === "--model") model = requireOptionValue(args, ++index, value);
    else if (value?.startsWith("-")) throw new UsageError(`Unknown option: ${value}`);
    else if (value && !runId) runId = value;
    else if (value) throw new UsageError(`Unexpected argument: ${value}`);
  }
  if (!runId) throw new UsageError("Usage: ateva-agent workflow resume <run-id> --confirm-side-effects");
  return {
    runId,
    confirmSideEffects,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    json,
  };
}
interface WorkflowRunHistoryArguments {
  runId: string;
  status?: StoredWorkflowRunStatus;
  workflowName?: string;
  limit?: number;
  events: boolean;
  json: boolean;
}

function parseWorkflowRunHistoryArguments(
  args: readonly string[],
  requiresRunId: boolean,
): WorkflowRunHistoryArguments {
  let runId = "";
  let status: StoredWorkflowRunStatus | undefined;
  let workflowName: string | undefined;
  let limit: number | undefined;
  let events = false;
  let json = false;
  const statuses = new Set<StoredWorkflowRunStatus>([
    "running", "succeeded", "partial", "failed", "cancelled", "timed_out",
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--json") json = true;
    else if (value === "--events") events = true;
    else if (value === "--status") {
      const candidate = requireOptionValue(args, ++index, value) as StoredWorkflowRunStatus;
      if (!statuses.has(candidate)) throw new UsageError(`Invalid workflow run status: ${candidate}`);
      status = candidate;
    } else if (value === "--workflow") {
      workflowName = requireOptionValue(args, ++index, value);
    } else if (value === "--limit") {
      const candidate = Number(requireOptionValue(args, ++index, value));
      if (!Number.isInteger(candidate) || candidate < 1 || candidate > 1_000) {
        throw new UsageError("--limit must be an integer between 1 and 1000.");
      }
      limit = candidate;
    } else if (value?.startsWith("-")) {
      throw new UsageError(`Unknown option: ${value}`);
    } else if (value && !runId) runId = value;
    else if (value) throw new UsageError(`Unexpected argument: ${value}`);
  }
  if (requiresRunId && !runId) throw new UsageError("A workflow run id is required.");
  if (!requiresRunId && runId) throw new UsageError(`Unexpected argument: ${runId}`);
  if (!requiresRunId && events) throw new UsageError("--events is only valid with workflow show.");
  return {
    runId,
    ...(status ? { status } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(limit ? { limit } : {}),
    events,
    json,
  };
}

function parseOnlyJsonOption(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === "--json") return true;
  throw new UsageError(`Unknown option: ${args[0] ?? ""}`);
}

function requireOptionValue(args: readonly string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) throw new UsageError(`${option} requires a value.`);
  return value;
}

function parseThinkingLevel(value: string): ThinkingLevel {
  const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (!levels.includes(value as ThinkingLevel)) {
    throw new UsageError(`Invalid thinking level: ${value}`);
  }
  return value as ThinkingLevel;
}

function resolveWorkspaceCwd(base: string, requested: string | undefined): string {
  return requested ? resolve(base, requested) : base;
}

function printWorkflowResult(result: WorkflowRunResult, json: boolean, context: CliContext): void {
  if (json) {
    context.stdout.write(`${JSON.stringify({ type: "ateva.workflow.result", result })}\n`);
    return;
  }
  if (result.output) {
    context.stdout.write(
      `${typeof result.output.value === "string" ? result.output.value : JSON.stringify(result.output.value, null, 2)}\n`,
    );
  } else {
    context.stdout.write(`Workflow ${result.workflowName}: ${result.status}\n`);
  }
}

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  process.stdin.setEncoding("utf8");
  let content = "";
  for await (const chunk of process.stdin) content += chunk;
  return content;
}

export function sanitizeUserFacingError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, BRAND.productName);
}

function baseHelpText(): string {
  return `${BRAND.productName} — enterprise coding agent\n\nUsage:\n  ${BRAND.cliName} <command> [options]\n\nCommands:\n  chat                         Start the native interactive TUI\n  run [prompt]                 Run one coding-agent task\n  agent list                   List available agent profiles\n  agent run <id> [prompt]      Run a named agent profile\n  task list                    List durable long-running task journals\n  task show <run-id>           Inspect one durable task journal\n  task resume <run-id>         Resume an interrupted Harness task\n  workflow list                List available workflows\n  workflow validate <name>     Validate a workflow definition\n  workflow run <name>          Run a workflow\n  config init                  Initialize local configuration\n  config show                  Show effective configuration\n  config set <key> <value>     Update one validated setting\n  model list [--all]           List models declared in models.json\n  acp                          Serve Agent Client Protocol v1 over stdio\n  lsp list                     List configured language servers\n  lsp diagnostics <file>       Query a language server\n  doctor                       Check local prerequisites\n  update check                 Check for a product update\n  update install               Install an available update with --yes\n  help                         Show this help\n\nGlobal options:\n  -h, --help                   Show help\n  -v, --version                Show version\n\nRun/chat options:\n  -a, --agent <id>             Initial agent profile\n  -C, --cwd <path>             Working directory\n  --provider <id>              Model provider\n  --model <provider/model>     Model reference\n  --thinking <level>           off|minimal|low|medium|high|xhigh|max\n  --no-session                 Do not persist the session\n  --json                       Emit ATEVA Agent JSON events (run only)\n\nEnvironment:\n  ATEVA_AGENT_HOME              Override the ATEVA Agent data directory\n  ATEVA_AGENT_API_KEY           Runtime key for the selected provider\n  ATEVA_UPDATE_MANIFEST_URL     Internal GitLab release manifest URL\n  ATEVA_UPDATE_TOKEN            Optional GitLab read token\n`;
}

export function helpText(): string {
  return baseHelpText()
    .replace(
      "  -C, --cwd <path>             Working directory",
      "  -C, --cwd <path>             Working directory\n" +
        "  --global                     Start without a project",
    )
    .replace(
      "  task list                    List durable long-running task journals\n  task show <run-id>           Inspect one durable task journal\n  task resume <run-id>         Resume an interrupted Harness task\n  workflow list                List available workflows",
      "  session list                 List all conversations across projects\n" +
        "  session --help               Show archive, restore, rename, and delete commands\n" +
        "  task list                    List durable long-running task journals\n  task show <run-id>           Inspect one durable task journal\n  task resume <run-id>         Resume an interrupted Harness task\n  review --repo <url> --<rule> Review a Git or SVN repository\n  review validate <spec.md>    Validate a code ReviewSpec\n  review plan <spec.md>        Preview semantic units without a model\n  review run <spec.md>         Review a Git diff and enforce its gate\n  workflow list                List available workflows\n" +
        "  workflow runs               List persisted workflow runs\n" +
        "  workflow show <run-id>       Inspect one persisted workflow run\n" +
        "  workflow resume <run-id>     Resume from durable checkpoints",
    );
}

function sessionHelp(): string {
  return [
    "Usage: ateva-agent session <command> [options]",
    "",
    "Commands:",
    "  list                         List all active sessions across projects",
    "  projects                     List indexed projects and session counts",
    "  show <id>                    Show one session record",
    "  sync                         Rebuild the catalog from Pi JSONL sessions",
    "  archive <id>                 Move a session to the archive",
    "  restore <id>                 Restore an archived session",
    "  rename <id> <title>          Rename a session and its Pi transcript",
    "  delete <id>                  Delete a managed session transcript",
    "",
    "List options:",
    "  --archived                   Show archived sessions only",
    "  --all                        Show active and archived sessions",
    "  --global                     Show sessions without a project",
    "  --project <path>              Filter by project root",
    "  --search <text>               Search title, preview, project, and cwd",
    "  -n, --limit <count>           Limit results (1-5000)",
    "  --json                       Emit JSON",
    "",
  ].join("\n");
}

function acpHelp(): string {
  return `Usage: ${BRAND.cliName} acp [options]\n\nServes ACP v1 over stdin/stdout. Protocol messages are newline-delimited JSON-RPC.\n\nOptions:\n  -a, --agent <id>             Agent profile\n  --provider <id>              Model provider\n  --model <provider/model>     Model reference\n  --thinking <level>           Thinking level\n  --no-session                 Do not persist sessions\n`;
}

function lspHelp(configFile: string): string {
  return `Usage: ${BRAND.cliName} lsp <command> [options]\n\nCommands:\n  list                         List configured servers\n  config                       Print the user-level lsp.json path\n  diagnostics <file>           Publish diagnostics\n  definition <file>            Find symbol definition\n  references <file>            Find symbol references\n  hover <file>                 Query symbol hover/type information\n\nQuery options:\n  --line <n>                   1-based line number\n  --character <n>              1-based character position\n  --server <id>                Force a configured server\n  -C, --cwd <path>             Workspace directory\n  --json                       Include query metadata\n\nConfiguration: ${configFile}\n`;
}
function agentRunHelp(): string {
  return `Usage: ${BRAND.cliName} run [options] <prompt>\n       ${BRAND.cliName} agent run <agent-id> [options] <prompt>\n\nWorkspace options:\n  -C, --cwd <path>             Work inside a project directory\n  --global                     Start without a project\n`;
}

function chatHelp(): string {
  return `Usage: ${BRAND.cliName} chat [options]\n\nOptions:\n  -a, --agent <id>             Initial agent profile\n  -C, --cwd <path>             Work inside a project directory\n  --global                     Start without a project\n  --provider <id>              Model provider\n  --model <provider/model>     Model reference\n  --thinking <level>           off|minimal|low|medium|high|xhigh|max\n  --no-session                 Do not persist this conversation\n`;
}

async function runModelGroup(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand !== "list") throw new UsageError("Usage: ateva-agent model list [--all] [--json]");
  let includeAll = false;
  let json = false;
  for (const option of rest) {
    if (option === "--all") includeAll = true;
    else if (option === "--json") json = true;
    else throw new UsageError(`Unknown option: ${option}`);
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: context.store.paths.credentialsFile,
    modelsPath: context.store.paths.modelsFile,
    allowModelNetwork: false,
  });
  const loadError = modelRuntime.getError();
  if (loadError) {
    context.stderr.write(
      `[${BRAND.productName}] models.json error:\n${sanitizeUserFacingError(loadError)}\n`,
    );
  }
  const models = [
    ...(includeAll ? modelRuntime.getModels() : await modelRuntime.getAvailable()),
  ].sort((left, right) =>
    `${left.provider}/${left.id}`.localeCompare(`${right.provider}/${right.id}`),
  );
  const records = models.map((model) => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
  }));
  if (json) {
    context.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
  } else if (records.length === 0) {
    context.stdout.write(
      includeAll
        ? "No models are declared in models.json.\n"
        : "No configured models have usable credentials. Check models.json or use 'model list --all'.\n",
    );
  } else {
    for (const model of records) {
      context.stdout.write(`${model.provider}/${model.id} — ${model.name}\n`);
    }
  }
  return 0;
}

function updateConfigValue(
  current: AtevaConfig,
  key: string,
  rawValue: string,
  registry: AgentRegistry,
): AtevaConfig {
  const candidate: Record<string, unknown> = { ...current };
  if (key === "provider" || key === "model") {
    if (rawValue === "null") delete candidate[key];
    else if (rawValue.trim()) candidate[key] = rawValue.trim();
    else throw new UsageError(`${key} must be non-empty or null.`);
  } else if (key === "thinkingLevel") {
    candidate[key] = parseThinkingLevel(rawValue);
  } else if (key === "defaultAgent") {
    registry.require(rawValue);
    candidate[key] = rawValue;
  } else if (
    key === "maxParallelAgents" ||
    key === "maxWorkflowSteps" ||
    key === "toolOutputCompressionThresholdBytes" ||
    key === "toolOutputCompressionTargetBytes" ||
    key === "mcpProxyTimeoutMs" ||
    key === "harnessMaxTurns" ||
    key === "harnessMaxToolCalls" ||
    key === "harnessMaxRepeatedToolCalls" ||
    key === "harnessMaxNoProgressTurns" ||
    key === "harnessHeartbeatIntervalMs" ||
    key === "harnessWatchdogTimeoutMs" ||
    key === "harnessMaxDurationMs"
  ) {
    candidate[key] = Number(rawValue);
  } else if (
    key === "sessionPersistence" ||
    key === "automaticCodeVerification" ||
    key === "allowProjectAgents" ||
    key === "toolOutputCompression" ||
    key === "mcpProxyEnabled"
  ) {
    if (rawValue !== "true" && rawValue !== "false") {
      throw new UsageError(`${key} must be true or false.`);
    }
    candidate[key] = rawValue === "true";
  } else if (
    key === "contextToolsMode" ||
    key === "shellCommandPolicy" ||
    key === "shellAskNonInteractive" ||
    key === "sandboxMode"
  ) {
    candidate[key] = rawValue;
  } else if (key === "sandboxImage") {
    candidate[key] = rawValue;
  } else if (key === "telemetry") {
    if (rawValue !== "false") throw new UsageError("telemetry is fixed to false in ATEVA Agent.");
    candidate[key] = false;
  } else {
    throw new UsageError(`Unknown ATEVA Agent setting: ${key}`);
  }
  return parseConfig(candidate);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

class UsageError extends Error {}
