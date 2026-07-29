import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";

import type { AgentRegistry } from "../agents/registry.js";
import { BRAND } from "../brand.js";
import type { AtevaConfig, ThinkingLevel } from "../config/types.js";
import {
  applyGoalPlanMutation,
  emptyGoalPlanState,
  formatGoalPlanState,
  type AtevaGoalPlanMutation,
  type AtevaGoalPlanState,
} from "../runtime/goal-plan.js";
import { createPlanningPrompt, parseManualPlan } from "../runtime/goal-plan-extension.js";
import type { AtevaSessionEvent } from "../runtime/events.js";
import type {
  AtevaPromptResult,
  AtevaSessionHandle,
  CreateAtevaSessionOptions,
  RunAgentOptions,
} from "../runtime/types.js";
import { SubagentOrchestrator } from "../subagents/orchestrator.js";
import { RuntimeSubagentInvoker } from "../subagents/runtime-invoker.js";
import { createSubagentTool } from "../subagents/tool.js";
import { chooseModel } from "./model-selector.js";

export interface InteractiveWriter {
  write(text: string): void;
}

export interface InteractiveRuntime {
  runAgent(options: RunAgentOptions): Promise<AtevaPromptResult>;
  createSession(options: CreateAtevaSessionOptions): Promise<AtevaSessionHandle>;
}

export interface InteractiveTerminal {
  readLine(prompt: string): Promise<string | undefined>;
  cancelPendingRead(): void;
  onInterrupt(listener: () => void): () => void;
  clear(): void;
  close(): void;
}

export interface InteractiveContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: InteractiveWriter;
  stderr: InteractiveWriter;
  config: AtevaConfig;
  registry: AgentRegistry;
  runtime: InteractiveRuntime;
}

export interface InteractiveSessionOptions {
  agentId?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  persistSession?: boolean;
}

interface SessionState {
  agentId: string;
  provider?: string;
  model?: string;
  thinkingLevel: ThinkingLevel;
  persistSession: boolean;
}

interface SessionBinding {
  state: SessionState;
  session: AtevaSessionHandle;
  subagentInvoker: RuntimeSubagentInvoker;
  goalPlan: AtevaGoalPlanState;
}

const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function createNodeInteractiveTerminal(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): InteractiveTerminal {
  const terminal = isTtyStream(input) && isTtyStream(output);
  const readline = createInterface({ input, output, terminal });
  const queuedLines: string[] = [];
  let closed = false;
  let pendingRead: ((value: string | undefined) => void) | undefined;

  const settlePendingRead = (value: string | undefined): void => {
    const resolve = pendingRead;
    pendingRead = undefined;
    resolve?.(value);
  };
  readline.on("line", (line) => {
    if (pendingRead) settlePendingRead(line);
    else queuedLines.push(line);
  });
  readline.on("close", () => {
    closed = true;
    settlePendingRead(undefined);
  });

  return {
    async readLine(prompt) {
      const queuedLine = queuedLines.shift();
      if (queuedLine !== undefined) return queuedLine;
      if (closed) return undefined;
      if (pendingRead) throw new Error("ATEVA Agent already has a pending terminal read.");

      return await new Promise<string | undefined>((resolve) => {
        pendingRead = resolve;
        if (terminal) {
          readline.setPrompt(prompt);
          readline.prompt();
        }
      });
    },
    onInterrupt(listener) {
      readline.on("SIGINT", listener);
      return () => readline.off("SIGINT", listener);
    },
    cancelPendingRead() {
      settlePendingRead(undefined);
    },
    clear() {
      if (terminal) output.write("\u001B[2J\u001B[0;0H");
    },
    close() {
      if (closed) return;
      closed = true;
      settlePendingRead(undefined);
      readline.close();
    },
  };
}

