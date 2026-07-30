import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import {
  AgentHarness,
  InMemorySessionRepo,
  formatSkillsForSystemPrompt,
  type AgentHarnessEvent,
  type AgentTool,
  type Skill as HarnessSkill,
  JsonlSessionStorage,
  Session,
  loadJsonlSessionMetadata,
  uuidv7,
} from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  DefaultResourceLoader,
  ModelRuntime,
  resolveCliModel,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import type { AtevaConfig } from "../config/types.js";
import { BRAND } from "../brand.js";
import { ConfigStore } from "../config/store.js";
import { loadToolPolicy, type ToolPolicyEvaluation } from "../policy/engine.js";
import { createContainerBashOperations } from "../sandbox/container.js";
import { SessionService } from "../session/service.js";
import { LspClientManager } from "../lsp/manager.js";
import { createLspTool } from "../lsp/tool.js";
import { activateBundledWindowsTools } from "../runtime/bundled-tools.js";
import { formatControlledProjectRules, loadControlledProjectRules } from "../runtime/context-policy.js";
import { createAtevaContextTools, mapContextToolNames } from "../runtime/context-tools.js";
import { McpProxyManager } from "../runtime/mcp-proxy.js";
import { createAtevaResourcePolicy } from "../runtime/resource-policy.js";
import {
  AutomaticCodeVerificationTracker,
  supportsAutomaticCodeVerification,
} from "../runtime/automatic-code-verification.js";
import {
  ToolOutputReductionController,
  toolOutputReductionPolicyFromConfig,
} from "../runtime/tool-output-reduction.js";
import type { AtevaPromptResult, RunAgentOptions } from "../runtime/types.js";
import { AgentLoopGuard, type LoopGuardTrip } from "./loop-guard.js";
import { ExecutionRunStore } from "./run-store.js";
import { AtevaHarnessSupervisor, HarnessSupervisorError } from "./supervisor.js";

const BUILTIN_FACTORIES: Record<string, (cwd: string, operations?: ReturnType<typeof createContainerBashOperations>) => AgentTool> = {
  read: (cwd) => createReadTool(cwd),
  bash: (cwd, operations) => createBashTool(cwd, operations ? { operations } : undefined),
  edit: (cwd) => createEditTool(cwd),
  write: (cwd) => createWriteTool(cwd),
  grep: (cwd) => createGrepTool(cwd),
  find: (cwd) => createFindTool(cwd),
  ls: (cwd) => createLsTool(cwd),
};

