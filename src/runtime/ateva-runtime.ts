import { basename } from "node:path";

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

import type { AgentProfile } from "../agents/types.js";
import { runWithPiHarness } from "../harness/pi-kernel.js";
import { BRAND } from "../brand.js";
import { ConfigStore } from "../config/store.js";
import type { AtevaConfig, ThinkingLevel } from "../config/types.js";
import { loadToolPolicy } from "../policy/engine.js";
import { LspClientManager } from "../lsp/manager.js";
import { createLspTool } from "../lsp/tool.js";
import { SessionService } from "../session/service.js";
import { createAutomaticCodeVerificationExtension } from "./automatic-code-verification.js";
import { activateBundledWindowsTools } from "./bundled-tools.js";
import type { AtevaSessionEvent, AtevaSessionEventListener } from "./events.js";
import { formatControlledProjectRules, loadControlledProjectRules, type LoadedProjectRule } from "./context-policy.js";
import { createAtevaResourcePolicy } from "./resource-policy.js";
import { createAtevaContextRuntimeExtension } from "./context-runtime-extension.js";
import { mapContextToolNames } from "./context-tools.js";
import { createAtevaGoalPlanExtension } from "./goal-plan-extension.js";
import {
  ATEVA_GOAL_PLAN_ENTRY_TYPE,
  applyGoalPlanMutation,
  readGoalPlanState,
  type AtevaGoalPlanMutation,
  type AtevaGoalPlanState,
} from "./goal-plan.js";
import type {
  AtevaModelCatalog,
  AtevaModelInfo,
  AtevaPromptResult,
  AtevaSessionHandle,
  CreateAtevaSessionOptions,
  RunAgentOptions,
} from "./types.js";

