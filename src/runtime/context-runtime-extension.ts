import {
  isToolCallEventType,
  type ExtensionContext,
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
    },
  };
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

