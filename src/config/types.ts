export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ContextToolsMode = "off" | "additive" | "replace";
export type ToolExecutionDecision = "allow" | "ask" | "deny";
export type SandboxMode = "host" | "docker" | "podman";

export interface AtevaConfig {
  provider?: string;
  model?: string;
  thinkingLevel: ThinkingLevel;
  defaultAgent: string;
  maxParallelAgents: number;
  maxWorkflowSteps: number;
  sessionPersistence: boolean;
  automaticCodeVerification: boolean;
  allowProjectAgents: boolean;
  toolOutputCompression: boolean;
  toolOutputCompressionThresholdBytes: number;
  toolOutputCompressionTargetBytes: number;
  contextToolsMode: ContextToolsMode;
  shellCommandPolicy: ToolExecutionDecision;
  shellAskNonInteractive: Exclude<ToolExecutionDecision, "ask">;
  mcpProxyEnabled: boolean;
  mcpProxyTimeoutMs: number;
  harnessMaxTurns: number;
  harnessMaxToolCalls: number;
  harnessMaxRepeatedToolCalls: number;
  harnessMaxNoProgressTurns: number;
  harnessHeartbeatIntervalMs: number;
  harnessWatchdogTimeoutMs: number;
  harnessMaxDurationMs: number;
  sandboxMode: SandboxMode;
  sandboxImage: string;
  telemetry: false;
}

export const DEFAULT_CONFIG: Readonly<AtevaConfig> = Object.freeze({
  thinkingLevel: "medium",
  defaultAgent: "coder",
  maxParallelAgents: 4,
  maxWorkflowSteps: 64,
  sessionPersistence: true,
  automaticCodeVerification: true,
  allowProjectAgents: false,
  toolOutputCompression: true,
  toolOutputCompressionThresholdBytes: 16 * 1024,
  toolOutputCompressionTargetBytes: 8 * 1024,
  contextToolsMode: "additive",
  shellCommandPolicy: "allow",
  shellAskNonInteractive: "deny",
  mcpProxyEnabled: false,
  mcpProxyTimeoutMs: 10_000,
  harnessMaxTurns: 256,
  harnessMaxToolCalls: 2_048,
  harnessMaxRepeatedToolCalls: 12,
  harnessMaxNoProgressTurns: 8,
  harnessHeartbeatIntervalMs: 15_000,
  harnessWatchdogTimeoutMs: 10 * 60_000,
  harnessMaxDurationMs: 24 * 60 * 60_000,
  sandboxMode: "host",
  sandboxImage: "node:22-bookworm-slim",
  telemetry: false,
});

const THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const CONTEXT_TOOLS_MODES = new Set<ContextToolsMode>(["off", "additive", "replace"]);
const TOOL_EXECUTION_DECISIONS = new Set<ToolExecutionDecision>(["allow", "ask", "deny"]);
const SANDBOX_MODES = new Set<SandboxMode>(["host", "docker", "podman"]);

