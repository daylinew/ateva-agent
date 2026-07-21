import { BUILTIN_AGENT_PROFILES } from "../agents/builtins.js";
import type { AgentProfile } from "../agents/types.js";
import { InMemoryRoleRegistry } from "./registry.js";
import { ATEVA_WORKFLOW_API_VERSION, type RoleDefinition } from "./types.js";

export const BUILTIN_WORKFLOW_ROLES: readonly RoleDefinition[] = Object.freeze(
  BUILTIN_AGENT_PROFILES.map((profile) => deepFreeze(roleFromAgentProfile(profile))),
);

export function createBuiltinWorkflowRoleRegistry(): InMemoryRoleRegistry {
  return new InMemoryRoleRegistry(BUILTIN_WORKFLOW_ROLES);
}

export function roleFromAgentProfile(profile: AgentProfile): RoleDefinition {
  const role: RoleDefinition = {
    apiVersion: ATEVA_WORKFLOW_API_VERSION,
    kind: "AgentRole",
    metadata: {
      name: profile.id,
      displayName: profile.displayName,
      version: "1.0.0",
    },
    spec: {
      description: profile.description,
      instructions: profile.systemPrompt,
      tools: [...profile.tools],
      defaultTimeoutMs: profile.timeoutMs,
    },
  };

  if (profile.model !== undefined) {
    const separator = profile.model.indexOf("/");
    role.spec.model =
      separator > 0
        ? {
            provider: profile.model.slice(0, separator),
            name: profile.model.slice(separator + 1),
            ...(profile.thinkingLevel !== undefined &&
            ["off", "low", "medium", "high"].includes(profile.thinkingLevel)
              ? {
                  thinking: profile.thinkingLevel as "off" | "low" | "medium" | "high",
                }
              : {}),
          }
        : { provider: "auto", name: profile.model };
  }
  return role;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}
