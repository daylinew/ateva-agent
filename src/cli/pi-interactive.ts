import {
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  initTheme,
  resolveCliModel,
  type AgentSessionRuntimeDiagnostic,
  type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";

import { join } from "node:path";

import type { AgentRegistry } from "../agents/registry.js";
import type { AgentProfile } from "../agents/types.js";
import type { AtevaConfig, ThinkingLevel } from "../config/types.js";
import { loadToolPolicy } from "../policy/engine.js";
import type { ConfigStore } from "../config/store.js";
import { LspClientManager } from "../lsp/manager.js";
import { loadControlledProjectRules } from "../runtime/context-policy.js";
import { createAtevaResourcePolicy } from "../runtime/resource-policy.js";
import { createAtevaContextRuntimeExtension } from "../runtime/context-runtime-extension.js";
import { mapContextToolNames } from "../runtime/context-tools.js";
import { createAtevaGoalPlanExtension } from "../runtime/goal-plan-extension.js";
import {
  AtevaRuntimeFactory,
  buildAtevaSystemPrompt,
} from "../runtime/ateva-runtime.js";
import { RuntimeSubagentInvoker } from "../subagents/runtime-invoker.js";
import { SubagentOrchestrator } from "../subagents/orchestrator.js";
import type { WorkflowRunner } from "./workflow-adapter.js";
import {
  createAtevaPiExtension,
  type ActiveAgentSelection,
} from "./pi-extension.js";
import { ATEVA_AUTO_THEME_SETTING, syncAtevaThemes } from "./ui/theme.js";

export interface PiInteractiveWriter {
  write(text: string): void;
}

export interface RunPiInteractiveOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: PiInteractiveWriter;
  stderr: PiInteractiveWriter;
  config: AtevaConfig;
  configStore: ConfigStore;
  registry: AgentRegistry;
  agentId?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  persistSession?: boolean;
  showSessionCenterOnStart?: boolean;
  workflowRunner?: WorkflowRunner;
}

export async function runPiInteractive(
  options: RunPiInteractiveOptions,
): Promise<number> {
  await options.configStore.ensureDirectories();
  const paths = options.configStore.paths;
  const activeAgent: ActiveAgentSelection = {
    agentId: options.agentId ?? options.config.defaultAgent,
  };
  options.registry.require(activeAgent.agentId);

  const restoreEnvironment = bindPiRuntimeEnvironment(paths.runtimeDir, paths.sessionsDir);
  try {
    const createRuntime = createRuntimeFactory(options, activeAgent);
    const sessionManager = (options.persistSession ?? options.config.sessionPersistence)
      ? SessionManager.create(options.cwd, paths.sessionsDir)
      : SessionManager.inMemory(options.cwd);
    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd: options.cwd,
      agentDir: paths.runtimeDir,
      sessionManager,
    });

    initTheme(runtime.services.settingsManager.getTheme(), true);
    const interactive = new InteractiveMode(runtime, {
      ...(runtime.modelFallbackMessage
        ? { modelFallbackMessage: runtime.modelFallbackMessage }
        : {}),
      ...(options.showSessionCenterOnStart
        ? { initialMessage: "/sessions" }
        : {}),
    });
    await interactive.run();
    return 0;
  } finally {
    restoreEnvironment();
  }
}

