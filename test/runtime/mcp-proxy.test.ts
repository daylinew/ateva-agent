import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import { McpProxyManager } from "../../src/runtime/mcp-proxy.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA MCP proxy", () => {
  it("lists configured servers without eagerly starting them", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-mcp-proxy-"));
    cleanup.push(root);
    const configFile = join(root, "mcp.json");
    await writeFile(configFile, JSON.stringify({
      mcpServers: {
        local: { command: "definitely-not-started", args: ["--stdio"] },
        remote: { url: "https://example.invalid/mcp" },
      },
    }), "utf8");

    const manager = new McpProxyManager({
      configFile,
      cwd: root,
      timeoutMs: 1_000,
      artifactsDir: join(root, "artifacts"),
      reductionPolicy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    });
    const tool = manager.createTool();
    const result = await tool.execute(
      "mcp-1",
      { action: "list" },
      undefined,
      undefined,
      {} as ExtensionContext,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain('"name": "local"');
    expect(text).toContain('"transport": "stdio"');
    expect(text).toContain('"name": "remote"');
    expect(text).toContain('"transport": "streamable-http"');
    await manager.close();
  });
});

