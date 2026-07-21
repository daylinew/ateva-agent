import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";

import {
  PROTOCOL_VERSION,
  agent,
  ndJsonStream,
  type AgentApp,
  type AgentContext,
  type ContentBlock,
  type SessionUpdate,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk";

import type { AgentProfile } from "../agents/types.js";
import { BRAND } from "../brand.js";
import type { ThinkingLevel } from "../config/types.js";
import type { AtevaSessionEvent } from "../runtime/events.js";
import type {
  AtevaSessionHandle,
  CreateAtevaSessionOptions,
} from "../runtime/types.js";

export interface AcpRuntime {
  createSession(options: CreateAtevaSessionOptions): Promise<AtevaSessionHandle>;
}

export interface AtevaAcpAgentOptions {
  runtime: AcpRuntime;
  profile: AgentProfile;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  apiKey?: string;
  persistSession?: boolean;
  stderr?: { write(text: string): void };
}

export interface AcpStdioOptions extends AtevaAcpAgentOptions {
  input?: Readable;
  output?: Writable;
}

interface AcpSessionState {
  id: string;
  cwd: string;
  handle: AtevaSessionHandle;
  client: AgentContext | undefined;
  messageId: string | undefined;
  busy: boolean;
  cancelled: boolean;
  sawMessage: boolean;
  updates: Promise<void>;
}

export class AtevaAcpAgent {
  readonly app: AgentApp;
  readonly #options: AtevaAcpAgentOptions;
  readonly #sessions = new Map<string, AcpSessionState>();
  #disposed = false;

  constructor(options: AtevaAcpAgentOptions) {
    this.#options = options;
    this.app = agent({ name: BRAND.productName })
      .onRequest("initialize", ({ params }) => ({
        protocolVersion: params.protocolVersion === PROTOCOL_VERSION
          ? params.protocolVersion
          : PROTOCOL_VERSION,
        agentCapabilities: {
          promptCapabilities: { embeddedContext: true },
          sessionCapabilities: { close: {} },
        },
        agentInfo: { name: BRAND.productName, version: BRAND.version },
      }))
      .onRequest("session/new", async ({ params, client }) => {
        this.#assertActive();
        if (!isAbsolute(params.cwd)) {
          throw new Error("ACP session cwd must be an absolute path.");
        }
        if (params.additionalDirectories?.length) {
          throw new Error("ATEVA Agent does not support ACP additionalDirectories yet.");
        }
        if (params.mcpServers.length > 0) {
          throw new Error("ATEVA Agent does not advertise ACP-managed MCP servers.");
        }
        const cwd = resolve(params.cwd);
        const info = await stat(cwd);
        if (!info.isDirectory()) throw new Error(`ACP session cwd is not a directory: ${cwd}`);

        let state: AcpSessionState | undefined;
        const handle = await this.#options.runtime.createSession({
          cwd,
          contextRoot: cwd,
          profile: this.#options.profile,
          onEvent: (event) => {
            if (state) this.#forwardEvent(state, event);
          },
          ...(this.#options.provider ? { provider: this.#options.provider } : {}),
          ...(this.#options.model ? { model: this.#options.model } : {}),
          ...(this.#options.thinkingLevel ? { thinkingLevel: this.#options.thinkingLevel } : {}),
          ...(this.#options.apiKey ? { apiKey: this.#options.apiKey } : {}),
          ...(this.#options.persistSession !== undefined
            ? { persistSession: this.#options.persistSession }
            : {}),
        });
        state = {
          id: handle.sessionId,
          cwd,
          handle,
          client,
          messageId: undefined,
          busy: false,
          cancelled: false,
          sawMessage: false,
          updates: Promise.resolve(),
        };
        this.#sessions.set(state.id, state);
        return { sessionId: state.id };
      })
      .onRequest("session/prompt", async ({ params, client, signal }) => {
        const state = this.#requireSession(params.sessionId);
        if (state.busy) throw new Error(`ACP session '${state.id}' is already processing a prompt.`);
        const prompt = promptToText(params.prompt);
        if (!prompt.trim()) throw new Error("ACP prompt must contain text or a resource reference.");

        state.busy = true;
        state.cancelled = false;
        state.sawMessage = false;
        state.client = client;
        state.messageId = randomUUID();
        const onAbort = () => {
          state.cancelled = true;
          void state.handle.abort();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await state.handle.prompt(prompt);
          if (result.output && !state.sawMessage) {
            this.#forwardEvent(state, {
              type: "ateva.message.delta",
              sessionId: state.handle.sessionId,
              text: result.output,
            });
          }
          return { stopReason: mapStopReason(result.stopReason) };
        } catch (error) {
          if (state.cancelled || signal.aborted) return { stopReason: "cancelled" as const };
          throw new Error(sanitizeProtocolError(error));
        } finally {
          signal.removeEventListener("abort", onAbort);
          await state.updates;
          state.busy = false;
          state.client = undefined;
          state.messageId = undefined;
        }
      })
      .onNotification("session/cancel", async ({ params }) => {
        const state = this.#sessions.get(params.sessionId);
        if (!state) return;
        state.cancelled = true;
        await state.handle.abort();
      })
      .onRequest("session/close", async ({ params }) => {
        await this.#closeSession(params.sessionId);
        return {};
      });
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const ids = [...this.#sessions.keys()];
    await Promise.all(ids.map(async (id) => this.#closeSession(id)));
  }

  async #closeSession(sessionId: string): Promise<void> {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    this.#sessions.delete(sessionId);
    state.cancelled = true;
    await state.handle.abort().catch(() => undefined);
    state.handle.dispose();
  }

  #forwardEvent(state: AcpSessionState, event: AtevaSessionEvent): void {
    let update: SessionUpdate | undefined;
    if (event.type === "ateva.message.delta") {
      state.sawMessage = true;
      update = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: event.text },
        ...(state.messageId ? { messageId: state.messageId } : {}),
      };
    } else if (event.type === "ateva.session.notice") {
      update = {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: event.message },
      };
    } else if (event.type === "ateva.tool.started") {
      update = {
        sessionUpdate: "tool_call",
        toolCallId: event.toolCallId,
        title: event.toolName,
        kind: toolKind(event.toolName),
        status: "in_progress",
        rawInput: event.input,
      };
    } else if (event.type === "ateva.tool.updated") {
      update = {
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        status: "in_progress",
        rawOutput: event.partialResult,
      };
    } else if (event.type === "ateva.tool.completed") {
      update = {
        sessionUpdate: "tool_call_update",
        toolCallId: event.toolCallId,
        status: event.isError ? "failed" : "completed",
        rawOutput: event.result,
      };
    }
    if (!update || !state.client) return;
    const client = state.client;
    state.updates = state.updates
      .then(async () => client.notify("session/update", { sessionId: state.id, update }))
      .catch((error: unknown) => {
        this.#options.stderr?.write(
          `[${BRAND.productName}] ACP update failed: ${sanitizeProtocolError(error)}\n`,
        );
      });
  }

  #requireSession(sessionId: string): AcpSessionState {
    this.#assertActive();
    const state = this.#sessions.get(sessionId);
    if (!state) throw new Error(`Unknown ACP session: ${sessionId}`);
    return state;
  }

  #assertActive(): void {
    if (this.#disposed) throw new Error("ATEVA Agent ACP adapter is disposed.");
  }
}

