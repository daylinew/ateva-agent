import { AgentRegistry } from "../agents/registry.js";
import type { AgentProfile } from "../agents/types.js";
import type { AtevaSessionEvent } from "../runtime/events.js";
import { AtevaRuntimeFactory } from "../runtime/ateva-runtime.js";
import { WorkflowExecutionError } from "./errors.js";
import type {
  AgentExecutionContext,
  AgentExecutionRequest,
  AgentExecutionResult,
  AgentExecutor,
  JsonValue,
  RoleDefinition,
} from "./types.js";

export interface AtevaRuntimeAgentExecutorOptions {
  runtime?: Pick<AtevaRuntimeFactory, "runAgent">;
  profiles?: AgentRegistry;
  provider?: string;
  model?: string;
  apiKey?: string;
  persistSession?: boolean;
}

/** Internal adapter from the ATEVA Agent workflow contract to the embedded runtime. */
export class AtevaRuntimeAgentExecutor implements AgentExecutor {
  readonly #runtime: Pick<AtevaRuntimeFactory, "runAgent">;
  readonly #profiles: AgentRegistry;
  readonly #provider: string | undefined;
  readonly #model: string | undefined;
  readonly #apiKey: string | undefined;
  readonly #apiKeyProvider: string | undefined;
  readonly #persistSession: boolean;

  constructor(options: AtevaRuntimeAgentExecutorOptions = {}) {
    this.#runtime = options.runtime ?? new AtevaRuntimeFactory();
    this.#profiles = options.profiles ?? new AgentRegistry();
    this.#provider = options.provider;
    this.#model = options.model;
    this.#apiKey = options.apiKey;
    this.#apiKeyProvider = providerForRouting(options.provider, options.model)?.toLowerCase();
    this.#persistSession = options.persistSession ?? true;
  }

  async execute(
    request: AgentExecutionRequest,
    context: AgentExecutionContext,
  ): Promise<AgentExecutionResult> {
    const profile = this.#profiles.get(request.role.metadata.name) ?? profileFromRole(request.role);
    const profileModel = profile.model?.trim();
    const usesProfileModel = Boolean(profileModel);
    const provider = usesProfileModel ? undefined : this.#provider;
    const model = usesProfileModel ? undefined : this.#model;
    const profileProvider = providerForRouting(undefined, profileModel);
    const effectiveProvider = profileProvider ?? providerForRouting(provider, model);
    const apiKeyMatchesRouting = this.#apiKeyProvider
      ? effectiveProvider?.toLowerCase() === this.#apiKeyProvider
      : !profileProvider;
    const apiKey = this.#apiKey && apiKeyMatchesRouting ? this.#apiKey : undefined;
    try {
      const result = await this.#runtime.runAgent({
        cwd: request.cwd,
        profile,
        task: request.renderedTask,
        signal: context.signal,
        timeoutMs: request.role.spec.defaultTimeoutMs ?? profile.timeoutMs,
        persistSession: this.#persistSession,
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        ...(apiKey === undefined ? {} : { apiKey }),
        onEvent: (event) => forwardRuntimeEvent(event, context),
      });
      return { format: "text", value: result.output };
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason;
      throw new WorkflowExecutionError(
        runtimeErrorCode(error),
        error instanceof Error ? error.message : String(error),
        isRetryableRuntimeError(error),
      );
    }
  }
}

function providerForRouting(
  provider: string | undefined,
  model: string | undefined,
): string | undefined {
  if (provider?.trim()) return provider.trim();
  if (!model) return undefined;
  const separator = model.indexOf("/");
  if (separator <= 0) return undefined;
  return model.slice(0, separator).trim() || undefined;
}

function profileFromRole(role: RoleDefinition): AgentProfile {
  const profile: AgentProfile = {
    id: role.metadata.name,
    displayName: role.metadata.displayName,
    description: role.spec.description,
    systemPrompt: role.spec.instructions,
    tools: [...role.spec.tools],
    timeoutMs: role.spec.defaultTimeoutMs ?? 300_000,
  };
  if (role.spec.model !== undefined) {
    profile.model = `${role.spec.model.provider}/${role.spec.model.name}`;
    if (role.spec.model.thinking !== undefined) {
      profile.thinkingLevel = role.spec.model.thinking;
    }
  }
  return profile;
}

function forwardRuntimeEvent(
  event: AtevaSessionEvent,
  context: AgentExecutionContext,
): void {
  if (event.type === "ateva.message.delta") {
    context.emit({ type: "message.delta", data: { text: event.text } });
    return;
  }
  if (event.type === "ateva.tool.started") {
    context.emit({
      type: "tool.started",
      data: { toolCallId: event.toolCallId, toolName: event.toolName },
    });
    return;
  }
  if (event.type === "ateva.tool.updated") {
    context.emit({
      type: "tool.updated",
      data: { toolCallId: event.toolCallId, toolName: event.toolName },
    });
    return;
  }
  if (event.type === "ateva.tool.completed") {
    context.emit({
      type: "tool.completed",
      data: {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
      },
    });
    return;
  }
  if (event.type === "ateva.session.started") {
    const data: Record<string, JsonValue> = {
      sessionId: event.sessionId,
      agentId: event.agentId,
    };
    if (event.model !== undefined) data.model = event.model;
    context.emit({ type: "session.started", data });
  }
}

function runtimeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes("api key") || message.includes("unauthorized")) return "AUTHENTICATION_FAILED";
  if (message.includes("rate limit") || message.includes("429")) return "RATE_LIMITED";
  if (message.includes("timed out") || message.includes("timeout")) return "PROVIDER_TIMEOUT";
  if (message.includes("model") && message.includes("not")) return "MODEL_UNAVAILABLE";
  return "AGENT_RUNTIME_ERROR";
}

function isRetryableRuntimeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return [
    "rate limit",
    "429",
    "timeout",
    "timed out",
    "econnreset",
    "econnrefused",
    "service unavailable",
    "502",
    "503",
    "504",
  ].some((needle) => message.includes(needle));
}
