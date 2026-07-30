import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { activateBundledWindowsTools } from "../../src/runtime/bundled-tools.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const toolsDir = join(root, "vendor", "tools", "win32-x64");

describe("bundled Windows tools", () => {
  it("prepends the packaged tool directory to PATH exactly once", () => {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const options = {
      platform: "win32" as const,
      arch: "x64",
      packageRoot: root,
      env,
      fileExists: () => true,
    };

    expect(activateBundledWindowsTools(options)).toBe(toolsDir);
    expect(env.Path).toBe(`${toolsDir};C:\\Windows\\System32`);

    expect(activateBundledWindowsTools(options)).toBe(toolsDir);
    expect(env.Path).toBe(`${toolsDir};C:\\Windows\\System32`);
  });

  it("does nothing on unsupported platforms or incomplete packages", () => {
    const env: NodeJS.ProcessEnv = { PATH: "C:\\Windows\\System32" };

    expect(activateBundledWindowsTools({
      platform: "linux",
      arch: "x64",
      packageRoot: root,
      env,
      fileExists: () => true,
    })).toBeUndefined();
    expect(activateBundledWindowsTools({
      platform: "win32",
      arch: "arm64",
      packageRoot: root,
      env,
      fileExists: () => true,
    })).toBeUndefined();
    expect(activateBundledWindowsTools({
      platform: "win32",
      arch: "x64",
      packageRoot: root,
      env,
      fileExists: () => false,
    })).toBeUndefined();
    expect(env.PATH).toBe("C:\\Windows\\System32");
  });

  it("contains the pinned official executables", async () => {
    const manifest = JSON.parse(
      await readFile(join(toolsDir, "manifest.json"), "utf8"),
    ) as {
      tools: Record<string, { file: string; sha256: string }>;
    };

    for (const tool of Object.values(manifest.tools)) {
      const binary = await readFile(join(toolsDir, tool.file));
      expect(createHash("sha256").update(binary).digest("hex")).toBe(tool.sha256);
    }
  });
});