const BUILTIN_TOOL_NAMES = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export class AtevaRuntimeFactory {
  readonly #configStore: ConfigStore;

  constructor(configStore = new ConfigStore()) {
    this.#configStore = configStore;
  }

  async createSession(options: CreateAtevaSessionOptions): Promise<AtevaSessionHandle> {
    activateBundledWindowsTools();
    await this.#configStore.ensureDirectories();
    const config = await this.#configStore.load();
    const paths = this.#configStore.paths;
    const toolPolicy = await loadToolPolicy(paths.policyFile, {
      legacyShellDecision: config.shellCommandPolicy,
    });


    const hasExplicitModel = options.model !== undefined;
    let modelReference = options.model ?? options.profile.model ?? config.model;
    const inheritedModelProvider = providerFromReference(modelReference);
    if (
      options.provider &&
      inheritedModelProvider &&
      options.provider.toLowerCase() !== inheritedModelProvider.toLowerCase()
    ) {
      if (hasExplicitModel) {
        throw new Error(
          `Provider '${options.provider}' conflicts with model reference '${modelReference}'.`,
        );
      }
      // A provider selected by the caller outranks profile/config defaults. Let
      // resolveSelectedModel choose an available model from that provider.
      modelReference = undefined;
    }
    const modelProvider = providerFromReference(modelReference);
    const provider = options.provider ?? modelProvider ?? config.provider;

    const settingsManager = SettingsManager.inMemory({
      defaultProjectTrust: "never",
      enableInstallTelemetry: false,
      enableAnalytics: false,
      sessionDir: paths.sessionsDir,
      ...(provider ? { defaultProvider: provider } : {}),
      ...(modelReference ? { defaultModel: modelReference } : {}),
      defaultThinkingLevel: options.thinkingLevel ?? options.profile.thinkingLevel ?? config.thinkingLevel,
    }, { projectTrusted: false });

    const modelRuntime = await ModelRuntime.create({
      authPath: paths.credentialsFile,
      modelsPath: paths.modelsFile,
      allowModelNetwork: false,
    });

    if (options.apiKey) {
      if (!provider) throw new Error("An API key requires --provider or a provider/model reference.");
      await modelRuntime.setRuntimeApiKey(provider, options.apiKey);
    }

    let resolved: ReturnType<typeof resolveSelectedModel>;
    try {
      resolved = resolveSelectedModel({
        ...(provider ? { provider } : {}),
        ...(modelReference ? { modelReference } : {}),
        thinkingLevel: options.thinkingLevel ?? options.profile.thinkingLevel ?? config.thinkingLevel,
        modelRuntime,
      });
    } catch (error) {
      const modelsJsonError = formatModelsJsonError(modelRuntime.getError());
      if (modelsJsonError) {
        throw new Error(`${errorMessage(error)}\n\n${modelsJsonError}`);
      }
      throw error;
    }

    const isolated = options.resourcePolicyMode === "isolated";
    const controlledProjectRules = isolated
      ? []
      : await loadControlledProjectRules(
          options.contextRoot ?? options.cwd,
          options.profile.contextPolicy?.projectRules,
        );
    const resourcePolicy = createAtevaResourcePolicy({
      cwd: options.cwd,
      contextRoot: options.contextRoot ?? options.cwd,
      runtimeDir: paths.runtimeDir,
      ...(options.resourcePolicyMode ? { mode: options.resourcePolicyMode } : {}),
    });
    const automaticVerificationExtension = createAutomaticCodeVerificationExtension({
      enabled: !isolated && config.automaticCodeVerification,
      profile: options.profile,
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: options.cwd,
      agentDir: paths.runtimeDir,
      settingsManager,
      ...resourcePolicy,
      systemPrompt: buildAtevaSystemPrompt(options.profile, controlledProjectRules),
      extensionFactories: [
        ...(!isolated ? [createAtevaGoalPlanExtension()] : []),
        ...(!isolated ? [createAtevaContextRuntimeExtension({
          config,
          cwd: options.cwd,
          artifactsDir: paths.artifactsDir,
          mcpConfigFile: paths.mcpFile,
          toolPolicy,
        })] : []),
        ...(automaticVerificationExtension ? [automaticVerificationExtension] : []),
      ],
    });
    await resourceLoader.reload();

    const lspManager = options.profile.tools.includes("lsp")
      ? new LspClientManager({ cwd: options.cwd, configFile: paths.lspFile })
      : undefined;
    const customTools = [
      ...(lspManager ? [createLspTool(lspManager)] : []),
      ...(options.customTools ?? []),
    ];
    const duplicateToolNames = customTools
      .map((tool) => tool.name)
      .filter((name, index, names) => names.indexOf(name) !== index);
    if (duplicateToolNames.length > 0) {
      void lspManager?.dispose();
      throw new Error(`Duplicate ATEVA Agent custom tool: ${duplicateToolNames[0]}`);
    }
    const customToolNames = new Set(customTools.map((tool) => tool.name));
    const activeTools = options.profile.tools.filter(
      (toolName) => BUILTIN_TOOL_NAMES.has(toolName) || customToolNames.has(toolName),
    );
    const persistSession = options.persistSession ?? config.sessionPersistence;
    const sessionManager = persistSession
      ? SessionManager.create(options.cwd, paths.sessionsDir)
      : SessionManager.inMemory(options.cwd);

    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: options.cwd,
      agentDir: paths.runtimeDir,
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: mapContextToolNames(activeTools, config.contextToolsMode),
      customTools,
      ...(resolved.model ? { model: resolved.model } : {}),
      thinkingLevel: resolved.thinkingLevel,
    });

    const sessionService = persistSession
      ? new SessionService(paths)
      : undefined;
    const handle = new AtevaSessionHandleImpl(
      session,
      options.profile,
      this.#configStore,
      options.onEvent,
      [
        ...(lspManager ? [lspManager] : []),
        ...(sessionService ? [sessionService] : []),
      ],
      sessionService,
    );
    const modelsJsonError = handle.modelsJsonError;
    if (modelsJsonError) {
      emitSessionEvent(options.onEvent, {
        type: "ateva.session.notice",
        sessionId: session.sessionId,
        message: modelsJsonError,
      });
    }
    if (!resolved.model || resolved.warning || modelFallbackMessage) {
      emitSessionEvent(options.onEvent, {
        type: "ateva.session.notice",
        sessionId: session.sessionId,
        message: modelSelectionNotice(session, {
          fuzzyMatch: Boolean(resolved.warning),
          fallback: Boolean(modelFallbackMessage),
        }),
      });
    }
    return handle;
  }

  async runAgent(options: RunAgentOptions): Promise<AtevaPromptResult> {
    throwIfAborted(options.signal);
    return await runWithPiHarness(options, this.#configStore);
  }
}