/** Independent non-interactive execution path built on pi-agent-core AgentHarness. */
export async function runWithPiHarness(
  options: RunAgentOptions,
  configStore = new ConfigStore(),
): Promise<AtevaPromptResult> {
  activateBundledWindowsTools();
  await configStore.ensureDirectories();
  const config = await configStore.load();
  const paths = configStore.paths;
  const isolated = options.resourcePolicyMode === "isolated";
  const automaticVerification =
    !isolated && config.automaticCodeVerification &&
      supportsAutomaticCodeVerification(options.profile)
      ? new AutomaticCodeVerificationTracker()
      : undefined;
  const modelRuntime = await ModelRuntime.create({
    authPath: paths.credentialsFile,
    modelsPath: paths.modelsFile,
    allowModelNetwork: false,
  });
  const selected = resolveHarnessModel(options, config, modelRuntime);
  if (!selected.model) {
    throw new Error("No LLM model is configured. Set a provider API key and pass --model provider/model.");
  }
  const model = selected.model;
  if (options.apiKey) {
    await modelRuntime.setRuntimeApiKey(model.provider, options.apiKey);
  }

  const settingsManager = SettingsManager.inMemory({
    defaultProjectTrust: "never",
    enableInstallTelemetry: false,
    enableAnalytics: false,
    sessionDir: paths.sessionsDir,
  }, { projectTrusted: false });
  const projectRules = isolated
    ? []
    : await loadControlledProjectRules(
        options.contextRoot ?? options.cwd,
        options.profile.contextPolicy?.projectRules,
      );
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: paths.runtimeDir,
    settingsManager,
    ...createAtevaResourcePolicy({
      cwd: options.cwd,
      contextRoot: options.contextRoot ?? options.cwd,
      runtimeDir: paths.runtimeDir,
      ...(options.resourcePolicyMode ? { mode: options.resourcePolicyMode } : {}),
    }),
    systemPrompt: [
      options.profile.systemPrompt,
      `You are running as the ${options.profile.displayName} profile inside ${BRAND.productName}. Identify the product only as ${BRAND.productName}. Use only the tools available in this session.`,
      formatControlledProjectRules(projectRules),
    ].filter(Boolean).join("\n\n"),
  });
  await resourceLoader.reload();
  const resources = await harnessResources(resourceLoader);
  const agentsContext = resourceLoader.getAgentsFiles().agentsFiles
    .map((file) => `<agents_md path=${JSON.stringify(file.path)}>\n${file.content}\n</agents_md>`)
    .join("\n\n");
  const systemPrompt = [
    resourceLoader.getSystemPrompt(),
    agentsContext,
    formatSkillsForSystemPrompt(resources.skills ?? []),
  ].filter(Boolean).join("\n\n");

  const lspManager = options.profile.tools.includes("lsp")
    ? new LspClientManager({ cwd: options.cwd, configFile: paths.lspFile })
    : undefined;
  const reductionPolicy = toolOutputReductionPolicyFromConfig(config);
  const shellOperations = config.sandboxMode === "host"
    ? undefined
    : createContainerBashOperations({
        mode: config.sandboxMode,
        image: config.sandboxImage,
        workspace: options.contextRoot ?? options.cwd,
      });
  const tools = Object.entries(BUILTIN_FACTORIES)
    .filter(([name]) => options.profile.tools.includes(name))
    .map(([name, factory]) => factory(options.cwd, name === "bash" ? shellOperations : undefined));
  const customTools: ToolDefinition[] = [
    ...(isolated || config.contextToolsMode === "off" ? [] : createAtevaContextTools({
      cwd: options.cwd,
      artifactsDir: paths.artifactsDir,
      policy: reductionPolicy,
      ...(shellOperations ? { shellOperations } : {}),
    })),
    ...(lspManager ? [createLspTool(lspManager)] : []),
    ...(options.customTools ?? []),
  ];
  const mcpProxy = !isolated && config.mcpProxyEnabled
    ? new McpProxyManager({
        configFile: paths.mcpFile,
        cwd: options.cwd,
        timeoutMs: config.mcpProxyTimeoutMs,
        artifactsDir: paths.artifactsDir,
        reductionPolicy,
      })
    : undefined;
  if (mcpProxy) customTools.push(mcpProxy.createTool());
  const allTools = [...tools, ...customTools.map(asAgentTool)];
  assertUniqueToolNames(allTools);
  const requestedToolNames = isolated
    ? [...options.profile.tools]
    : mapContextToolNames(options.profile.tools, config.contextToolsMode);
  const activeNames = requestedToolNames
    .filter((name) => allTools.some((tool) => tool.name === name));
  if (mcpProxy) activeNames.push("ateva_mcp_proxy");

  const env = new NodeExecutionEnv({ cwd: options.cwd });
  const persistSession = options.persistSession ?? config.sessionPersistence;
  const session = await createHarnessSession({
    env,
    sessionsRoot: paths.sessionsDir,
    cwd: options.cwd,
    agentId: options.profile.id,
    persistSession,
    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
  });
  const metadata = await session.getMetadata();
  const sessionService = persistSession ? new SessionService(paths) : undefined;
  const harness = new AgentHarness({
    env,
    session,
    models: modelRuntime,
    model,
    thinkingLevel: selected.thinkingLevel,
    tools: allTools,
    activeToolNames: [...new Set(activeNames)],
    resources,
    systemPrompt,
    streamOptions: {
      timeoutMs: Math.min(config.harnessWatchdogTimeoutMs, 10 * 60_000),
      maxRetries: 3,
      maxRetryDelayMs: 30_000,
    },
  });
  const policy = await loadToolPolicy(paths.policyFile, {
    legacyShellDecision: config.shellCommandPolicy,
  });
  harness.on("tool_call", (event) => {
    const command = shellCommand(event.toolName, event.input);
    const evaluation = command === undefined
      ? policy.evaluate({ toolName: event.toolName, input: event.input })
      : policy.evaluateShellCommand(event.toolName, command, event.input).blocking?.evaluation
        ?? policy.evaluate({ toolName: event.toolName, command, input: event.input });
    const reason = nonInteractiveBlockReason(evaluation, config);
    return reason ? { block: true, reason } : undefined;
  });
  const reductionController = new ToolOutputReductionController({
    policy: reductionPolicy,
    artifactsDir: paths.artifactsDir,
  });
  harness.on("tool_result", async (event) => {
    automaticVerification?.observeToolResult(event);
    const patch = await reductionController.handle(event as Parameters<ToolOutputReductionController["handle"]>[0]);
    return patch ? { content: patch.content } : undefined;
  });

  const loopGuard = new AgentLoopGuard({
    maxTurns: config.harnessMaxTurns,
    maxToolCalls: config.harnessMaxToolCalls,
    maxRepeatedToolCalls: config.harnessMaxRepeatedToolCalls,
    maxNoProgressTurns: config.harnessMaxNoProgressTurns,
  });
  let guardTrip: LoopGuardTrip | undefined;
  const throwIfGuarded = (): void => {
    const trip = guardTrip;
    if (trip) throw new HarnessSupervisorError("guarded", trip.message);
  };
  const store = new ExecutionRunStore(paths.executionRunsFile);
  const supervisor = new AtevaHarnessSupervisor(store);
  supervisor.recoverInterrupted(config.harnessWatchdogTimeoutMs * 2);

  try {
    const supervised = await supervisor.run({
      kind: "agent",
      cwd: options.cwd,
      request: { agentId: options.profile.id, task: options.task },
      policy: {
        heartbeatIntervalMs: config.harnessHeartbeatIntervalMs,
        watchdogTimeoutMs: config.harnessWatchdogTimeoutMs,
        maxDurationMs: Math.min(options.timeoutMs ?? config.harnessMaxDurationMs, config.harnessMaxDurationMs),
      },
      ...(options.signal ? { signal: options.signal } : {}),
      execute: async (context) => {
        const abortHarness = (): void => { void harness.abort().catch(() => undefined); };
        context.signal.addEventListener("abort", abortHarness, { once: true });
        const unsubscribe = harness.subscribe(async (event) => {
          context.activity(event.type, journalEvent(event));
          if (event.type === "save_point") {
            context.checkpoint({
              sessionId: metadata.id,
              ...("path" in metadata && typeof metadata.path === "string" ? { sessionPath: metadata.path } : {}),
              turns: loopGuard.turns,
              toolCalls: loopGuard.toolCalls,
            });
          }
          if (event.type === "tool_execution_start") {
            guardTrip = loopGuard.observeToolCall({ toolName: event.toolName, input: event.args });
          } else if (event.type === "turn_end") {
            guardTrip = loopGuard.observeTurnEnd();
          }
          forwardHarnessEvent(event, metadata.id, options);
          if (guardTrip) void harness.abort();
        });
        emit(options, {
          type: "ateva.session.started",
          sessionId: metadata.id,
          agentId: options.profile.id,
          model: `${model.provider}/${model.id}`,
        });
        try {
          let assistant = await harness.prompt(options.task);
          throwIfGuarded();
          if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
            throw new Error(assistant.errorMessage ?? `Agent stopped with reason: ${assistant.stopReason}.`);
          }
          const verificationPrompt = automaticVerification?.takeVerificationPrompt();
          if (verificationPrompt) {
            emit(options, {
              type: "ateva.session.notice",
              sessionId: metadata.id,
              message: "Automatic code verification started after file changes were detected.",
            });
            assistant = await harness.prompt(verificationPrompt);
            throwIfGuarded();
            if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
              throw new Error(
                assistant.errorMessage ?? `Automatic verification stopped with reason: ${assistant.stopReason}.`,
              );
            }
          }
          const output = assistant.content
            .filter((part): part is { type: "text"; text: string } => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          const result: AtevaPromptResult = {
            sessionId: metadata.id,
            agentId: options.profile.id,
            output,
            provider: assistant.provider,
            model: assistant.model,
            stopReason: assistant.stopReason,
          };
          emit(options, { type: "ateva.session.completed", sessionId: metadata.id, output });
          return result;
        } finally {
          unsubscribe();
          context.signal.removeEventListener("abort", abortHarness);
        }
      },
    });
    if (sessionService) {
      await sessionService.reconcile();
      if (sessionService.catalog.get(metadata.id)) sessionService.markOpened(metadata.id);
    }
    return supervised.result;
  } catch (error) {
    emit(options, {
      type: "ateva.session.failed",
      sessionId: metadata.id,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await abortHarnessWithinGrace(harness);
    await env.cleanup();
    await lspManager?.dispose();
    await mcpProxy?.close();
    sessionService?.close();
    store.close();
  }
}

async function createHarnessSession(options: {
  env: NodeExecutionEnv;
  sessionsRoot: string;
  cwd: string;
  agentId: string;
  persistSession: boolean;
  resumeSessionId?: string;
}): Promise<Session> {
  if (!options.persistSession) {
    if (options.resumeSessionId) throw new Error("Interrupted sessions can only resume with persistence enabled.");
    return await new InMemorySessionRepo().create();
  }
  await mkdir(options.sessionsRoot, { recursive: true });
  if (options.resumeSessionId) {
    const files = (await readdir(options.sessionsRoot))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(options.sessionsRoot, name));
    for (const path of files) {
      try {
        const metadata = await loadJsonlSessionMetadata(options.env, path);
        if (metadata.id === options.resumeSessionId) {
          return new Session(await JsonlSessionStorage.open(options.env, path));
        }
      } catch {
        // Ignore unrelated or corrupt transcripts; session reconciliation reports them separately.
      }
    }
    throw new Error(`Unknown durable AgentHarness session: ${options.resumeSessionId}`);
  }
  const id = uuidv7();
  const timestamp = new Date().toISOString();
  const path = join(options.sessionsRoot, `${timestamp.replace(/[:.]/gu, "-")}_${id}.jsonl`);
  const storage = await JsonlSessionStorage.create(options.env, path, {
    cwd: options.cwd,
    sessionId: id,
    metadata: { agentId: options.agentId, kernel: "ateva-harness" },
  });
  return new Session(storage);
}
function resolveHarnessModel(options: RunAgentOptions, config: AtevaConfig, runtime: ModelRuntime) {
  const modelReference = options.model ?? options.profile.model ?? config.model;
  const referenceProvider = modelReference?.includes("/") ? modelReference.slice(0, modelReference.indexOf("/")) : undefined;
  const provider = options.provider ?? referenceProvider ?? config.provider;
  const thinkingLevel = options.thinkingLevel ?? options.profile.thinkingLevel ?? config.thinkingLevel;
  if (!provider && !modelReference) return { model: undefined, thinkingLevel };
  if (provider && !modelReference) {
    const model = runtime.getModels().find((candidate) => candidate.provider.toLowerCase() === provider.toLowerCase());
    if (!model) throw new Error(`ATEVA Agent provider '${provider}' is not available.`);
    return { model, thinkingLevel };
  }
  const resolved = resolveCliModel({
    ...(provider ? { cliProvider: provider } : {}),
    ...(modelReference ? { cliModel: modelReference } : {}),
    cliThinking: thinkingLevel,
    modelRuntime: runtime,
  });
  if (resolved.error) throw new Error(resolved.error);
  return { model: resolved.model, thinkingLevel: resolved.thinkingLevel ?? thinkingLevel };
}