function createRuntimeFactory(
  options: RunPiInteractiveOptions,
  activeAgent: ActiveAgentSelection,
): CreateAgentSessionRuntimeFactory {
  const runtime = new AtevaRuntimeFactory(options.configStore);

  return async ({ cwd, sessionManager, sessionStartEvent }) => {
    const config = await options.configStore.load();
    const profile = options.registry.require(activeAgent.agentId);
    const settingsManager = SettingsManager.create(cwd, options.configStore.paths.runtimeDir, {
      projectTrusted: false,
    });
    syncAtevaThemes(join(options.configStore.paths.runtimeDir, "themes"));
    if (!settingsManager.getThemeSetting()) {
      settingsManager.setTheme(ATEVA_AUTO_THEME_SETTING);
    }
    const routing = resolveRouting(options, config, profile, settingsManager);
    settingsManager.applyOverrides({
      defaultProjectTrust: "never",
      enableInstallTelemetry: false,
      enableAnalytics: false,
      sessionDir: options.configStore.paths.sessionsDir,
      defaultThinkingLevel:
        options.thinkingLevel ?? profile.thinkingLevel ?? config.thinkingLevel,
      ...(routing.provider ? { defaultProvider: routing.provider } : {}),
      ...(routing.modelReference ? { defaultModel: routing.modelReference } : {}),
    });

    const modelRuntime = await ModelRuntime.create({
      authPath: options.configStore.paths.credentialsFile,
      modelsPath: options.configStore.paths.modelsFile,
      allowModelNetwork: false,
    });
    if (options.env.ATEVA_AGENT_API_KEY && routing.provider) {
      await modelRuntime.setRuntimeApiKey(routing.provider, options.env.ATEVA_AGENT_API_KEY);
    }
    const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
    const selected = resolveModel(
      routing.provider,
      routing.modelReference,
      options.thinkingLevel ?? profile.thinkingLevel ?? config.thinkingLevel,
      modelRuntime,
      diagnostics,
    );

    const projectRules = await loadControlledProjectRules(
      cwd,
      profile.contextPolicy?.projectRules,
    );
    const resourcePolicy = createAtevaResourcePolicy({
      cwd,
      contextRoot: cwd,
      runtimeDir: options.configStore.paths.runtimeDir,
    });
    const subagentInvoker = new RuntimeSubagentInvoker({
      cwd,
      registry: options.registry,
      runtime,
      parentProfile: profile,
      ...(selected.model
        ? {
            provider: selected.model.provider,
            model: `${selected.model.provider}/${selected.model.id}`,
          }
        : routing.provider
          ? { provider: routing.provider }
          : {}),
      ...(options.env.ATEVA_AGENT_API_KEY
        ? { apiKey: options.env.ATEVA_AGENT_API_KEY }
        : {}),
    });
    const subagentOrchestrator = new SubagentOrchestrator(subagentInvoker, {
      maxConcurrency: config.maxParallelAgents,
    });
    const lspManager = new LspClientManager({
      cwd,
      configFile: options.configStore.paths.lspFile,
      env: options.env,
    });
    const atevaExtension = createAtevaPiExtension({
      activeAgent,
      profile,
      registry: options.registry,
      configStore: options.configStore,
      subagentOrchestrator,
      subagentInvoker,
      lspManager,
      maxConcurrentAgents: config.maxParallelAgents,
      maxWorkflowSteps: config.maxWorkflowSteps,
      runtime,
      automaticCodeVerification: config.automaticCodeVerification,
      ...(options.workflowRunner ? { workflowRunner: options.workflowRunner } : {}),
      ...(options.env.ATEVA_AGENT_API_KEY
        ? { apiKey: options.env.ATEVA_AGENT_API_KEY }
        : {}),
    });
    const toolPolicy = await loadToolPolicy(options.configStore.paths.policyFile, {
      legacyShellDecision: config.shellCommandPolicy,
    });
    const contextRuntimeExtension = createAtevaContextRuntimeExtension({
      config,
      cwd,
      artifactsDir: options.configStore.paths.artifactsDir,
      mcpConfigFile: options.configStore.paths.mcpFile,
      toolPolicy,
    });

    const services = await createAgentSessionServices({
      cwd,
      agentDir: options.configStore.paths.runtimeDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        ...resourcePolicy,
        systemPrompt: buildAtevaSystemPrompt(profile, projectRules),
        extensionFactories: [
          atevaExtension,
          createAtevaGoalPlanExtension(),
          contextRuntimeExtension,
        ],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(sessionStartEvent ? { sessionStartEvent } : {}),
      ...(selected.model ? { model: selected.model } : {}),
      thinkingLevel: selected.thinkingLevel,
      tools: mapContextToolNames(profile.tools, config.contextToolsMode),
    });

    const actualModel = created.session.model;
    if (actualModel) {
      const storedProvider = settingsManager.getDefaultProvider();
      const storedModel = settingsManager.getDefaultModel();
      const canonicalReference = `${actualModel.provider}/${actualModel.id}`;
      const storedSelectionMatches =
        storedProvider?.toLowerCase() === actualModel.provider.toLowerCase() &&
        (storedModel === actualModel.id || storedModel === canonicalReference);
      if (!storedSelectionMatches) {
        settingsManager.setDefaultModelAndProvider(actualModel.provider, actualModel.id);
      }
    }

    return {
      ...created,
      services,
      diagnostics: [...services.diagnostics, ...diagnostics],
    };
  };
}