class AtevaSessionHandleImpl implements AtevaSessionHandle {
  readonly #session: AgentSession;
  readonly #profile: AgentProfile;
  readonly #configStore: ConfigStore;
  readonly #listener: AtevaSessionEventListener | undefined;
  readonly #unsubscribe: () => void;
  readonly #resources: readonly { dispose(): void | Promise<void> }[];
  readonly #sessionService: SessionService | undefined;
  #disposed = false;

  constructor(
    session: AgentSession,
    profile: AgentProfile,
    configStore: ConfigStore,
    listener?: AtevaSessionEventListener,
    resources: readonly { dispose(): void | Promise<void> }[] = [],
    sessionService?: SessionService,
  ) {
    this.#session = session;
    this.#profile = profile;
    this.#configStore = configStore;
    this.#listener = listener;
    this.#resources = resources;
    this.#sessionService = sessionService;
    this.#unsubscribe = session.subscribe((event) => this.#forward(event));
    this.#emit({
      type: "ateva.session.started",
      sessionId: session.sessionId,
      agentId: profile.id,
      ...(session.model ? { model: `${session.model.provider}/${session.model.id}` } : {}),
    });
  }

  get sessionId(): string {
    return this.#session.sessionId;
  }

  get agentId(): string {
    return this.#profile.id;
  }

  get modelReference(): string | undefined {
    const model = this.#session.model;
    return model ? `${model.provider}/${model.id}` : undefined;
  }

  get thinkingLevel(): ThinkingLevel {
    return this.#session.thinkingLevel;
  }

  get modelsJsonError(): string | undefined {
    return formatModelsJsonError(this.#session.modelRuntime.getError());
  }

  async refreshModels(): Promise<AtevaModelCatalog> {
    this.#assertActive();
    try {
      await this.#session.modelRuntime.reloadConfig();
    } catch (error) {
      throw brandedRuntimeError("could not refresh models.json", error);
    }
    return await createModelCatalog(this.#session.modelRuntime);
  }

  async prompt(text: string): Promise<AtevaPromptResult> {
    this.#assertActive();
    if (!this.#session.model) {
      throw new Error(`No LLM model is configured. Set a provider API key and pass --model provider/model.`);
    }

    try {
      await this.#session.prompt(text, { source: "interactive" });
      const last = findLastAssistantMessage(this.#session.messages);
      if (last?.stopReason === "error" || last?.stopReason === "aborted") {
        throw new Error(last.errorMessage ?? `Agent stopped with reason: ${last.stopReason}.`);
      }
      const output = last ? extractText(last.content) : "";
      const result: AtevaPromptResult = {
        sessionId: this.#session.sessionId,
        agentId: this.#profile.id,
        output,
        ...(last?.provider ? { provider: last.provider } : {}),
        ...(last?.model ? { model: last.model } : {}),
        ...(last?.stopReason ? { stopReason: last.stopReason } : {}),
      };
      this.#emit({ type: "ateva.session.completed", sessionId: this.#session.sessionId, output });
      return result;
    } catch (error) {
      this.#emit({
        type: "ateva.session.failed",
        sessionId: this.#session.sessionId,
        message: errorMessage(error),
      });
      throw error;
    } finally {
      await this.#refreshCatalog();
    }
  }

  async setModel(reference: string): Promise<void> {
    this.#assertActive();
    const parsed = parseModelReference(reference);
    await this.refreshModels();
    const model = this.#session.modelRuntime.getModel(parsed.provider, parsed.modelId);
    if (!model) {
      const modelsJsonError = this.modelsJsonError;
      if (modelsJsonError) {
        throw new Error(
          `ATEVA Agent model '${parsed.reference}' is not available.\n\n${modelsJsonError}`,
        );
      }
      throw new Error(`ATEVA Agent model '${parsed.reference}' is not available.`);
    }
    try {
      await this.#session.setModel(model);
    } catch (error) {
      throw brandedRuntimeError(`could not switch to model '${parsed.reference}'`, error);
    }
    try {
      const config = await this.#configStore.load();
      await this.#configStore.save({
        ...config,
        provider: model.provider,
        model: `${model.provider}/${model.id}`,
      });
    } catch (error) {
      throw brandedRuntimeError(
        `switched the current session to '${parsed.reference}', but could not save it as the default model`,
        error,
      );
    }
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this.#assertActive();
    if (!THINKING_LEVELS.has(level)) {
      throw new Error(`ATEVA Agent thinking level '${String(level)}' is not supported.`);
    }
    try {
      this.#session.setThinkingLevel(level);
    } catch (error) {
      throw brandedRuntimeError(`could not set thinking level '${level}'`, error);
    }
  }

  getGoalPlanState(): AtevaGoalPlanState {
    this.#assertActive();
    return readGoalPlanState(this.#session.sessionManager.getBranch());
  }

  updateGoalPlan(mutation: AtevaGoalPlanMutation): AtevaGoalPlanState {
    this.#assertActive();
    const next = applyGoalPlanMutation(this.getGoalPlanState(), mutation);
    this.#session.sessionManager.appendCustomEntry(
      ATEVA_GOAL_PLAN_ENTRY_TYPE,
      next,
    );
    return next;
  }

  async abort(): Promise<void> {
    if (!this.#disposed) await this.#session.abort();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe();
    this.#session.dispose();
    for (const resource of this.#resources) {
      Promise.resolve(resource.dispose()).catch(() => undefined);
    }
  }

  #forward(event: AgentSessionEvent): void {
    if (!this.#listener) return;
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      this.#emit({ type: "ateva.message.delta", sessionId: this.#session.sessionId, text: event.assistantMessageEvent.delta });
      return;
    }
    if (event.type === "tool_execution_start") {
      this.#emit({
        type: "ateva.tool.started",
        sessionId: this.#session.sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.args,
      });
      return;
    }
    if (event.type === "tool_execution_update") {
      this.#emit({
        type: "ateva.tool.updated",
        sessionId: this.#session.sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        partialResult: event.partialResult,
      });
      return;
    }
    if (event.type === "tool_execution_end") {
      this.#emit({
        type: "ateva.tool.completed",
        sessionId: this.#session.sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        result: event.result,
      });
    }
  }

  async #refreshCatalog(): Promise<void> {
    if (!this.#sessionService) return;
    try {
      await this.#sessionService.reconcile();
      if (this.#sessionService.catalog.get(this.#session.sessionId)) {
        this.#sessionService.markOpened(this.#session.sessionId);
      }
    } catch (error) {
      this.#emit({
        type: "ateva.session.notice",
        sessionId: this.#session.sessionId,
        message: `Session catalog update failed: ${errorMessage(error)}`,
      });
    }
  }

  #emit(event: AtevaSessionEvent): void {
    emitSessionEvent(this.#listener, event);
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("ATEVA Agent session is already disposed.");
  }
}