async function harnessResources(loader: DefaultResourceLoader): Promise<{ skills: HarnessSkill[] }> {
  const skills = await Promise.all(loader.getSkills().skills.map(async (skill) => ({
    name: skill.name,
    description: skill.description,
    content: await readFile(skill.filePath, "utf8"),
    filePath: skill.filePath,
    disableModelInvocation: skill.disableModelInvocation,
  })));
  return { skills };
}

function asAgentTool(tool: ToolDefinition): AgentTool {
  return tool as unknown as AgentTool;
}

function assertUniqueToolNames(tools: readonly AgentTool[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate ATEVA Agent tool: ${tool.name}`);
    seen.add(tool.name);
  }
}

function shellCommand(toolName: string, input: Record<string, unknown>): string | undefined {
  if (!["bash", "ateva_shell", "user_bash"].includes(toolName)) return undefined;
  return typeof input.command === "string" ? input.command : undefined;
}

function nonInteractiveBlockReason(evaluation: ToolPolicyEvaluation, config: AtevaConfig): string | undefined {
  if (evaluation.decision === "allow") return undefined;
  if (evaluation.decision === "deny") return evaluation.reason;
  return config.shellAskNonInteractive === "allow"
    ? undefined
    : `ATEVA tool policy requires confirmation for '${evaluation.canonicalToolName}', but no interactive UI is available.`;
}

function forwardHarnessEvent(event: AgentHarnessEvent, sessionId: string, options: RunAgentOptions): void {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    emit(options, { type: "ateva.message.delta", sessionId, text: event.assistantMessageEvent.delta });
  } else if (event.type === "tool_execution_start") {
    emit(options, { type: "ateva.tool.started", sessionId, toolCallId: event.toolCallId, toolName: event.toolName, input: event.args });
  } else if (event.type === "tool_execution_update") {
    emit(options, { type: "ateva.tool.updated", sessionId, toolCallId: event.toolCallId, toolName: event.toolName, partialResult: event.partialResult });
  } else if (event.type === "tool_execution_end") {
    emit(options, { type: "ateva.tool.completed", sessionId, toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError, result: event.result });
  }
}

function journalEvent(event: AgentHarnessEvent): unknown {
  if (event.type === "tool_execution_start") return { toolCallId: event.toolCallId, toolName: event.toolName };
  if (event.type === "tool_execution_end") return { toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError };
  if (event.type === "message_update") return undefined;
  return { type: event.type };
}

function emit(options: RunAgentOptions, event: Parameters<NonNullable<RunAgentOptions["onEvent"]>>[0]): void {
  try {
    options.onEvent?.(structuredClone(event));
  } catch {
    // Observers cannot affect the execution kernel.
  }
}

async function abortHarnessWithinGrace(
  harness: AgentHarness,
  graceMs = 5_000,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolveTimeout) => {
    timer = setTimeout(resolveTimeout, graceMs);
  });
  try {
    await Promise.race([
      harness.abort().then(() => undefined, () => undefined),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
