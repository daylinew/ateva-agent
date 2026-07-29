import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { BRAND } from "../brand.js";
import {
  reduceToolOutput,
  type ToolOutputReductionPolicy,
} from "./tool-output-reduction.js";

interface McpStdioServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface McpHttpServer {
  url: string;
  headers?: Record<string, string>;
}

type McpServerConfig = McpStdioServer | McpHttpServer;

interface McpConfigDocument {
  mcpServers: Record<string, McpServerConfig>;
}

interface ConnectedServer {
  client: Client;
  config: McpServerConfig;
}
export interface McpProxyRequest {
  action: "list" | "search" | "schema" | "invoke" | "auth_check";
  server?: string;
  query?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
}


export interface McpProxyOptions {
  configFile: string;
  cwd: string;
  timeoutMs: number;
  artifactsDir: string;
  reductionPolicy: ToolOutputReductionPolicy;
}
interface McpProxyDetails {
  action: "list" | "search" | "schema" | "invoke" | "auth_check";
  evidencePath?: string;
  reducer?: string;
}


const McpProxyParameters = Type.Object(
  {
    action: Type.Union([
      Type.Literal("list"),
      Type.Literal("search"),
      Type.Literal("schema"),
      Type.Literal("invoke"),
      Type.Literal("auth_check"),
    ]),
    server: Type.Optional(Type.String({ minLength: 1 })),
    query: Type.Optional(Type.String()),
    tool: Type.Optional(Type.String({ minLength: 1 })),
    arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);

export class McpProxyManager {
  readonly #options: McpProxyOptions;
  readonly #connections = new Map<string, ConnectedServer>();

  constructor(options: McpProxyOptions) {
    this.#options = options;
  }

  createTool(): ToolDefinition {
    return defineTool<typeof McpProxyParameters, McpProxyDetails>({
      name: "ateva_mcp_proxy",
      label: "ATEVA MCP Proxy",
      description:
        "Lazily discover and invoke tools from MCP servers configured in the user-level ATEVA mcp.json. Use list/search first, request schema only for a selected server/tool, then invoke.",
      promptSnippet:
        "Use ateva_mcp_proxy for lazy MCP discovery so upstream tool schemas do not fill the context window.",
      parameters: McpProxyParameters,
      executionMode: "sequential",
      execute: async (toolCallId, params, signal) => {
        const result = await this.request(params, signal);
        const raw = JSON.stringify(result, null, 2);
        const reduction = reduceToolOutput(
          raw,
          this.#options.reductionPolicy,
          `mcp ${params.action} ${params.server ?? ""} ${params.tool ?? ""}`,
        );
        if (!reduction) {
          return { content: [{ type: "text", text: raw }], details: { action: params.action } };
        }
        const evidencePath = await persistMcpEvidence(
          this.#options.artifactsDir,
          toolCallId,
          raw,
        );
        return {
          content: [{
            type: "text",
            text: [
              "[ATEVA MCP proxy result reduced deterministically]",
              `Evidence: ${evidencePath}`,
              "",
              reduction.body,
            ].join("\n"),
          }],
          details: { action: params.action, evidencePath, reducer: reduction.reducer },
        };
      },
    });
  }

  async request(
    params: McpProxyRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return await this.#execute(params, signal);
  }

  async close(): Promise<void> {
    await Promise.allSettled(
      [...this.#connections.values()].map(({ client }) => client.close()),
    );
    this.#connections.clear();
  }

  async #execute(
    params: McpProxyRequest,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const configured = await loadMcpConfig(this.#options.configFile);
    if (params.action === "list") {
      return {
        servers: Object.entries(configured.mcpServers).map(([name, server]) => ({
          name,
          transport: "url" in server ? "streamable-http" : "stdio",
        })),
      };
    }

    if (params.action === "search") {
      const query = params.query?.trim().toLowerCase() ?? "";
      const matches: unknown[] = [];
      for (const serverName of Object.keys(configured.mcpServers)) {
        const client = await this.#connect(serverName, configured);
        const response = await client.listTools(undefined, this.#requestOptions(signal));
        for (const tool of response.tools) {
          const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
          if (!query || haystack.includes(query)) {
            matches.push({
              server: serverName,
              name: tool.name,
              description: tool.description,
            });
          }
        }
      }
      return { query, matches };
    }

    const serverName = requireParameter(params.server, "server", params.action);
    const client = await this.#connect(serverName, configured);

    if (params.action === "auth_check") {
      const tools = await client.listTools(undefined, this.#requestOptions(signal));
      return { server: serverName, ok: true, toolCount: tools.tools.length };
    }

    const tools = await client.listTools(undefined, this.#requestOptions(signal));
    if (params.action === "schema") {
      const selected = params.tool
        ? tools.tools.filter((tool) => tool.name === params.tool)
        : tools.tools;
      return {
        server: serverName,
        tools: selected.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
        })),
      };
    }

    const toolName = requireParameter(params.tool, "tool", params.action);
    if (!tools.tools.some((tool) => tool.name === toolName)) {
      throw new Error(`MCP tool '${toolName}' is not advertised by server '${serverName}'.`);
    }
    return client.callTool(
      { name: toolName, arguments: params.arguments ?? {} },
      undefined,
      this.#requestOptions(signal),
    );
  }

  async #connect(
    name: string,
    document: McpConfigDocument,
  ): Promise<Client> {
    const existing = this.#connections.get(name);
    if (existing) return existing.client;
    const config = document.mcpServers[name];
    if (!config) throw new Error(`Unknown MCP server: ${name}`);

    const client = new Client(
      { name: BRAND.cliName, version: BRAND.version },
      { capabilities: {} },
    );
    const transport = "url" in config
      ? new StreamableHTTPClientTransport(new URL(config.url), {
          ...(config.headers
            ? { requestInit: { headers: config.headers } }
            : {}),
        })
      : new StdioClientTransport({
          command: config.command,
          ...(config.args ? { args: config.args } : {}),
          ...(config.env
            ? { env: { ...safeInheritedEnvironment(), ...config.env } }
            : {}),
          cwd: resolveConfiguredCwd(this.#options.cwd, config.cwd),
          stderr: "pipe",
        });

    await client.connect(transport as unknown as Parameters<Client["connect"]>[0]);
    this.#connections.set(name, { client, config });
    return client;
  }

  #requestOptions(signal: AbortSignal | undefined): {
    timeout: number;
    signal?: AbortSignal;
  } {
    return {
      timeout: this.#options.timeoutMs,
      ...(signal ? { signal } : {}),
    };
  }
}

async function loadMcpConfig(path: string): Promise<McpConfigDocument> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (isNotFound(error)) return { mcpServers: {} };
    throw new Error(`Cannot load MCP configuration ${path}: ${errorMessage(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ATEVA MCP configuration must be a JSON object.");
  }
  const rawServers = (parsed as Record<string, unknown>).mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) {
    throw new Error("ATEVA MCP configuration requires an mcpServers object.");
  }
  const mcpServers: Record<string, McpServerConfig> = {};
  for (const [name, raw] of Object.entries(rawServers)) {
    mcpServers[name] = parseServerConfig(name, raw);
  }
  return { mcpServers };
}

function parseServerConfig(name: string, value: unknown): McpServerConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`MCP server '${name}' must be an object.`);
  }
  const input = value as Record<string, unknown>;
  if (typeof input.url === "string" && input.url.trim()) {
    const url = new URL(input.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`MCP server '${name}' URL must use http or https.`);
    }
    return {
      url: url.toString(),
      ...(input.headers !== undefined
        ? { headers: parseStringRecord(input.headers, `${name}.headers`) }
        : {}),
    };
  }
  if (typeof input.command !== "string" || !input.command.trim()) {
    throw new Error(`MCP server '${name}' requires command or url.`);
  }
  const args = input.args === undefined ? undefined : parseStringArray(input.args, `${name}.args`);
  const env = input.env === undefined ? undefined : parseStringRecord(input.env, `${name}.env`);
  if (input.cwd !== undefined && typeof input.cwd !== "string") {
    throw new Error(`MCP server '${name}'.cwd must be a string.`);
  }
  return {
    command: input.command,
    ...(args ? { args } : {}),
    ...(env ? { env } : {}),
    ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
  };
}

function parseStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${field} must be an array of strings.`);
  }
  return value;
}