function emitSessionEvent(
  listener: AtevaSessionEventListener | undefined,
  event: AtevaSessionEvent,
): void {
  try {
    listener?.(structuredClone(event));
  } catch {
    // Observers cannot affect the agent lifecycle or mutate runtime state.
  }
}

function resolveSelectedModel(options: {
  provider?: string;
  modelReference?: string;
  thinkingLevel: ThinkingLevel;
  modelRuntime: ModelRuntime;
}) {
  if (!options.provider && !options.modelReference) {
    return { model: undefined, thinkingLevel: options.thinkingLevel };
  }
  if (options.provider && !options.modelReference) {
    const provider = options.provider.toLowerCase();
    const model = options.modelRuntime.getModels().find(
      (candidate) => candidate.provider.toLowerCase() === provider,
    );
    if (!model) {
      throw new Error(`ATEVA Agent provider '${options.provider}' is not available.`);
    }
    return { model, thinkingLevel: options.thinkingLevel };
  }
  const resolved = resolveCliModel({
    ...(options.provider ? { cliProvider: options.provider } : {}),
    ...(options.modelReference ? { cliModel: options.modelReference } : {}),
    cliThinking: options.thinkingLevel,
    modelRuntime: options.modelRuntime,
  });
  if (resolved.error) throw new Error(resolved.error);
  return {
    model: resolved.model,
    thinkingLevel: resolved.thinkingLevel ?? options.thinkingLevel,
    warning: resolved.warning,
  };
}

