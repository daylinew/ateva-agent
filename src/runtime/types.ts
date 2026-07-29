import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { AgentProfile } from "../agents/types.js";
import type { ThinkingLevel } from "../config/types.js";
import type { AtevaSessionEventListener } from "./events.js";
import type {
  AtevaGoalPlanMutation,
  AtevaGoalPlanState,
} from "./goal-plan.js";

export type AtevaResourcePolicyMode = "default" | "isolated";

export interface CreateAtevaSessionOptions {
  cwd: string;
  /** Root used to resolve the profile's explicitly allowlisted project rules. */
  contextRoot?: string;
  profile: AgentProfile;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  apiKey?: string;
  persistSession?: boolean;
  customTools?: ToolDefinition[];
  onEvent?: AtevaSessionEventListener;
  /** Isolated mode disables repository instructions, Skills, context tools, and MCP. */
  resourcePolicyMode?: AtevaResourcePolicyMode;
}

export interface AtevaPromptResult {
  sessionId: string;
  agentId: string;
  output: string;
  provider?: string;
  model?: string;
  stopReason?: string;
}

export interface AtevaModelInfo {
  reference: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

export interface AtevaModelCatalog {
  models: readonly AtevaModelInfo[];
  error?: string;
}

export interface RunAgentOptions extends Omit<CreateAtevaSessionOptions, "profile"> {
  task: string;
  profile: AgentProfile;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Reopen a durable AgentHarness transcript after an interrupted process. */
  resumeSessionId?: string;
}

export interface AtevaSessionHandle {
  readonly sessionId: string;
  readonly agentId: string;
  readonly modelReference: string | undefined;
  readonly thinkingLevel: ThinkingLevel;
  readonly modelsJsonError: string | undefined;
  prompt(text: string): Promise<AtevaPromptResult>;
  refreshModels(): Promise<AtevaModelCatalog>;
  setModel(reference: string): Promise<void>;
  setThinkingLevel(level: ThinkingLevel): void;
  /** Session-scoped interactive goal/plan controls. */
  getGoalPlanState?(): AtevaGoalPlanState;
  updateGoalPlan?(mutation: AtevaGoalPlanMutation): AtevaGoalPlanState;
  abort(): Promise<void>;
  dispose(): void;
}
