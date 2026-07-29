import {
  isToolCallEventType,
  type ExtensionContext,
  type ExtensionCommandContext,
  type InlineExtension,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

import type { AtevaConfig } from "../config/types.js";
import type { ToolPolicyEngine, ToolPolicyEvaluation } from "../policy/engine.js";
import {
  createAtevaContextTools,
  mapContextToolNames,
} from "./context-tools.js";
import { McpProxyManager } from "./mcp-proxy.js";
import {
  ToolOutputReductionController,
  toolOutputReductionPolicyFromConfig,
} from "./tool-output-reduction.js";

export interface AtevaContextRuntimeExtensionOptions {
  config: AtevaConfig;
  cwd: string;
  artifactsDir: string;
  mcpConfigFile: string;
  toolPolicy: ToolPolicyEngine;
}

export function createAtevaContextRuntimeExtension(
  options: AtevaContextRuntimeExtensionOptions,
): InlineExtension {
  const policy = toolOutputReductionPolicyFromConfig(options.config);
  const controller = new ToolOutputReductionController({
    policy,
    artifactsDir: options.artifactsDir,
  });
  const mcpProxy = options.config.mcpProxyEnabled
    ? new McpProxyManager({
        configFile: options.mcpConfigFile,
        cwd: options.cwd,
        timeoutMs: options.config.mcpProxyTimeoutMs,
        artifactsDir: options.artifactsDir,
        reductionPolicy: policy,
      })
    : undefined;

  return {
    name: "ateva-context-runtime",
    factory: (pi) => {
      if (options.config.contextToolsMode !== "off") {
        for (const tool of createAtevaContextTools({
          cwd: options.cwd,
          artifactsDir: options.artifactsDir,
          policy,
        })) {
          pi.registerTool(tool);
        }
      }
      if (mcpProxy) pi.registerTool(mcpProxy.createTool());

      pi.on("tool_call", async (event, context) => {
        const command = shellCommand(event);
        const evaluation = command === undefined
          ? options.toolPolicy.evaluate({ toolName: event.toolName, input: event.input })
          : options.toolPolicy.evaluateShellCommand(event.toolName, command, event.input).blocking?.evaluation
            ?? options.toolPolicy.evaluate({ toolName: event.toolName, command, input: event.input });
        const reason = await toolBlockReason(
          evaluation, formatToolInput(command, event.input), context, options.config,
        );
        return reason ? { block: true, reason } : undefined;
      });
      pi.on("user_bash", async (event, context) => {
        const evaluation = options.toolPolicy.evaluateShellCommand(
          "user_bash",
          event.command,
          { command: event.command },
        ).blocking?.evaluation ?? options.toolPolicy.evaluate({
          toolName: "user_bash",
          command: event.command,
          input: { command: event.command },
        });
        const reason = await toolBlockReason(evaluation, event.command, context, options.config);
        if (!reason) return undefined;
        return {
          result: {
            output: reason,
            exitCode: 126,
            cancelled: false,
            truncated: false,
          },
        };
      });

      pi.on("tool_result", async (event) => controller.handle(event));
      pi.on("session_start", async () => {
        const current = pi.getActiveTools();
        const mapped = mapContextToolNames(current, options.config.contextToolsMode);
        if (mcpProxy && !mapped.includes("ateva_mcp_proxy")) mapped.push("ateva_mcp_proxy");
        pi.setActiveTools(mapped);
      });
      pi.on("session_shutdown", async () => {
        await mcpProxy?.close();
      });

      pi.registerCommand("context-output", {
        description: "Show ATEVA context runtime diagnostics",
        handler: async (_args, context) => {
          context.ui.notify(
            [
              controller.formatStatus(),
              `Context tools: ${options.config.contextToolsMode}`,
              `Tool policy: ${options.toolPolicy.snapshot.mode} · ${options.toolPolicy.snapshot.ruleCount} rules`,
              `Policy source: ${options.toolPolicy.snapshot.loadedFromFile ? options.toolPolicy.snapshot.sourceFile : "built-in defaults"}`,
              `Legacy shell fallback: ${options.config.shellCommandPolicy}`,
              `MCP proxy: ${mcpProxy ? "enabled" : "disabled"}`,
              `MCP config: ${options.mcpConfigFile}`,
            ].join("\n"),
            controller.snapshot.lastError ? "warning" : "info",
          );
        },
      });
      pi.registerCommand("skills", {
        description: "List loaded Agent Skills; invoke one with /skill:<name>",
        handler: async (args, context) => {
          const query = args.trim().toLowerCase();
          const skills = (context.getSystemPromptOptions().skills ?? []).filter((skill) =>
            !query || `${skill.name} ${skill.description}`.toLowerCase().includes(query),
          );
          const message = skills.length === 0
            ? query
              ? `No loaded Skill matches '${args.trim()}'.`
              : "No Skills are loaded for this workspace."
            : [
                `Loaded Skills (${skills.length}):`,
                ...skills.map((skill) =>
                  `- ${skill.name} — ${skill.description}\n  Invoke: /skill:${skill.name}`,
                ),
              ].join("\n");
          context.ui.notify(message, skills.length > 0 ? "info" : "warning");
        },
      });
      pi.registerCommand("mcp", {
        description: "Show MCP proxy status or discover configured servers/tools",
        handler: async (args, context) => {
          await runMcpCommand(mcpProxy, args, context, options);
        },
      });
    },
  };
}
async function runMcpCommand(
  mcpProxy: McpProxyManager | undefined,
  rawArguments: string,
  context: ExtensionCommandContext,
  options: AtevaContextRuntimeExtensionOptions,
): Promise<void> {
  if (!mcpProxy) {
    context.ui.notify(
      [
        "MCP proxy is disabled.",
        "Enable it with: ateva-agent config set mcpProxyEnabled true",
        `Configuration: ${options.mcpConfigFile}`,
      ].join("\n"),
      "warning",
    );
    return;
  }

  const [rawAction = "list", ...rest] = rawArguments.trim().split(/\s+/u).filter(Boolean);
  const action = rawAction.toLowerCase();
  let request: Parameters<McpProxyManager["request"]>[0];
  if (action === "list" || action === "status") {
    request = { action: "list" };
  } else if (action === "search") {
    request = { action: "search", query: rest.join(" ") };
  } else if (action === "schema") {
    if (!rest[0]) throw new Error("Usage: /mcp schema <server> [tool]");
    request = {
      action: "schema",
      server: rest[0],
      ...(rest[1] ? { tool: rest[1] } : {}),
    };
  } else if (action === "auth" || action === "auth-check" || action === "auth_check") {
    if (!rest[0]) throw new Error("Usage: /mcp auth-check <server>");
    request = { action: "auth_check", server: rest[0] };
  } else {
    throw new Error("Usage: /mcp [list|search <query>|schema <server> [tool]|auth-check <server>]");
  }

  const result = await mcpProxy.request(request, context.signal);
  const body = JSON.stringify(result, null, 2);
  const maximum = 12_000;
  context.ui.notify(
    [
      "MCP proxy: enabled",
      `Configuration: ${options.mcpConfigFile}`,
      "",
      body.length > maximum ? `${body.slice(0, maximum)}\n…` : body,
    ].join("\n"),
    "info",
  );
}
async function toolBlockReason(
  evaluation: ToolPolicyEvaluation,
  details: string,
  context: ExtensionContext,
  config: AtevaConfig,
): Promise<string | undefined> {
  if (evaluation.decision === "allow") return undefined;
  if (evaluation.decision === "deny") return evaluation.reason;
  if (!context.hasUI) {
    return config.shellAskNonInteractive === "allow"
      ? undefined
      : `ATEVA tool policy requires confirmation for '${evaluation.canonicalToolName}', but no interactive UI is available.`;
  }
  const confirmed = await context.ui.confirm(
    `Confirm ${evaluation.canonicalToolName} tool`,
    details,
  );
  return confirmed ? undefined : `User declined the '${evaluation.canonicalToolName}' tool call.`;
}


function shellCommand(event: ToolCallEvent): string | undefined {
  if (isToolCallEventType("bash", event)) return event.input.command;
  if (isToolCallEventType<"ateva_shell", { command: string }>("ateva_shell", event)) {
    return event.input.command;
  }
  return undefined;
}

function formatToolInput(command: string | undefined, input: unknown): string {
  if (command !== undefined) return command;
  try {
    const value = JSON.stringify(input, null, 2) ?? String(input);
    return value.length > 4_000 ? value.slice(0, 4_000) + "\n…" : value;
  } catch {
    return String(input);
  }
}