export async function runInteractiveSession(
  context: InteractiveContext,
  options: InteractiveSessionOptions = {},
  terminal: InteractiveTerminal = createNodeInteractiveTerminal(),
): Promise<number> {
  let binding: SessionBinding | undefined;
  let sawDelta = false;
  let prompting = false;
  let promptInterrupted = false;
  let exitRequested = false;
  let forceExitCurrentPrompt: (() => void) | undefined;
  let cancelActiveCommand: (() => void) | undefined;

  const removeInterruptListener = terminal.onInterrupt(() => {
    if (cancelActiveCommand) {
      context.stdout.write("\n");
      cancelActiveCommand();
      return;
    }
    if (!prompting || !binding) {
      exitRequested = true;
      context.stdout.write("\n");
      terminal.close();
      return;
    }
    if (promptInterrupted) {
      exitRequested = true;
      context.stderr.write("[ATEVA Agent] Force-closing the interactive session.\n");
      terminal.close();
      forceExitCurrentPrompt?.();
      return;
    }
    promptInterrupted = true;
    context.stderr.write("\n[ATEVA Agent] Cancelling the current request...\n");
    void binding.session.abort().catch((error: unknown) => {
      context.stderr.write(`[ATEVA Agent] Cancel failed: ${sanitizeInteractiveError(error)}\n`);
    });
  });

  try {
    binding = await createBinding(
      context,
      resolveInitialState(context.config, options),
      () => {
        sawDelta = true;
      },
    );
    if (exitRequested) return 0;

    printBanner(context, binding);
    while (!exitRequested) {
      const line = await terminal.readLine(`ateva-agent[${binding.state.agentId}]> `);
      if (line === undefined) break;
      let input = line.trim();
      if (!input) continue;

      if (input.startsWith("//")) {
        input = input.slice(1);
      } else if (input.startsWith("/") && !input.toLowerCase().startsWith("/skill:")) {
        try {
          const commandResult = await handleCommand(
            input,
            context,
            binding,
            terminal,
            () => {
              sawDelta = true;
            },
            (cancel) => {
              cancelActiveCommand = cancel;
            },
          );
          if (commandResult.action === "exit") break;
          if (commandResult.binding) binding = commandResult.binding;
          if (commandResult.prompt) input = commandResult.prompt;
          else continue;
        } catch (error) {
          context.stderr.write(`ATEVA Agent: ${sanitizeInteractiveError(error)}\n`);
          continue;
        }
      }

      sawDelta = false;
      promptInterrupted = false;
      prompting = true;
      const forcedExit = new Promise<{ kind: "forced-exit" }>((resolve) => {
        forceExitCurrentPrompt = () => resolve({ kind: "forced-exit" });
      });
      const promptOutcome = binding.session.prompt(input).then(
        (result) => ({ kind: "result" as const, result }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      try {
        const outcome = await Promise.race([promptOutcome, forcedExit]);
        if (outcome.kind === "forced-exit") continue;
        if (outcome.kind === "error") throw outcome.error;
        if (promptInterrupted) {
          context.stderr.write("[ATEVA Agent] Request cancelled.\n");
        } else if (!sawDelta) {
          context.stdout.write(`${outcome.result.output}\n`);
        } else {
          context.stdout.write("\n");
        }
      } catch (error) {
        if (promptInterrupted) {
          context.stderr.write("[ATEVA Agent] Request cancelled.\n");
        } else {
          context.stderr.write(`ATEVA Agent: ${sanitizeInteractiveError(error)}\n`);
        }
      } finally {
        forceExitCurrentPrompt = undefined;
        prompting = false;
        promptInterrupted = false;
      }
    }
  } finally {
    removeInterruptListener();
    terminal.close();
    binding?.session.dispose();
  }
  return 0;
}

async function createBinding(
  context: InteractiveContext,
  state: SessionState,
  markDelta: () => void,
): Promise<SessionBinding> {
  const profile = context.registry.require(state.agentId);
  const subagentInvoker = new RuntimeSubagentInvoker({
    cwd: context.cwd,
    registry: context.registry,
    runtime: context.runtime,
    parentProfile: profile,
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY ? { apiKey: context.env.ATEVA_AGENT_API_KEY } : {}),
  });
  const subagentTool = createSubagentTool(
    new SubagentOrchestrator(subagentInvoker, { maxConcurrency: context.config.maxParallelAgents }),
  );
  const session = await context.runtime.createSession({
    cwd: context.cwd,
    profile,
    customTools: [subagentTool],
    thinkingLevel: state.thinkingLevel,
    persistSession: state.persistSession,
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(context.env.ATEVA_AGENT_API_KEY ? { apiKey: context.env.ATEVA_AGENT_API_KEY } : {}),
    onEvent: (event) => forwardEvent(event, context, markDelta),
  });
  return {
    state,
    session,
    subagentInvoker,
    goalPlan: session.getGoalPlanState?.() ?? emptyGoalPlanState(),
  };
}

async function replaceBinding(
  context: InteractiveContext,
  current: SessionBinding,
  nextState: SessionState,
  message: string,
  markDelta: () => void,
): Promise<SessionBinding> {
  const next = await createBinding(context, nextState, markDelta);
  current.session.dispose();
  context.stdout.write(`${message} Session ${next.session.sessionId}.\n`);
  return next;
}

type CommandResult =
  | { action: "continue"; binding?: SessionBinding; prompt?: string }
  | { action: "exit" };

async function handleCommand(
  input: string,
  context: InteractiveContext,
  binding: SessionBinding,
  terminal: InteractiveTerminal,
  markDelta: () => void,
  setActiveCommandCancel: (cancel: (() => void) | undefined) => void,
): Promise<CommandResult> {
  const [rawName, ...args] = input.slice(1).trim().split(/\s+/u);
  const name = rawName?.toLowerCase() ?? "";

  if (name === "exit" || name === "quit") {
    context.stdout.write("Goodbye from ATEVA Agent.\n");
    return { action: "exit" };
  }
  if (name === "help") {
    requireNoArguments(name, args);
    context.stdout.write(interactiveHelpText());
    return { action: "continue" };
  }
  if (name === "agents") {
    requireNoArguments(name, args);
    for (const agent of context.registry.list()) {
      const marker = agent.id === binding.state.agentId ? "*" : " ";
      context.stdout.write(`${marker} ${agent.id} — ${agent.description}\n`);
    }
    return { action: "continue" };
  }
  if (name === "status") {
    requireNoArguments(name, args);
    printStatus(context, binding);
    return { action: "continue" };
  }
  if (name === "clear") {
    requireNoArguments(name, args);
    terminal.clear();
    printBanner(context, binding);
    return { action: "continue" };
  }
  if (name === "new") {
    requireNoArguments(name, args);
    return {
      action: "continue",
      binding: await replaceBinding(
        context,
        binding,
        binding.state,
        "Started a new conversation.",
        markDelta,
      ),
    };
  }
  if (name === "agent") {
    if (args.length !== 1 || !args[0]) throw new Error("Usage: /agent <agent-id>");
    context.registry.require(args[0]);
    if (args[0] === binding.state.agentId) {
      context.stdout.write(`Agent ${args[0]} is already active.\n`);
      return { action: "continue" };
    }
    return {
      action: "continue",
      binding: await replaceBinding(
        context,
        binding,
        { ...binding.state, agentId: args[0] },
        `Switched to agent ${args[0]}.`,
        markDelta,
      ),
    };
  }
  if (name === "model") {
    const initialQuery = args.join(" ").trim();
    const currentReference = binding.session.modelReference ?? binding.state.model;
    const selected = await chooseModel({
      terminal,
      stdout: context.stdout,
      stderr: context.stderr,
      loadCatalog: () => binding.session.refreshModels(),
      setActiveCancel: setActiveCommandCancel,
      ...(currentReference ? { currentReference } : {}),
      ...(initialQuery ? { initialQuery } : {}),
    });
    if (!selected) {
      context.stdout.write("Model selection cancelled.\n");
      return { action: "continue" };
    }
    return {
      action: "continue",
      binding: await switchInteractiveModel(context, binding, selected.reference),
    };
  }
  if (name === "goal") {
    const raw = args.join(" ").trim();
    const current = currentGoalPlan(binding);
    if (!raw || raw.toLowerCase() === "show") {
      context.stdout.write(`${formatGoalPlanState(current)}\n`);
      return { action: "continue" };
    }
    const lower = raw.toLowerCase();
    const mutation: AtevaGoalPlanMutation = lower === "clear"
      ? { action: "clear_goal" }
      : lower === "complete"
        ? { action: "complete_goal" }
        : {
            action: "set_goal",
            objective: lower.startsWith("set ") ? raw.slice(4).trim() : raw,
          };
    const next = updateBindingGoalPlan(binding, mutation);
    context.stdout.write(`${formatGoalPlanState(next.goalPlan)}\n`);
    return { action: "continue", binding: next };
  }
  if (name === "plan") {
    const raw = args.join(" ").trim();
    const lower = raw.toLowerCase();
    const current = currentGoalPlan(binding);
    if (lower === "show" || (!raw && current.plan.length > 0)) {
      context.stdout.write(`${formatGoalPlanState(current)}\n`);
      return { action: "continue" };
    }
    if (lower === "clear") {
      const next = updateBindingGoalPlan(binding, { action: "clear_plan" });
      context.stdout.write(`${formatGoalPlanState(next.goalPlan)}\n`);
      return { action: "continue", binding: next };
    }
    if (lower.startsWith("set ")) {
      const next = updateBindingGoalPlan(binding, {
        action: "set_plan",
        steps: parseManualPlan(raw.slice(4)),
      });
      context.stdout.write(`${formatGoalPlanState(next.goalPlan)}\n`);
      return { action: "continue", binding: next };
    }
    if (!current.goal) {
      throw new Error("No active goal. Set one with /goal <objective> before creating a plan.");
    }
    const guidance = lower.startsWith("create ") ? raw.slice(7).trim() : raw;
    return {
      action: "continue",
      prompt: createPlanningPrompt(current, guidance),
    };
  }
  if (name === "thinking") {
    if (args.length === 0) {
      context.stdout.write(`Thinking: ${binding.session.thinkingLevel}\n`);
      return { action: "continue" };
    }
    if (args.length !== 1 || !THINKING_LEVELS.has(args[0] as ThinkingLevel)) {
      throw new Error("Usage: /thinking off|minimal|low|medium|high|xhigh|max");
    }
    const thinkingLevel = args[0] as ThinkingLevel;
    binding.session.setThinkingLevel(thinkingLevel);
    const appliedThinkingLevel = binding.session.thinkingLevel;
    context.stdout.write(
      `Thinking level set to ${appliedThinkingLevel}; conversation context preserved.\n`,
    );
    return {
      action: "continue",
      binding: {
        ...binding,
        state: { ...binding.state, thinkingLevel: appliedThinkingLevel },
      },
    };
  }

  context.stderr.write(`ATEVA Agent: Unknown interactive command '/${name}'. Type /help.\n`);
  return { action: "continue" };
}

function printBanner(context: InteractiveContext, binding: SessionBinding): void {
  context.stdout.write(`${BRAND.productName} ${BRAND.version} — interactive coding agent\n`);
  context.stdout.write(`Workspace: ${context.cwd}\n`);
  context.stdout.write(
    `Agent: ${binding.state.agentId} · Model: ${binding.session.modelReference ?? binding.state.model ?? "automatic selection"}\n`,
  );
  context.stdout.write("Type your request, or /help for commands. Ctrl+C cancels a running request or model selection; at the main prompt it exits.\n");
}

function printStatus(context: InteractiveContext, binding: SessionBinding): void {
  context.stdout.write(`Product: ${BRAND.productName} ${BRAND.version}\n`);
  context.stdout.write(`Workspace: ${context.cwd}\n`);
  context.stdout.write(`Session: ${binding.session.sessionId}\n`);
  context.stdout.write(`Agent: ${binding.state.agentId}\n`);
  const modelReference = binding.session.modelReference ?? binding.state.model;
  const provider = (modelReference ? providerFromModel(modelReference) : undefined) ?? binding.state.provider;
  context.stdout.write(`Provider: ${provider ?? "automatic selection"}\n`);
  context.stdout.write(`Model: ${modelReference ?? "automatic selection"}\n`);
  context.stdout.write(`Thinking: ${binding.session.thinkingLevel}\n`);
  context.stdout.write(`Persistence: ${binding.state.persistSession ? "on" : "off"}\n`);
  context.stdout.write(`Goal: ${currentGoalPlan(binding).goal?.objective ?? "not set"}\n`);
}

export function interactiveHelpText(): string {
  return `Interactive commands:\n  /help                       Show this command list\n  /status                     Show session, model, workspace, and goal\n  /goal [objective]           Show or set the session goal; also supports complete/clear\n  /plan [create|show|clear]   Generate or manage the goal plan; use set with | separated steps\n  /skill:<name> [args]        Invoke a loaded Agent Skill\n  /agents                     List agent profiles (* is active)\n  /agent <id>                 Switch agent and start a new conversation\n  /model [search]             Refresh and choose a model; save it as default\n  /thinking <level>           Change thinking level and preserve conversation context\n  /new                        Start a new conversation with current settings\n  /clear                      Clear the terminal display\n  /exit, /quit                Exit ATEVA Agent\n  //text                      Send a prompt that starts with '/'\n`;
}

async function switchInteractiveModel(
  context: InteractiveContext,
  binding: SessionBinding,
  reference: string,
): Promise<SessionBinding> {
  let savedAsDefault = true;
  let persistenceError: unknown;
  try {
    await binding.session.setModel(reference);
  } catch (error) {
    const appliedReference = binding.session.modelReference;
    if (!appliedReference || appliedReference.toLowerCase() !== reference.toLowerCase()) {
      throw error;
    }
    savedAsDefault = false;
    persistenceError = error;
  }

  const selectedModel = binding.session.modelReference ?? reference;
  const provider = providerFromModel(selectedModel) ?? binding.state.provider;
  binding.subagentInvoker.setRouting({
    ...(provider ? { provider } : {}),
    model: selectedModel,
  });

  if (savedAsDefault) {
    if (provider) context.config.provider = provider;
    context.config.model = selectedModel;
    context.stdout.write(
      `Switched to model ${selectedModel}; conversation context preserved. Saved as default.\n`,
    );
  } else {
    context.stdout.write(
      `Switched to model ${selectedModel}; conversation context preserved. Default model was not saved.\n`,
    );
    context.stderr.write(`[ATEVA Agent] ${sanitizeInteractiveError(persistenceError)}\n`);
  }

  return {
    ...binding,
    state: {
      ...binding.state,
      ...(provider ? { provider } : {}),
      model: selectedModel,
      thinkingLevel: binding.session.thinkingLevel,
    },
  };
}

function forwardEvent(
  event: AtevaSessionEvent,
  context: InteractiveContext,
  markDelta: () => void,
): void {
  if (event.type === "ateva.message.delta") {
    markDelta();
    context.stdout.write(event.text);
  } else if (event.type === "ateva.session.notice") {
    context.stderr.write(`[ATEVA Agent] ${sanitizeInteractiveError(event.message)}\n`);
  } else if (event.type === "ateva.tool.started") {
    context.stderr.write(`[tool] ${event.toolName}\n`);
  }
}

function currentGoalPlan(binding: SessionBinding): AtevaGoalPlanState {
  return binding.session.getGoalPlanState?.() ?? binding.goalPlan;
}

function updateBindingGoalPlan(
  binding: SessionBinding,
  mutation: AtevaGoalPlanMutation,
): SessionBinding {
  const goalPlan = binding.session.updateGoalPlan?.(mutation)
    ?? applyGoalPlanMutation(currentGoalPlan(binding), mutation);
  return { ...binding, goalPlan };
}
function requireNoArguments(command: string, args: readonly string[]): void {
  if (args.length > 0) throw new Error(`Usage: /${command}`);
}

function providerFromModel(model: string): string | undefined {
  const separator = model.indexOf("/");
  return separator > 0 ? model.slice(0, separator) : undefined;
}

function resolveInitialState(
  config: AtevaConfig,
  options: InteractiveSessionOptions,
): SessionState {
  const explicitModelProvider = options.model ? providerFromModel(options.model) : undefined;
  if (
    options.provider &&
    explicitModelProvider &&
    options.provider.toLowerCase() !== explicitModelProvider.toLowerCase()
  ) {
    throw new Error(
      `Provider '${options.provider}' conflicts with model reference '${options.model}'.`,
    );
  }

  const provider = options.provider ?? explicitModelProvider;
  return {
    agentId: options.agentId ?? config.defaultAgent,
    ...(provider ? { provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    thinkingLevel: options.thinkingLevel ?? config.thinkingLevel,
    persistSession: options.persistSession ?? config.sessionPersistence,
  };
}

function isTtyStream(stream: unknown): boolean {
  return typeof stream === "object" && stream !== null && "isTTY" in stream && stream.isTTY === true;
}


function sanitizeInteractiveError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, BRAND.productName);
}
