import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { AgentRegistry } from "../agents/registry.js";
import type { AgentProfile } from "../agents/types.js";
import { AtevaRuntimeFactory } from "../runtime/ateva-runtime.js";
import { renderSubagentTask, resolveSubagentTask } from "./contracts.js";
import type {
  SubagentInvocation,
  SubagentInvocationRequest,
  SubagentInvokeOptions,
  SubagentInvoker,
  SubagentTask,
} from "./types.js";

export interface RuntimeSubagentInvokerOptions {
  cwd: string;
  registry?: AgentRegistry;
  runtime?: Pick<AtevaRuntimeFactory, "runAgent">;
  provider?: string;
  model?: string;
  apiKey?: string;
  parentProfile?: Pick<AgentProfile, "model">;
}

export class RuntimeSubagentInvoker implements SubagentInvoker {
  readonly #cwd: string;
  readonly #registry: AgentRegistry;
  readonly #runtime: Pick<AtevaRuntimeFactory, "runAgent">;
  #provider: string | undefined;
  #model: string | undefined;
  readonly #apiKey: string | undefined;
  readonly #apiKeyProvider: string | undefined;
  #routingChanged = false;
  #canonicalWorkspacePromise: Promise<string> | undefined;

  constructor(options: RuntimeSubagentInvokerOptions) {
    this.#cwd = resolve(options.cwd);
    this.#registry = options.registry ?? new AgentRegistry();
    this.#runtime = options.runtime ?? new AtevaRuntimeFactory();
    const parentModel = options.model ?? options.parentProfile?.model;
    const parentModelProvider = providerForRouting(undefined, parentModel);
    const inheritedModelConflicts =
      options.model === undefined &&
      options.provider !== undefined &&
      parentModelProvider !== undefined &&
      options.provider.toLowerCase() !== parentModelProvider.toLowerCase();
    this.#provider = options.provider;
    this.#model = inheritedModelConflicts ? undefined : parentModel;
    this.#apiKey = options.apiKey;
    this.#apiKeyProvider = providerForRouting(this.#provider, this.#model)?.toLowerCase();
  }

  setRouting(
    routing: Pick<RuntimeSubagentInvokerOptions, "provider" | "model">,
  ): void {
    this.#provider = routing.provider;
    this.#model = routing.model;
    this.#routingChanged = true;
  }

  async invoke(
    options: SubagentInvokeOptions | SubagentInvocationRequest,
  ): Promise<SubagentInvocation> {
    const task = isResolvedInvocation(options)
      ? options
      : resolveSubagentTask(taskFromInvocationRequest(options));
    const cwd = await this.#resolveChildCwd(task.cwd);
    const contextRoot = await this.#canonicalWorkspace();
    const profile = this.#registry.require(task.agent);
    const profileModel = profile.model?.trim();
    const usesProfileModel = Boolean(profileModel);
    const provider = usesProfileModel ? undefined : this.#provider;
    const model = usesProfileModel ? undefined : this.#model;
    const profileProvider = providerForRouting(undefined, profileModel);
    const effectiveProvider = profileProvider ?? providerForRouting(provider, model);
    const apiKeyMatchesRouting = this.#apiKeyProvider
      ? effectiveProvider?.toLowerCase() === this.#apiKeyProvider
      : !this.#routingChanged && !profileProvider;
    const apiKey = this.#apiKey && apiKeyMatchesRouting ? this.#apiKey : undefined;
    const result = await this.#runtime.runAgent({
      cwd,
      contextRoot,
      profile,
      task: renderSubagentTask(task.packet, task.outputContract),
      persistSession: false,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(task.timeoutMs ? { timeoutMs: task.timeoutMs } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
    return { output: result.output, sessionId: result.sessionId };
  }

  async #resolveChildCwd(requested: string | undefined): Promise<string> {
    const candidate = resolve(this.#cwd, requested || ".");
    if (!isWithinDirectory(this.#cwd, candidate)) {
      throw new Error(`Subagent working directory must stay inside the workspace: ${requested}`);
    }

    const [workspace, canonicalCandidate] = await Promise.all([
      this.#canonicalWorkspace(),
      canonicalDirectory(candidate, "Subagent working directory"),
    ]);
    if (isWithinDirectory(workspace, canonicalCandidate)) return canonicalCandidate;
    throw new Error(`Subagent working directory resolves outside the workspace: ${requested ?? "."}`);
  }

  #canonicalWorkspace(): Promise<string> {
    this.#canonicalWorkspacePromise ??= canonicalDirectory(this.#cwd, "Subagent workspace");
    return this.#canonicalWorkspacePromise;
  }
}

function taskFromInvocationRequest(options: SubagentInvocationRequest): SubagentTask {
  return {
    agent: options.agent,
    ...(options.task !== undefined ? { task: options.task } : {}),
    ...(options.packet !== undefined ? { packet: options.packet } : {}),
    ...(options.outputContract !== undefined ? { outputContract: options.outputContract } : {}),
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
}

function isResolvedInvocation(
  options: SubagentInvokeOptions | SubagentInvocationRequest,
): options is SubagentInvokeOptions {
  return "inputKind" in options;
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

function isWithinDirectory(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return (
    pathFromRoot === "" ||
    (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot))
  );
}

async function canonicalDirectory(path: string, label: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(path);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      throw new Error(`${label} does not exist: ${path}`, { cause: error });
    }
    throw new Error(`${label} could not be resolved: ${path}`, { cause: error });
  }

  let information;
  try {
    information = await stat(canonical);
  } catch (error) {
    throw new Error(`${label} could not be inspected: ${path}`, { cause: error });
  }
  if (!information.isDirectory()) throw new Error(`${label} is not a directory: ${path}`);
  return canonical;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
