import { basename } from "node:path";

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";

import type { AgentRegistry } from "../agents/registry.js";
import type { AgentProfile } from "../agents/types.js";
import { BRAND } from "../brand.js";
import type { ConfigStore } from "../config/store.js";
import { LspClientManager } from "../lsp/manager.js";
import { createLspTool } from "../lsp/tool.js";
import { createAutomaticCodeVerificationExtension } from "../runtime/automatic-code-verification.js";
import { AtevaRuntimeFactory } from "../runtime/ateva-runtime.js";
import type { AtevaSessionRecord } from "../session/catalog.js";
import { SessionService } from "../session/service.js";
import { resolveProjectInfo, sameProjectPath } from "../session/project.js";
import {
  GLOBAL_PROJECT_KEY,
  SessionCenterComponent,
  defaultSessionCenterState,
  type SessionCenterAction,
  type SessionCenterState,
} from "../session/tui.js";
import type { RuntimeSubagentInvoker } from "../subagents/runtime-invoker.js";
import type { SubagentOrchestrator } from "../subagents/orchestrator.js";
import { createSubagentTool } from "../subagents/tool.js";
import { WorkflowRunStore } from "../workflow/run-store.js";
import { WorkflowHistoryComponent, type WorkflowHistoryAction } from "../workflow/tui.js";
import type { WorkflowEvent, WorkflowRunResult } from "../workflow/types.js";
import {
  runWorkflowWithEngine,
  type WorkflowRunner,
} from "./workflow-adapter.js";
import {
  discoverWorkflows,
  parseWorkflowInputs,
  resolveWorkflow,
  type WorkflowRecord,
} from "./workflows.js";
import { AtevaEditor } from "./ui/editor.js";
import { AtevaFooterComponent } from "./ui/footer.js";
import { AtevaHeaderComponent } from "./ui/header.js";
import { createAtevaUiState } from "./ui/state.js";

export interface ActiveAgentSelection {
  agentId: string;
}

export interface AtevaPiExtensionOptions {
  activeAgent: ActiveAgentSelection;
  profile: AgentProfile;
  registry: AgentRegistry;
  configStore: ConfigStore;
  subagentOrchestrator: SubagentOrchestrator;
  subagentInvoker: RuntimeSubagentInvoker;
  lspManager: LspClientManager;
  maxConcurrentAgents: number;
  maxWorkflowSteps: number;
  runtime?: Pick<AtevaRuntimeFactory, "runAgent">;
  workflowRunner?: WorkflowRunner;
  apiKey?: string;
  automaticCodeVerification: boolean;
}

export function createAtevaPiExtension(
  options: AtevaPiExtensionOptions,
): InlineExtension {
  return {
    name: BRAND.cliName,
    factory: (pi) => registerAtevaExtension(pi, options),
  };
}

