import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { client, type SessionNotification } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AtevaAcpAgent, promptToText, type AcpRuntime } from "../../src/acp/server.js";
import type { AgentProfile } from "../../src/agents/types.js";
import type { AtevaSessionEventListener } from "../../src/runtime/events.js";
import type { AtevaSessionHandle } from "../../src/runtime/types.js";

const directories: string[] = [];
const profile: AgentProfile = {
  id: "coder", displayName: "Coder", description: "Test profile",
  systemPrompt: "Test", tools: ["read"], timeoutMs: 30_000,
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA ACP adapter", () => {
  it("negotiates ACP v1 and streams messages and tool lifecycle updates", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateva-acp-"));
    directories.push(cwd);
    let listener: AtevaSessionEventListener | undefined;
    const dispose = vi.fn();
    const runtime: AcpRuntime = {
      async createSession(options) {
        listener = options.onEvent;
        return sessionHandle({
          dispose,
          async prompt() {
            listener?.({ type: "ateva.message.delta", sessionId: "s-1", text: "hello" });
            listener?.({
              type: "ateva.tool.started", sessionId: "s-1", toolCallId: "tool-1",
              toolName: "read", input: { path: "a.ts" },
            });
            listener?.({
              type: "ateva.tool.completed", sessionId: "s-1", toolCallId: "tool-1",
              toolName: "read", isError: false, result: "ok",
            });
            return { sessionId: "s-1", agentId: "coder", output: "hello", stopReason: "stop" };
          },
        });
      },
    };
    const adapter = new AtevaAcpAgent({ runtime, profile });
    const updates: SessionNotification[] = [];
    const connection = client({ name: "test-client" })
      .onNotification("session/update", ({ params }) => { updates.push(params); })
      .connect(adapter.app);

    const initialized = await connection.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(initialized.protocolVersion).toBe(1);
    expect(initialized.agentInfo?.name).toBe("ATEVA Agent");
    expect(initialized.agentCapabilities?.sessionCapabilities?.close).toEqual({});

    const created = await connection.agent.request("session/new", { cwd, mcpServers: [] });
    expect(created.sessionId).toBe("s-1");
    const response = await connection.agent.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [
        { type: "text", text: "inspect" },
        { type: "resource_link", name: "source", uri: "file:///a.ts" },
      ],
    });
    expect(response.stopReason).toBe("end_turn");
    expect(updates.map((item) => item.update.sessionUpdate)).toEqual([
      "agent_message_chunk", "tool_call", "tool_call_update",
    ]);
    expect(updates[1]?.update).toMatchObject({ kind: "read", status: "in_progress" });
    expect(updates[2]?.update).toMatchObject({ status: "completed", rawOutput: "ok" });

    await connection.agent.request("session/close", { sessionId: created.sessionId });
    expect(dispose).toHaveBeenCalledOnce();
    connection.close();
    await adapter.dispose();
  });

  it("maps ACP cancellation to the runtime session", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateva-acp-cancel-"));
    directories.push(cwd);
    let rejectPrompt: ((error: Error) => void) | undefined;
    const abort = vi.fn(async () => rejectPrompt?.(new Error("aborted")));
    const adapter = new AtevaAcpAgent({
      profile,
      runtime: {
        async createSession() {
          return sessionHandle({
            abort,
            prompt: async () => await new Promise((_resolve, reject) => { rejectPrompt = reject; }),
          });
        },
      },
    });
    const connection = client({ name: "test-client" }).connect(adapter.app);
    await connection.agent.request("initialize", { protocolVersion: 1 });
    const created = await connection.agent.request("session/new", { cwd, mcpServers: [] });
    const prompt = connection.agent.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "wait" }],
    });
    await Promise.resolve();
    await connection.agent.notify("session/cancel", { sessionId: created.sessionId });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    expect(abort).toHaveBeenCalled();
    connection.close();
    await adapter.dispose();
  });

  it("converts baseline text, resource links, and embedded text context", () => {
    expect(promptToText([
      { type: "text", text: "review" },
      { type: "resource_link", name: "file", uri: "file:///a.c", description: "source" },
      { type: "resource", resource: { uri: "memory://context", text: "embedded" } },
    ])).toContain("embedded");
    expect(() => promptToText([
      { type: "image", data: "AA==", mimeType: "image/png" },
    ])).toThrow(/image/u);
  });
});

function sessionHandle(overrides: Partial<AtevaSessionHandle> = {}): AtevaSessionHandle {
  return {
    sessionId: "s-1", agentId: "coder", modelReference: undefined,
    thinkingLevel: "medium", modelsJsonError: undefined,
    async prompt() { return { sessionId: "s-1", agentId: "coder", output: "", stopReason: "stop" }; },
    refreshModels: async () => ({ models: [] }),
    setModel: async () => undefined,
    setThinkingLevel: () => undefined,
    abort: async () => undefined,
    dispose: () => undefined,
    ...overrides,
  };
}