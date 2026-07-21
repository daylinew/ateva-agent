import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DefaultResourceLoader,
  SettingsManager,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";

import {
  createToolOutputReductionExtension,
  reduceToolOutput,
  ToolOutputReductionController,
  type ToolOutputReductionPolicy,
} from "../../src/runtime/tool-output-reduction.js";

const cleanup: string[] = [];
const policy: ToolOutputReductionPolicy = {
  enabled: true,
  thresholdBytes: 4 * 1024,
  targetBytes: 2 * 1024,
};

afterEach(async () => {
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("tool output reduction", () => {
  it("keeps small output unchanged", () => {
    expect(reduceToolOutput("short output", policy)).toBeUndefined();
  });

  it("loads as a controlled inline extension while external extensions stay disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-output-inline-extension-"));
    cleanup.push(root);
    const loader = new DefaultResourceLoader({
      cwd: root,
      agentDir: root,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createToolOutputReductionExtension({
          policy,
          artifactsDir: join(root, "artifacts"),
        }),
      ],
    });

    await loader.reload();

    expect(loader.getExtensions().errors).toEqual([]);
    expect(loader.getExtensions().extensions).toHaveLength(1);
    expect(loader.getExtensions().extensions[0]?.path).toBe(
      "<inline:ateva-tool-output-compression>",
    );
  });

  it("preserves diagnostics, summaries, boundaries, and removes ANSI escapes", () => {
    const output = [
      "build started",
      ...Array.from({ length: 220 }, (_, index) => "compile progress " + index + " ..............."),
      "\u001B[31mERROR brake.cpp:42 assertion failed\u001B[0m",
      "nearby diagnostic context",
      ...Array.from({ length: 220 }, (_, index) => "link progress " + index + " ................."),
      "Tests: 1 failed, 99 passed",
      "Command exited with code 1",
    ].join("\n");

    const reduced = reduceToolOutput(output, policy);

    expect(reduced).toBeDefined();
    expect(reduced?.body).toContain("build started");
    expect(reduced?.body).toContain("ERROR brake.cpp:42 assertion failed");
    expect(reduced?.body).toContain("nearby diagnostic context");
    expect(reduced?.body).toContain("Tests: 1 failed, 99 passed");
    expect(reduced?.body).toContain("Command exited with code 1");
    expect(reduced?.body).toContain("lines omitted");
    expect(reduced?.body).not.toContain("\u001B");
    expect(Buffer.byteLength(reduced?.body ?? "", "utf8")).toBeLessThan(
      Buffer.byteLength(output, "utf8"),
    );
  });

  it("falls back to the generic reducer for commands without a specialized reducer", () => {
    const output = [
      ...Array.from({ length: 200 }, (_, index) => `collecting test ${index}`),
      "FAILED test_brakes.py::test_pressure - AssertionError: expected 20",
      "1 failed, 99 passed",
      ...Array.from({ length: 200 }, (_, index) => `cleanup ${index}`),
    ].join("\n");

    const reduced = reduceToolOutput(output, policy, "pytest -q");

    expect(reduced?.reducer).toBe("generic");
    expect(reduced?.body).toContain("FAILED test_brakes.py::test_pressure");
  });

  it("stores exact pre-reduction evidence before replacing bash context", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-output-reduction-"));
    cleanup.push(root);
    const output = largeOutput();
    const controller = new ToolOutputReductionController({
      policy,
      artifactsDir: root,
      now: () => new Date("2026-07-17T10:20:30.000Z"),
    });

    const result = await controller.handle(bashEvent(output, "call/unsafe:id"));
    const first = result?.content[0];

    expect(first?.type).toBe("text");
    if (first?.type === "text") {
      expect(first.text).toContain("[ATEVA context: bash output reduced deterministically]");
      expect(first.text).toContain("Evidence snapshot");
      expect(first.text).not.toBe(output);
    }

    const evidencePath = controller.snapshot.lastReduction?.evidencePath;
    expect(evidencePath).toBeDefined();
    expect(evidencePath).toContain(join("tool-output", "2026-07-17"));
    expect(evidencePath).not.toContain("call/unsafe:id");
    expect(await readFile(evidencePath!, "utf8")).toBe(output);
    expect(controller.snapshot.reducedCalls).toBe(1);
  });

  it("fails open when the evidence snapshot cannot be written", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-output-fail-open-"));
    cleanup.push(root);
    const blocked = join(root, "not-a-directory");
    await writeFile(blocked, "file", "utf8");
    const controller = new ToolOutputReductionController({
      policy,
      artifactsDir: blocked,
    });
    const event = bashEvent(largeOutput(), "call-2");

    expect(await controller.handle(event)).toBeUndefined();
    expect(event.content[0]).toEqual({ type: "text", text: largeOutput() });
    expect(controller.snapshot.reducedCalls).toBe(0);
    expect(controller.snapshot.lastError).toBeTruthy();
  });

  it("does not alter non-bash tool results", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-output-non-bash-"));
    cleanup.push(root);
    const controller = new ToolOutputReductionController({
      policy,
      artifactsDir: root,
    });
    const event = {
      ...bashEvent(largeOutput(), "call-3"),
      toolName: "read",
    } as ToolResultEvent;

    expect(await controller.handle(event)).toBeUndefined();
    expect(controller.snapshot.examinedCalls).toBe(0);
  });
});

function largeOutput(): string {
  return Array.from(
    { length: 500 },
    (_, index) => index === 250
      ? "ERROR motor-control.cpp:250 failed safety assertion"
      : "compiler detail line " + index + " xxxxxxxxxxxxxxxxxxxxxxxxx",
  ).join("\n");
}

function bashEvent(text: string, toolCallId: string): ToolResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input: { command: "npm test" },
    content: [{ type: "text", text }],
    details: undefined,
    isError: false,
  };
}