function registerAtevaExtension(
  pi: ExtensionAPI,
  options: AtevaPiExtensionOptions,
): void {
  const automaticVerification = createAutomaticCodeVerificationExtension({
    enabled: options.automaticCodeVerification,
    profile: options.profile,
  });
  if (automaticVerification) {
    const factory = typeof automaticVerification === "function"
      ? automaticVerification
      : automaticVerification.factory;
    void factory(pi);
  }

  pi.registerTool(createSubagentTool(options.subagentOrchestrator));
  if (options.profile.tools.includes("lsp")) {
    pi.registerTool(createLspTool(options.lspManager));
  }
  pi.on("session_shutdown", async () => {
    await options.lspManager.dispose();
  });

  const uiState = createAtevaUiState();
  const refreshHeader = (context: ExtensionContext): void => {
    if (context.mode !== "tui") return;
    context.ui.setHeader((_tui, theme) => new AtevaHeaderComponent(theme, uiState));
  };

  const selectAgent = async (
    requestedId: string,
    context: ExtensionCommandContext,
  ): Promise<void> => {
    const nextAgentId = requestedId.trim() || (await chooseAgent(options.registry, context));
    if (!nextAgentId) return;

    const nextProfile = options.registry.require(nextAgentId);
    if (nextProfile.id === options.activeAgent.agentId) {
      context.ui.notify(`${nextProfile.displayName} is already active.`, "info");
      return;
    }

    const previousAgentId = options.activeAgent.agentId;
    options.activeAgent.agentId = nextProfile.id;
    try {
      const result = await context.newSession({
        withSession: async (replacement) => {
          replacement.ui.notify(
            `Switched to ${nextProfile.displayName} (${nextProfile.id}).`,
            "info",
          );
        },
      });
      if (result.cancelled) options.activeAgent.agentId = previousAgentId;
    } catch (error) {
      options.activeAgent.agentId = previousAgentId;
      throw error;
    }
  };

  pi.registerCommand("agent", {
    description: "Select an ATEVA Agent profile and start a new session",
    getArgumentCompletions: (prefix) =>
      options.registry
        .list()
        .filter((profile) =>
          `${profile.id} ${profile.displayName}`.toLowerCase().includes(prefix.toLowerCase()),
        )
        .map((profile) => ({
          value: profile.id,
          label: profile.id,
          description: profile.description,
        })),
    handler: async (args, context) => selectAgent(args, context),
  });

  pi.registerCommand("agents", {
    description: "List and select ATEVA Agent profiles",
    handler: async (_args, context) => selectAgent("", context),
  });

  pi.registerCommand("workflow", {
    description: "Select or run an ATEVA workflow: /workflow [name] [key=value ...]",
    handler: async (args, context) => runWorkflowCommand(pi, options, args, context),
  });

  pi.registerCommand("workflows", {
    description: "Browse and run an ATEVA workflow",
    handler: async (_args, context) => runWorkflowCommand(pi, options, "", context),
  });

  pi.registerCommand("workflow-history", {
    description: "Browse workflow runs as a graph and safely resume checkpoints",
    handler: async (_args, context) => runWorkflowHistoryCommand(pi, options, context),
  });
  pi.registerCommand("sessions", {
    description: "Browse, search, resume, archive, rename, or delete conversations",
    handler: async (_args, context) => runSessionCenterCommand(pi, options, context),
  });

  pi.on("session_start", async (_event, context) => {
    context.ui.setTitle(`${BRAND.productName} — ${basename(context.cwd)}`);

    const activeProfile = options.registry.require(options.activeAgent.agentId);
    uiState.workspace = context.cwd;
    uiState.agentId = activeProfile.id;
    uiState.agentDisplayName = activeProfile.displayName;
    uiState.agentDescription = activeProfile.description;
    uiState.sessionId = context.sessionManager.getSessionId();
    uiState.modelReference = context.model
      ? `${context.model.provider}/${context.model.id}`
      : undefined;
    uiState.thinkingLevel = activeProfile.thinkingLevel;

    if (context.mode === "tui") {
      context.ui.setHeader((_tui, theme) => new AtevaHeaderComponent(theme, uiState));
      context.ui.setFooter(
        (_tui, theme, footerData) =>
          new AtevaFooterComponent(context, theme, footerData, uiState),
      );
      context.ui.setEditorComponent(
        (tui, editorTheme, keybindings) => new AtevaEditor(tui, editorTheme, keybindings),
      );
    }

    await syncSessionCatalog(options, context);

    if (!context.model) return;
    const reference = `${context.model.provider}/${context.model.id}`;
    options.subagentInvoker.setRouting({
      provider: context.model.provider,
      model: reference,
    });

    try {
      const config = await options.configStore.load();
      const configured = parseConfiguredModelReference(config.provider, config.model);
      const configuredModelExists = configured
        ? context.modelRegistry.find(configured.provider, configured.modelId) !== undefined
        : false;
      if (configuredModelExists) return;

      await options.configStore.save({
        ...config,
        provider: context.model.provider,
        model: reference,
      });
    } catch (error) {
      context.ui.notify(
        `ATEVA Agent selected ${reference}, but could not repair the saved default model: ${errorMessage(error)}`,
        "warning",
      );
    }
  });

  pi.on("model_select", async (event, context) => {
    const reference = `${event.model.provider}/${event.model.id}`;
    uiState.modelReference = reference;
    refreshHeader(context);
    options.subagentInvoker.setRouting({
      provider: event.model.provider,
      model: reference,
    });
    try {
      const config = await options.configStore.load();
      await options.configStore.save({
        ...config,
        provider: event.model.provider,
        model: reference,
      });
    } catch (error) {
      context.ui.notify(
        `Model changed for this session, but ATEVA Agent could not save the default: ${errorMessage(error)}`,
        "warning",
      );
    }
  });

  pi.on("thinking_level_select", async (event, context) => {
    uiState.thinkingLevel = event.level;
    refreshHeader(context);
    try {
      const config = await options.configStore.load();
      await options.configStore.save({ ...config, thinkingLevel: event.level });
    } catch (error) {
      context.ui.notify(
        `Thinking level changed for this session, but the default was not saved: ${errorMessage(error)}`,
        "warning",
      );
    }
  });

  pi.on("turn_end", async (_event, context) => {
    await syncSessionCatalog(options, context);
  });
}

