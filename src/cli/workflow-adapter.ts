import { AgentRegistry } from "../agents/registry.js";
import { AtevaRuntimeFactory } from "../runtime/ateva-runtime.js";
import { createBuiltinWorkflowRoleRegistry, roleFromAgentProfile } from "../workflow/builtin-roles.js";
import { AtevaWorkflowEngine } from "../workflow/engine.js";
import { AtevaRuntimeAgentExecutor } from "../workflow/runtime-agent-executor.js";
import { WorkflowRunStore, type StoredWorkflowRun } from "../workflow/run-store.js";
import type {
  JsonValue,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowRunResult,
} from "../workflow/types.js";

export interface WorkflowExecutionOptions {
  definition: WorkflowDefinition;
  cwd: string;
  inputs: Record<string, JsonValue>;
  registry: AgentRegistry;
  runtime: Pick<AtevaRuntimeFactory, "runAgent">;
  maxConcurrentAgents: number;
  provider?: string;
  model?: string;
  apiKey?: string;
  onEvent?: (event: WorkflowEvent) => void;
  runsFile?: string;
  resumeRun?: StoredWorkflowRun;
  confirmSideEffects?: boolean;
}

export type WorkflowRunner = (options: WorkflowExecutionOptions) => Promise<WorkflowRunResult>;

export const runWorkflowWithEngine: WorkflowRunner = async (options) => {
  const roles = createBuiltinWorkflowRoleRegistry();
  for (const profile of options.registry.list()) roles.set(roleFromAgentProfile(profile));

  const executor = new AtevaRuntimeAgentExecutor({
    runtime: options.runtime,
    profiles: options.registry,
    persistSession: false,
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
  });
  const runStore = options.runsFile ? new WorkflowRunStore(options.runsFile) : undefined;
  const engine = new AtevaWorkflowEngine({
    executor,
    roles,
    maxConcurrentAgents: options.maxConcurrentAgents,
    ...(runStore ? { runStore } : {}),
  });
  const handle = options.resumeRun
    ? engine.resume(options.resumeRun, {
        confirmSideEffects: options.confirmSideEffects ?? false,
      })
    : engine.start(options.definition, {
        cwd: options.cwd,
        inputs: options.inputs,
      });
  const unsubscribe = options.onEvent ? handle.subscribe(options.onEvent) : undefined;
  try {
    return await handle.result;
  } finally {
    unsubscribe?.();
    runStore?.close();
  }
};