function parseStringRecord(value: unknown, field: string): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${field} must be an object of strings.`);
  }
  const entries = Object.entries(value);
  if (!entries.every(([, item]) => typeof item === "string")) {
    throw new Error(`${field} values must all be strings.`);
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function safeInheritedEnvironment(): Record<string, string> {
  const names = process.platform === "win32"
    ? ["APPDATA", "LOCALAPPDATA", "PATH", "PATHEXT", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"]
    : ["HOME", "LANG", "PATH", "SHELL", "TERM", "TMPDIR", "USER"];
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

function resolveConfiguredCwd(workspace: string, configured: string | undefined): string {
  if (!configured) return workspace;
  return isAbsolute(configured) ? configured : resolve(workspace, configured);
}

async function persistMcpEvidence(
  artifactsDir: string,
  toolCallId: string,
  text: string,
): Promise<string> {
  const timestamp = new Date();
  const directory = join(artifactsDir, "mcp-output", timestamp.toISOString().slice(0, 10));
  await mkdir(directory, { recursive: true });
  const safeCallId = toolCallId.replace(/[^A-Za-z0-9_-]/gu, "-").slice(0, 48) || "mcp";
  const path = join(
    directory,
    `${timestamp.toISOString().replace(/[:.]/gu, "-")}-${safeCallId}-${randomUUID().slice(0, 8)}.json`,
  );
  await writeFile(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return path;
}

function requireParameter(
  value: string | undefined,
  field: string,
  action: string,
): string {
  if (!value?.trim()) throw new Error(`MCP action '${action}' requires ${field}.`);
  return value;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