export async function runAcpStdio(options: AcpStdioOptions): Promise<void> {
  const adapter = new AtevaAcpAgent(options);
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stream = ndJsonStream(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    Readable.toWeb(input) as ReadableStream<Uint8Array>,
  );
  const connection = adapter.app.connect(stream);
  try {
    await connection.closed;
  } finally {
    await adapter.dispose();
  }
}

export function promptToText(blocks: readonly ContentBlock[]): string {
  return blocks.map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "resource_link") {
      const description = block.description ? `\nDescription: ${block.description}` : "";
      return `[Resource link: ${block.name}\nURI: ${block.uri}${description}]`;
    }
    if (block.type === "resource") {
      if ("text" in block.resource) {
        return `[Embedded resource: ${block.resource.uri}]\n${block.resource.text}`;
      }
      throw new Error(`ACP binary resource is not supported: ${block.resource.uri}`);
    }
    throw new Error(`ACP ${block.type} prompt content is not supported by ATEVA Agent.`);
  }).join("\n\n");
}

function mapStopReason(reason: string | undefined): StopReason {
  if (reason === "length") return "max_tokens";
  if (reason === "aborted") return "cancelled";
  return "end_turn";
}

function toolKind(name: string): ToolKind {
  if (name === "read") return "read";
  if (name === "edit" || name === "write") return "edit";
  if (name === "grep" || name === "find" || name === "ls" || name === "lsp") return "search";
  if (name === "bash") return "execute";
  if (name === "subagent") return "think";
  return "other";
}

function sanitizeProtocolError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/@earendil-works\/pi-[a-z-]+/giu, "ATEVA Agent engine")
    .replace(/\bPI_/gu, "ATEVA_AGENT_")
    .replace(/\.pi(?=[\\/])/giu, ".ateva-agent")
    .replace(/\bpi\b/giu, BRAND.productName);
}