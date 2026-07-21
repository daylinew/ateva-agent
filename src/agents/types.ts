import type { ThinkingLevel } from "../config/types.js";

export interface AgentContextPolicy {
  readonly projectRules?: readonly string[];
}

export interface AgentProfile {
  id: string;
  displayName: string;
  description: string;
  systemPrompt: string;
  readonly tools: readonly string[];
  model?: string;
  thinkingLevel?: ThinkingLevel;
  readonly contextPolicy?: AgentContextPolicy;
  timeoutMs: number;
}

export interface AgentProfileDocument {
  apiVersion: "ateva-agent/v1";
  kind: "AgentProfile";
  metadata: {
    name: string;
    displayName: string;
  };
  spec: {
    description: string;
    systemPrompt: string;
    tools?: readonly string[];
    model?: string;
    thinkingLevel?: ThinkingLevel;
    contextPolicy?: AgentContextPolicy;
    timeoutMs?: number;
  };
}