function parseConfiguredModelReference(
  provider: string | undefined,
  model: string | undefined,
): { provider: string; modelId: string } | undefined {
  const normalizedModel = model?.trim();
  if (!normalizedModel) return undefined;

  const normalizedProvider = provider?.trim();
  if (normalizedProvider) {
    const canonicalPrefix = `${normalizedProvider}/`;
    const modelId = normalizedModel.toLowerCase().startsWith(canonicalPrefix.toLowerCase())
      ? normalizedModel.slice(canonicalPrefix.length)
      : normalizedModel;
    return modelId ? { provider: normalizedProvider, modelId } : undefined;
  }

  const separator = normalizedModel.indexOf("/");
  if (separator > 0) {
    return {
      provider: normalizedModel.slice(0, separator),
      modelId: normalizedModel.slice(separator + 1),
    };
  }
  return undefined;
}

async function chooseAgent(
  registry: AgentRegistry,
  context: ExtensionCommandContext,
): Promise<string | undefined> {
  const profiles = registry.list();
  const labels = profiles.map(
    (profile) => `${profile.id} — ${profile.displayName}: ${profile.description}`,
  );
  const selected = await context.ui.select("Select ATEVA Agent profile", labels);
  const index = selected === undefined ? -1 : labels.indexOf(selected);
  return index < 0 ? undefined : profiles[index]?.id;
}

async function runWorkflowCommand(
  pi: ExtensionAPI,
  options: AtevaPiExtensionOptions,
  rawArguments: string,
  context: ExtensionCommandContext,
): Promise<void> {
  const args = parseCommandArguments(rawArguments);
  let reference = args.shift();
  let record: WorkflowRecord;

  if (!reference) {
    const records = (await discoverWorkflows(
      options.configStore.paths,
      context.cwd,
      options.registry,
      options.maxWorkflowSteps,
    )).filter((candidate) => candidate.definition !== undefined);
    if (records.length === 0) {
      context.ui.notify(
        "No workflows were found in the global or project .ateva-agent/workflows directory.",
        "warning",
      );
      return;
    }
    const labels = records.map((candidate) => {
      const definition = candidate.definition!;
      return `${definition.metadata.name} — ${definition.metadata.displayName} (${definition.metadata.version})`;
    });
    const selected = await context.ui.select("Run ATEVA workflow", labels);
    const index = selected === undefined ? -1 : labels.indexOf(selected);
    if (index < 0 || !records[index]) return;
    record = records[index];
    reference = record.definition!.metadata.name;
  } else {
    record = await resolveWorkflow(
      reference,
      options.configStore.paths,
      context.cwd,
      options.registry,
      options.maxWorkflowSteps,
    );
  }

  if (!record.definition) {
    throw new Error(record.error ?? `Workflow '${reference}' is invalid.`);
  }

  const inputs = parseWorkflowInputs(record.definition, args);
  const workflowName = record.definition.metadata.name;
  const runtime = options.runtime ?? new AtevaRuntimeFactory(options.configStore);
  const runner = options.workflowRunner ?? runWorkflowWithEngine;
  const model = context.model
    ? `${context.model.provider}/${context.model.id}`
    : undefined;

  context.ui.setStatus("ateva-workflow", `workflow: ${workflowName} · starting`);
  context.ui.notify(`Starting workflow ${workflowName}.`, "info");
  try {
    const result = await runner({
      definition: record.definition,
      cwd: context.cwd,
      inputs,
      registry: options.registry,
      runtime,
      maxConcurrentAgents: options.maxConcurrentAgents,
      runsFile: options.configStore.paths.workflowRunsFile,
      ...(context.model ? { provider: context.model.provider } : {}),
      ...(model ? { model } : {}),
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      onEvent: (event) => updateWorkflowStatus(context, workflowName, event),
    });

    pi.sendMessage(
      {
        customType: "ateva.workflow.result",
        content: formatWorkflowResult(result),
        display: true,
        details: result,
      },
      { triggerTurn: false },
    );
    context.ui.notify(
      `Workflow ${workflowName} ${result.status}.`,
      result.status === "succeeded" ? "info" : "warning",
    );
  } finally {
    context.ui.setStatus("ateva-workflow", undefined);
  }
}