async function createModelCatalog(modelRuntime: ModelRuntime): Promise<AtevaModelCatalog> {
  const availableModels = await modelRuntime.getAvailable();
  const models: AtevaModelInfo[] = availableModels.map((model) => ({
    reference: `${model.provider}/${model.id}`,
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }));
  const error = formatModelsJsonError(modelRuntime.getError());
  return { models, ...(error ? { error } : {}) };
}

function formatModelsJsonError(error: string | undefined): string | undefined {
  if (!error) return undefined;
  const branded = error
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, BRAND.productName);
  return `ATEVA Agent could not load models.json. Fix the following error and refresh the model list:\n${branded}`;
}

function providerFromReference(modelReference: string | undefined): string | undefined {
  if (!modelReference?.includes("/")) return undefined;
  return modelReference.slice(0, modelReference.indexOf("/"));
}

function parseModelReference(reference: string): {
  provider: string;
  modelId: string;
  reference: string;
} {
  const normalized = reference.trim();
  const separator = normalized.indexOf("/");
  if (separator <= 0 || separator === normalized.length - 1) {
    throw new Error("ATEVA Agent model references must use the form provider/model.");
  }
  return {
    provider: normalized.slice(0, separator),
    modelId: normalized.slice(separator + 1),
    reference: normalized,
  };
}

function brandedRuntimeError(action: string, error: unknown): Error {
  const message = errorMessage(error)
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, BRAND.productName);
  return new Error(`ATEVA Agent ${action}: ${message}`);
}

export function buildAtevaSystemPrompt(
  profile: AgentProfile,
  projectRules: readonly LoadedProjectRule[],
): string {
  const identity = `You are running as the ${profile.displayName} profile inside ${BRAND.productName}. Identify the product only as ${BRAND.productName}. Use only the tools available in this session.`;
  const controlledRules = formatControlledProjectRules(projectRules);
  return [profile.systemPrompt, identity, controlledRules].filter(Boolean).join("\n\n");
}

function findLastAssistantMessage(messages: AgentSession["messages"]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

function extractText(content: readonly unknown[]): string {
  return content
    .filter((part): part is { type: "text"; text: string } => {
      return typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part;
    })
    .map((part) => part.text)
    .join("\n");
}

function combineAbortSignals(
  parent: AbortSignal | undefined,
  timeout: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const forward = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  const onParent = () => parent && forward(parent);
  const onTimeout = () => forward(timeout);
  if (parent?.aborted) forward(parent);
  else parent?.addEventListener("abort", onParent, { once: true });
  if (timeout.aborted) forward(timeout);
  else timeout.addEventListener("abort", onTimeout, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      parent?.removeEventListener("abort", onParent);
      timeout.removeEventListener("abort", onTimeout);
    },
  };
}

function createAbortRace(
  signal: AbortSignal,
  handle: AtevaSessionHandle,
): { promise: Promise<never>; dispose: () => void } {
  let active = true;
  let listener = () => {};
  const promise = new Promise<never>((_resolve, reject) => {
    listener = () => {
      if (!active) return;
      void handle.abort().then(
        () => reject(signal.reason ?? new Error("ATEVA Agent operation was aborted.")),
        reject,
      );
    };
    if (signal.aborted) listener();
    else signal.addEventListener("abort", listener, { once: true });
  });
  return {
    promise,
    dispose: () => {
      active = false;
      signal.removeEventListener("abort", listener);
    },
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new Error("ATEVA Agent operation was aborted.");
}

function modelSelectionNotice(
  session: AgentSession,
  options: { fuzzyMatch: boolean; fallback: boolean },
): string {
  if (!session.model) {
    return "No authenticated model is available. Configure provider/model and its API key, then run 'ateva-agent model list'.";
  }
  const selected = `${session.model.provider}/${session.model.id}`;
  if (options.fuzzyMatch) return `ATEVA Agent matched the configured model to ${selected}.`;
  if (options.fallback) return `ATEVA Agent restored an unavailable model by selecting ${selected}.`;
  return `ATEVA Agent selected ${selected} from the authenticated models available to this process.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function describeRuntimeConfig(config: AtevaConfig, profile: AgentProfile): string {
  const model = profile.model ?? config.model ?? "auto";
  const provider = providerFromReference(model) ?? config.provider ?? "auto";
  return `${profile.id} · ${provider}/${basename(model)}`;
}