function resolveRouting(
  options: RunPiInteractiveOptions,
  config: AtevaConfig,
  profile: AgentProfile,
  settingsManager: SettingsManager,
): { provider?: string; modelReference?: string } {
  const storedProvider = settingsManager.getDefaultProvider();
  const storedModel = settingsManager.getDefaultModel();
  const storedReference = storedModel
    ? storedModel.includes("/") || !storedProvider
      ? storedModel
      : `${storedProvider}/${storedModel}`
    : undefined;
  const hasExplicitModel = options.model !== undefined;
  let modelReference =
    options.model ?? profile.model ?? config.model ?? storedReference;
  const inheritedProvider = providerFromReference(modelReference);

  if (
    options.provider &&
    inheritedProvider &&
    options.provider.toLowerCase() !== inheritedProvider.toLowerCase()
  ) {
    if (hasExplicitModel) {
      throw new Error(
        `Provider '${options.provider}' conflicts with model reference '${modelReference}'.`,
      );
    }
    modelReference = undefined;
  }

  const provider =
    options.provider ??
    providerFromReference(modelReference) ??
    config.provider ??
    storedProvider;
  return {
    ...(provider ? { provider } : {}),
    ...(modelReference ? { modelReference } : {}),
  };
}

function resolveModel(
  provider: string | undefined,
  modelReference: string | undefined,
  thinkingLevel: ThinkingLevel,
  modelRuntime: ModelRuntime,
  diagnostics: AgentSessionRuntimeDiagnostic[],
): {
  model: ReturnType<ModelRuntime["getModel"]>;
  thinkingLevel: ThinkingLevel;
} {
  const modelsJsonError = modelRuntime.getError();
  if (modelsJsonError) {
    diagnostics.push({
      type: "warning",
      message: `ATEVA Agent could not load models.json: ${brandError(modelsJsonError)}`,
    });
  }

  if (!provider && !modelReference) {
    return { model: undefined, thinkingLevel };
  }
  if (provider && !modelReference) {
    const model = modelRuntime
      .getAvailableSnapshot()
      .find((candidate) => candidate.provider.toLowerCase() === provider.toLowerCase());
    if (!model) {
      diagnostics.push({
        type: "warning",
        message: `No available model was found for provider '${provider}'. Use /model after configuring models.json and provider credentials.`,
      });
    }
    return { model, thinkingLevel };
  }

  const resolved = resolveCliModel({
    ...(provider ? { cliProvider: provider } : {}),
    ...(modelReference ? { cliModel: modelReference } : {}),
    cliThinking: thinkingLevel,
    modelRuntime,
  });
  if (resolved.error) {
    diagnostics.push({ type: "warning", message: brandError(resolved.error) });
    return { model: undefined, thinkingLevel };
  }
  if (resolved.warning) {
    diagnostics.push({ type: "warning", message: brandError(resolved.warning) });
  }
  return {
    model: resolved.model,
    thinkingLevel: (resolved.thinkingLevel ?? thinkingLevel) as ThinkingLevel,
  };
}

function providerFromReference(reference: string | undefined): string | undefined {
  if (!reference) return undefined;
  const separator = reference.indexOf("/");
  return separator > 0 ? reference.slice(0, separator) : undefined;
}

function brandError(message: string): string {
  return message
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, "ATEVA Agent");
}

function bindPiRuntimeEnvironment(
  runtimeDir: string,
  sessionsDir: string,
): () => void {
  const values: Record<string, string> = {
    ATEVA_AGENT_CODING_AGENT_DIR: runtimeDir,
    ATEVA_AGENT_CODING_AGENT_SESSION_DIR: sessionsDir,
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