function updateWorkflowStatus(
  context: ExtensionCommandContext,
  workflowName: string,
  event: WorkflowEvent,
): void {
  if (event.type === "ateva.workflow.step.started") {
    context.ui.setStatus(
      "ateva-workflow",
      `workflow: ${workflowName} · ${event.stepId}`,
    );
  } else if (event.type === "ateva.workflow.step.retrying") {
    context.ui.setStatus(
      "ateva-workflow",
      `workflow: ${workflowName} · retry ${event.stepId}`,
    );
  }
}

function formatWorkflowResult(result: WorkflowRunResult): string {
  const lines = [
    `## Workflow ${result.workflowName}`,
    "",
    `Status: ${result.status}`,
    `Run: ${result.runId}`,
  ];
  if (result.output) {
    lines.push("", "### Output", "");
    lines.push(
      typeof result.output.value === "string"
        ? result.output.value
        : JSON.stringify(result.output.value, null, 2),
    );
  }
  const failures = Object.values(result.steps).filter(
    (step) => step.error !== undefined,
  );
  if (failures.length > 0) {
    lines.push("", "### Step errors", "");
    for (const step of failures) {
      lines.push(`- ${step.stepId}: ${step.error!.message}`);
    }
  }
  return lines.join("\n");
}

function parseCommandArguments(input: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;

  for (const character of input.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (current) {
        result.push(current);
        current = "";
      }
    } else {
      current += character;
    }
  }

  if (escaped) current += "\\";
  if (quote) throw new Error("Unterminated quote in workflow arguments.");
  if (current) result.push(current);
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
async function runWorkflowHistoryCommand(
  pi: ExtensionAPI,
  options: AtevaPiExtensionOptions,
  context: ExtensionCommandContext,
): Promise<void> {
  const store = new WorkflowRunStore(options.configStore.paths.workflowRunsFile);
  let runs;
  try {
    runs = store.list({ limit: 500 });
  } finally {
    store.close();
  }
  const action = await context.ui.custom<WorkflowHistoryAction>((tui, theme, _keybindings, done) =>
    new WorkflowHistoryComponent(runs, theme, tui, done)
  );
  if (action.type !== "resume" || !action.runId) return;
  const confirmed = await context.ui.confirm(
    "Resume workflow checkpoint",
    "An interrupted step may have performed side effects before its last checkpoint. Resume and allow that unfinished step to run again?",
  );
  if (!confirmed) return;

  const reader = new WorkflowRunStore(options.configStore.paths.workflowRunsFile);
  let stored;
  try {
    stored = reader.get(action.runId);
  } finally {
    reader.close();
  }
  if (!stored) throw new Error(`Unknown ATEVA workflow run: ${action.runId}`);
  const runtime = options.runtime ?? new AtevaRuntimeFactory(options.configStore);
  const runner = options.workflowRunner ?? runWorkflowWithEngine;
  const model = context.model ? `${context.model.provider}/${context.model.id}` : undefined;
  context.ui.setStatus("ateva-workflow", `workflow: ${stored.snapshot.workflowName} · resuming`);
  try {
    const result = await runner({
      definition: stored.definition,
      cwd: stored.cwd,
      inputs: stored.inputs,
      registry: options.registry,
      runtime,
      maxConcurrentAgents: options.maxConcurrentAgents,
      runsFile: options.configStore.paths.workflowRunsFile,
      resumeRun: stored,
      confirmSideEffects: true,
      ...(context.model ? { provider: context.model.provider } : {}),
      ...(model ? { model } : {}),
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      onEvent: (event) => updateWorkflowStatus(context, stored.snapshot.workflowName, event),
    });
    pi.sendMessage({
      customType: "ateva.workflow.result",
      content: formatWorkflowResult(result),
      display: true,
      details: result,
    }, { triggerTurn: false });
  } finally {
    context.ui.setStatus("ateva-workflow", undefined);
  }
}
async function runSessionCenterCommand(
  pi: ExtensionAPI,
  options: AtevaPiExtensionOptions,
  context: ExtensionCommandContext,
): Promise<void> {
  const sessions = new SessionService(options.configStore.paths);
  const isGlobalWorkspace = sameProjectPath(
    context.cwd,
    options.configStore.paths.globalWorkspaceDir,
  );
  const currentProject = isGlobalWorkspace ? undefined : resolveProjectInfo(context.cwd);
  let state: SessionCenterState = defaultSessionCenterState(
    currentProject?.id ?? GLOBAL_PROJECT_KEY,
  );
  try {
    while (true) {
      await sessions.reconcile();
      const action = await context.ui.custom<SessionCenterAction>((tui, theme, _keybindings, done) =>
        new SessionCenterComponent(
          sessions.list({ archived: "all", limit: 5_000 }),
          sessions.listProjects(),
          theme,
          tui,
          done,
          state,
          context.sessionManager.getSessionId(),
          currentProject
            ? { key: currentProject.id, label: currentProject.name }
            : undefined,
        ),
      );
      state = action.state;
      if (action.type === "close") return;

      if (action.type === "new") {
        const result = await context.newSession({
          withSession: async (replacement) => {
            replacement.ui.notify("Started a new conversation in this workspace.", "info");
          },
        });
        if (!result.cancelled) return;
        continue;
      }

      const session = action.sessionId ? sessions.catalog.get(action.sessionId) : undefined;
      if (!session) {
        context.ui.notify("That conversation no longer exists.", "warning");
        continue;
      }

      try {
        if (action.type === "resume") {
          if (session.id === context.sessionManager.getSessionId()) {
            context.ui.notify("That conversation is already active.", "info");
            return;
          }
          sessions.markOpened(session.id);
          const result = await context.switchSession(session.sessionFile, {
            withSession: async (replacement) => {
              replacement.ui.notify("Resumed " + session.title + ".", "info");
            },
          });
          if (!result.cancelled) return;
        } else if (action.type === "archive") {
          sessions.archive(session.id);
          context.ui.notify("Archived " + session.title + ".", "info");
        } else if (action.type === "restore") {
          sessions.restore(session.id);
          context.ui.notify("Restored " + session.title + ".", "info");
        } else if (action.type === "rename") {
          const title = await context.ui.input("Rename conversation", session.title);
          if (title === undefined) continue;
          if (session.id === context.sessionManager.getSessionId()) {
            const normalized = title.trim();
            if (!normalized) throw new Error("Session title cannot be empty.");
            pi.setSessionName(normalized);
            sessions.catalog.rename(session.id, normalized);
          } else {
            sessions.rename(session.id, title);
          }
          context.ui.notify("Conversation renamed.", "info");
        } else if (action.type === "delete") {
          const result = await deleteSessionFromCenter(sessions, session, context);
          if (result === "replaced") return;
          if (result === "cancelled") {
            state.selectedSessionId = session.id;
            continue;
          }
        }
      } catch (error) {
        if (action.type === "delete") state.selectedSessionId = session.id;
        context.ui.notify("Session action failed: " + errorMessage(error), "error");
      }
    }
  } finally {
    sessions.close();
  }
}

