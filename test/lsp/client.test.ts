import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { parseLspConfig } from "../../src/lsp/config.js";
import { LspClientManager } from "../../src/lsp/manager.js";

const directories: string[] = [];
const serverScript = fileURLToPath(new URL("../fixtures/fake-lsp-server.mjs", import.meta.url));

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA LSP client", () => {
  it("initializes a stdio server and queries diagnostics, definitions, references, and hover", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateva-lsp-"));
    directories.push(cwd);
    const file = join(cwd, "sample.fake");
    const configFile = join(cwd, "lsp.json");
    await writeFile(file, "test\nvalue\n", "utf8");
    await writeFile(configFile, JSON.stringify({
      servers: {
        fake: {
          command: process.execPath,
          args: [serverScript],
          extensions: [".fake"],
          languageId: "fake",
        },
      },
    }), "utf8");

    const manager = new LspClientManager({ cwd, configFile });
    try {
      const diagnostics = await manager.query({ operation: "diagnostics", path: "sample.fake" });
      expect(diagnostics.server).toBe("fake");
      expect(diagnostics.result).toMatchObject([{ message: "test diagnostic", source: "ateva-test" }]);

      await writeFile(file, "updated\nvalue\n", "utf8");
      const updatedDiagnostics = await manager.query({ operation: "diagnostics", path: "sample.fake" });
      expect(updatedDiagnostics.result).toMatchObject([{ message: "updated diagnostic" }]);

      const definition = await manager.query({
        operation: "definition", path: "sample.fake", line: 1, character: 1,
      });
      expect(definition.result).toMatchObject({ range: { start: { line: 1, character: 0 } } });

      await expect(manager.query({
        operation: "references", path: "sample.fake", line: 1, character: 1,
      })).resolves.toMatchObject({ result: [] });
      await expect(manager.query({
        operation: "hover", path: "sample.fake", line: 1, character: 1,
      })).resolves.toMatchObject({ result: { contents: { value: "fake type" } } });
    } finally {
      await manager.dispose();
    }
  });

  it("merges user overrides and validates unsafe or incomplete configuration", () => {
    expect(parseLspConfig({
      servers: { clangd: { command: "custom-clangd", args: ["--background-index"] } },
    }).servers.clangd?.command).toBe("custom-clangd");
    expect(() => parseLspConfig({ servers: { broken: { args: "--stdio" } } }))
      .toThrow(/broken\.args/u);
  });

  it("rejects files outside the active workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "ateva-lsp-root-"));
    const outside = await mkdtemp(join(tmpdir(), "ateva-lsp-outside-"));
    directories.push(cwd, outside);
    const configFile = join(cwd, "lsp.json");
    await writeFile(join(outside, "sample.fake"), "test", "utf8");
    await writeFile(configFile, JSON.stringify({
      servers: { fake: { command: process.execPath, args: [serverScript], extensions: [".fake"], languageId: "fake" } },
    }), "utf8");
    const manager = new LspClientManager({ cwd, configFile });
    try {
      await expect(manager.query({ operation: "diagnostics", path: join(outside, "sample.fake") }))
        .rejects.toThrow(/outside the workspace/u);
    } finally {
      await manager.dispose();
    }
  });
});