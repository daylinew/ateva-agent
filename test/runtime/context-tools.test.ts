import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import {
  createAtevaContextTools,
  mapContextToolNames,
} from "../../src/runtime/context-tools.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA context tools", () => {
  it("supports additive and replacement tool activation", () => {
    const source = ["read", "bash", "edit", "grep", "find", "ls"];
    const additive = mapContextToolNames(source, "additive");
    expect(additive).toEqual([
      ...source,
      "ateva_read",
      "ateva_shell",
      "ateva_grep",
      "ateva_find",
      "ateva_ls",
    ]);
    expect(mapContextToolNames(additive, "additive")).toEqual(additive);
    expect(new Set(additive).size).toBe(additive.length);
    expect(mapContextToolNames(source, "replace")).toEqual([
      "ateva_read",
      "ateva_shell",
      "edit",
      "ateva_grep",
      "ateva_find",
      "ateva_ls",
    ]);
    expect(mapContextToolNames(source, "off")).toEqual(source);
  });

  it("reads structural outlines without returning a large implementation body", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-tools-"));
    cleanup.push(root);
    const source = [
      "import { x } from './x.js';",
      "",
      "export interface BrakeState {",
      "  pressure: number;",
      "}",
      "",
      "export class BrakeController {",
      ...Array.from({ length: 300 }, (_, index) => `  // implementation ${index}`),
      "}",
      "",
      "export function computeTorque(value: number): number {",
      "  return value * 2;",
      "}",
    ].join("\n");
    await writeFile(join(root, "brake.ts"), source, "utf8");

    const tools = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    });
    const read = tools.find((tool) => tool.name === "ateva_read");
    expect(read).toBeDefined();

    const result = await read!.execute(
      "read-1",
      { path: "brake.ts", mode: "outline" },
      undefined,
      undefined,
      {} as ExtensionContext,
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("export interface BrakeState");
    expect(text).toContain("export class BrakeController");
    expect(text).toContain("export function computeTorque");
    expect(text).not.toContain("implementation 150");
  });

  it("rejects smart reads outside the active workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-root-"));
    const outside = await mkdtemp(join(tmpdir(), "ateva-context-outside-"));
    cleanup.push(root, outside);
    await writeFile(join(outside, "secret.txt"), "secret", "utf8");
    const read = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    }).find((tool) => tool.name === "ateva_read")!;

    await expect(read.execute(
      "read-2",
      { path: join(outside, "secret.txt"), mode: "full" },
      undefined,
      undefined,
      {} as ExtensionContext,
    )).rejects.toThrow("outside the active workspace");
  });

  it("captures raw shell output before reduction and preserves exact evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-shell-"));
    cleanup.push(root);
    const shell = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    }).find((tool) => tool.name === "ateva_shell")!;
    const command = "printf '%10000s' '' | tr ' ' x";

    const result = await shell.execute(
      "shell-1",
      { command },
      undefined,
      undefined,
      {} as ExtensionContext,
    );
    const details = result.details as { evidencePath?: string; reducer?: string };
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";

    expect(details.evidencePath).toBeDefined();
    expect(details.reducer).toBe("generic");
    expect(text).toContain("Evidence snapshot");
    expect(await readFile(details.evidencePath!, "utf8")).toMatch(/x{10000}$/u);
  });

  it("collapses long tool results behind an expand hint", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-render-"));
    cleanup.push(root);
    const tools = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    });
    const ls = tools.find((tool) => tool.name === "ateva_ls")!;
    expect(ls.renderResult).toBeDefined();
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;
    const output = Array.from({ length: 30 }, (_, index) => `entry-${index}`).join("\n");

    const collapsed = ls.renderResult!(
      { content: [{ type: "text", text: output }], details: undefined },
      { expanded: false, isPartial: false },
      theme,
      { lastComponent: undefined } as never,
    );
    const collapsedLines = collapsed
      .render(120)
      .map((line) => stripVTControlCharacters(line).trimEnd());
    expect(collapsedLines.filter((line) => line.startsWith("entry-"))).toHaveLength(20);
    expect(collapsedLines.some((line) => line.includes("(10 more lines,"))).toBe(true);
    expect(collapsedLines.some((line) => line.includes("to expand)"))).toBe(true);

    const expanded = ls.renderResult!(
      { content: [{ type: "text", text: output }], details: undefined },
      { expanded: true, isPartial: false },
      theme,
      { lastComponent: undefined } as never,
    );
    const expandedLines = expanded
      .render(120)
      .map((line) => stripVTControlCharacters(line).trimEnd());
    expect(expandedLines.filter((line) => line.startsWith("entry-"))).toHaveLength(30);
    expect(expandedLines.some((line) => line.includes("more lines"))).toBe(false);
  });

  it("keeps short results fully visible and strips ANSI styling", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-render-"));
    cleanup.push(root);
    const shell = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    }).find((tool) => tool.name === "ateva_shell")!;
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;

    const short = shell.renderResult!(
      { content: [{ type: "text", text: "\x1b[32mok\x1b[0m done" }], details: undefined },
      { expanded: false, isPartial: false },
      theme,
      { lastComponent: undefined } as never,
    );
    const lines = short
      .render(120)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .filter((line) => line.length > 0);
    expect(lines).toEqual(["ok done"]);

    const empty = shell.renderResult!(
      { content: [{ type: "text", text: "" }], details: undefined },
      { expanded: false, isPartial: false },
      theme,
      { lastComponent: undefined } as never,
    );
    expect(empty.render(120)).toEqual([]);
  });

  it("renders call headers with the tool name and key arguments", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-context-render-"));
    cleanup.push(root);
    const tools = createAtevaContextTools({
      cwd: root,
      artifactsDir: join(root, "artifacts"),
      policy: { enabled: true, thresholdBytes: 4_096, targetBytes: 2_048 },
    });
    const theme = {
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
    } as unknown as Theme;
    const renderCall = (name: string, args: Record<string, unknown>): string => {
      const tool = tools.find((candidate) => candidate.name === name)!;
      expect(tool.renderCall).toBeDefined();
      const component = tool.renderCall!(
        args as never,
        theme,
        { lastComponent: undefined, cwd: root } as never,
      );
      return component
        .render(140)
        .map((line) => stripVTControlCharacters(line).trim())
        .filter((line) => line.length > 0)
        .join(" ");
    };

    expect(renderCall("ateva_shell", { command: "npm test", timeout: 30 }))
      .toBe("ateva_shell npm test (timeout 30s)");
    expect(renderCall("ateva_read", { path: "src/index.ts", mode: "outline", limit: 50 }))
      .toBe("ateva_read src/index.ts (outline, limit 50)");
    expect(renderCall("ateva_grep", { pattern: "foo", path: "src", glob: "*.ts", limit: 10 }))
      .toBe("ateva_grep /foo/ in src (*.ts) limit 10");
    expect(renderCall("ateva_find", { pattern: "*.md", path: "docs", limit: 5 }))
      .toBe("ateva_find *.md in docs (limit 5)");
    expect(renderCall("ateva_ls", { path: ".", limit: 100 }))
      .toBe("ateva_ls . (limit 100)");
    expect(renderCall("ateva_shell", {})).toBe("ateva_shell ...");
  });

});