export type SessionCenterDeleteResult = "deleted" | "replaced" | "cancelled";

export async function deleteSessionFromCenter(
  sessions: Pick<SessionService, "delete">,
  session: Pick<AtevaSessionRecord, "id" | "title">,
  context: Pick<ExtensionCommandContext, "newSession" | "sessionManager" | "ui">,
): Promise<SessionCenterDeleteResult> {
  if (session.id !== context.sessionManager.getSessionId()) {
    await sessions.delete(session.id);
    context.ui.notify("Deleted " + session.title + ".", "info");
    return "deleted";
  }

  const result = await context.newSession({
    withSession: async (replacement) => {
      try {
        await sessions.delete(session.id);
        replacement.ui.notify(
          "Deleted " + session.title + ". Started a new conversation.",
          "info",
        );
      } catch (error) {
        replacement.ui.notify(
          "Started a new conversation, but deleting " +
            session.title +
            " failed: " +
            errorMessage(error),
          "error",
        );
      }
    },
  });
  return result.cancelled ? "cancelled" : "replaced";
}

async function syncSessionCatalog(
  options: AtevaPiExtensionOptions,
  context: ExtensionContext,
): Promise<void> {
  const sessions = new SessionService(options.configStore.paths);
  try {
    await sessions.reconcile();
    const sessionId = context.sessionManager.getSessionId();
    if (sessions.catalog.get(sessionId)) sessions.markOpened(sessionId);
  } catch (error) {
    context.ui.notify(
      "Session catalog update failed: " + errorMessage(error),
      "warning",
    );
  } finally {
    sessions.close();
  }
}