export function parseConfig(value: unknown): AtevaConfig {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("ATEVA Agent configuration must be a JSON object.");
  }

  const input = value as Record<string, unknown>;
  const thinkingLevel = input.thinkingLevel ?? DEFAULT_CONFIG.thinkingLevel;
  if (typeof thinkingLevel !== "string" || !THINKING_LEVELS.has(thinkingLevel as ThinkingLevel)) {
    throw new Error(`Invalid thinkingLevel: ${String(thinkingLevel)}`);
  }

  const defaultAgent = input.defaultAgent ?? DEFAULT_CONFIG.defaultAgent;
  if (typeof defaultAgent !== "string" || defaultAgent.trim() === "") {
    throw new Error("defaultAgent must be a non-empty string.");
  }

  const toolOutputCompressionThresholdBytes = parsePositiveInteger(
    input.toolOutputCompressionThresholdBytes,
    DEFAULT_CONFIG.toolOutputCompressionThresholdBytes,
    "toolOutputCompressionThresholdBytes",
    4 * 1024,
    1024 * 1024,
  );
  const toolOutputCompressionTargetBytes = parsePositiveInteger(
    input.toolOutputCompressionTargetBytes,
    DEFAULT_CONFIG.toolOutputCompressionTargetBytes,
    "toolOutputCompressionTargetBytes",
    2 * 1024,
    256 * 1024,
  );
  if (toolOutputCompressionTargetBytes >= toolOutputCompressionThresholdBytes) {
    throw new Error(
      "toolOutputCompressionTargetBytes must be smaller than toolOutputCompressionThresholdBytes.",
    );
  }
  const contextToolsMode = parseEnum(
    input.contextToolsMode,
    DEFAULT_CONFIG.contextToolsMode,
    "contextToolsMode",
    CONTEXT_TOOLS_MODES,
  );
  const shellCommandPolicy = parseEnum(
    input.shellCommandPolicy,
    DEFAULT_CONFIG.shellCommandPolicy,
    "shellCommandPolicy",
    TOOL_EXECUTION_DECISIONS,
  );
  const shellAskNonInteractive = parseEnum(
    input.shellAskNonInteractive,
    DEFAULT_CONFIG.shellAskNonInteractive,
    "shellAskNonInteractive",
    new Set(["allow", "deny"] as const),
  );

  return {
    ...(typeof input.provider === "string" && input.provider.trim() ? { provider: input.provider.trim() } : {}),
    ...(typeof input.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
    thinkingLevel: thinkingLevel as ThinkingLevel,
    defaultAgent: defaultAgent.trim(),
    maxParallelAgents: parsePositiveInteger(
      input.maxParallelAgents,
      DEFAULT_CONFIG.maxParallelAgents,
      "maxParallelAgents",
      1,
      8,
    ),
    maxWorkflowSteps: parsePositiveInteger(
      input.maxWorkflowSteps,
      DEFAULT_CONFIG.maxWorkflowSteps,
      "maxWorkflowSteps",
      1,
      256,
    ),
    sessionPersistence: parseBoolean(input.sessionPersistence, DEFAULT_CONFIG.sessionPersistence, "sessionPersistence"),
    automaticCodeVerification: parseBoolean(
      input.automaticCodeVerification,
      DEFAULT_CONFIG.automaticCodeVerification,
      "automaticCodeVerification",
    ),
    allowProjectAgents: parseBoolean(input.allowProjectAgents, DEFAULT_CONFIG.allowProjectAgents, "allowProjectAgents"),
    toolOutputCompression: parseBoolean(
      input.toolOutputCompression,
      DEFAULT_CONFIG.toolOutputCompression,
      "toolOutputCompression",
    ),
    toolOutputCompressionThresholdBytes,
    toolOutputCompressionTargetBytes,
    contextToolsMode,
    shellCommandPolicy,
    shellAskNonInteractive,
    mcpProxyEnabled: parseBoolean(
      input.mcpProxyEnabled,
      DEFAULT_CONFIG.mcpProxyEnabled,
      "mcpProxyEnabled",
    ),
    mcpProxyTimeoutMs: parsePositiveInteger(
      input.mcpProxyTimeoutMs,
      DEFAULT_CONFIG.mcpProxyTimeoutMs,
      "mcpProxyTimeoutMs",
      1_000,
      120_000,
    ),
    harnessMaxTurns: parsePositiveInteger(
      input.harnessMaxTurns,
      DEFAULT_CONFIG.harnessMaxTurns,
      "harnessMaxTurns",
      1,
      10_000,
    ),
    harnessMaxToolCalls: parsePositiveInteger(
      input.harnessMaxToolCalls,
      DEFAULT_CONFIG.harnessMaxToolCalls,
      "harnessMaxToolCalls",
      1,
      100_000,
    ),
    harnessMaxRepeatedToolCalls: parsePositiveInteger(
      input.harnessMaxRepeatedToolCalls,
      DEFAULT_CONFIG.harnessMaxRepeatedToolCalls,
      "harnessMaxRepeatedToolCalls",
      1,
      1_000,
    ),
    harnessMaxNoProgressTurns: parsePositiveInteger(
      input.harnessMaxNoProgressTurns,
      DEFAULT_CONFIG.harnessMaxNoProgressTurns,
      "harnessMaxNoProgressTurns",
      1,
      1_000,
    ),
    harnessHeartbeatIntervalMs: parsePositiveInteger(
      input.harnessHeartbeatIntervalMs,
      DEFAULT_CONFIG.harnessHeartbeatIntervalMs,
      "harnessHeartbeatIntervalMs",
      1_000,
      10 * 60_000,
    ),
    harnessWatchdogTimeoutMs: parsePositiveInteger(
      input.harnessWatchdogTimeoutMs,
      DEFAULT_CONFIG.harnessWatchdogTimeoutMs,
      "harnessWatchdogTimeoutMs",
      5_000,
      60 * 60_000,
    ),
    harnessMaxDurationMs: parsePositiveInteger(
      input.harnessMaxDurationMs,
      DEFAULT_CONFIG.harnessMaxDurationMs,
      "harnessMaxDurationMs",
      60_000,
      7 * 24 * 60 * 60_000,
    ),
    sandboxMode: parseEnum(
      input.sandboxMode,
      DEFAULT_CONFIG.sandboxMode,
      "sandboxMode",
      SANDBOX_MODES,
    ),
    sandboxImage: parseNonEmptyString(
      input.sandboxImage,
      DEFAULT_CONFIG.sandboxImage,
      "sandboxImage",
      256,
    ),
    telemetry: false,
  };
}

function parseNonEmptyString(
  value: unknown,
  fallback: string,
  field: string,
  maximum: number,
): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new Error(`${field} must be a non-empty string of at most ${maximum} characters.`);
  }
  return value.trim();
}

function parseEnum<T extends string>(
  value: unknown,
  fallback: T,
  field: string,
  values: ReadonlySet<T>,
): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !values.has(value as T)) {
    throw new Error(`${field} must be one of: ${[...values].join(", ")}.`);
  }
  return value as T;
}

function parsePositiveInteger(
  value: unknown,
  fallback: number,
  field: string,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`${field} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value as number;
}

function parseBoolean(value: unknown, fallback: boolean, field: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${field} must be a boolean.`);
  return value;
}
