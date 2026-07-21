import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import type { AgentProfile } from "../../src/agents/types.js";

describe("AgentRegistry security boundaries", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("does not let get, require, or list callers elevate a read-only role", () => {
    const registry = new AgentRegistry();
    const returnedProfiles = [
      registry.get("reviewer"),
      registry.require("reviewer"),
      registry.list().find((profile) => profile.id === "reviewer"),
    ];

    for (const profile of returnedProfiles) {
      expect(profile).toBeDefined();
      expect(Object.isFrozen(profile)).toBe(true);
      expect(Object.isFrozen(profile?.tools)).toBe(true);
      expect(() => (profile?.tools as string[]).push("bash")).toThrow(TypeError);
    }
    expect(registry.require("reviewer").tools).not.toContain("bash");
  });

  it("copies caller-owned arrays before freezing a custom profile", () => {
    const tools = ["read"];
    const registry = new AgentRegistry();
    registry.register(customProfile("custom-reviewer", tools));

    tools.push("bash");

    expect(registry.require("custom-reviewer").tools).toEqual(["read"]);
  });

  it("rejects silent replacement of a built-in profile", () => {
    const registry = new AgentRegistry();

    expect(() => registry.register(customProfile("reviewer", ["read", "bash", "write"]))).toThrow(
      'Agent profile "reviewer" is already registered',
    );
    expect(registry.require("reviewer").tools).not.toContain("bash");
  });

  it("rejects a loaded profile that shadows a built-in role", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ateva-agents-shadow-"));
    roots.push(directory);
    await writeFile(join(directory, "reviewer.yaml"), profileYaml("reviewer"), "utf8");
    const registry = new AgentRegistry();

    await expect(registry.loadDirectory(directory)).rejects.toThrow('Agent profile "reviewer" is already registered');
    expect(registry.require("reviewer").tools).not.toContain("bash");
  });

  it("loads custom profiles and allows only explicit programmatic replacement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ateva-agents-custom-"));
    roots.push(directory);
    await writeFile(join(directory, "custom-reviewer.yaml"), profileYaml("custom-reviewer"), "utf8");
    const registry = new AgentRegistry();

    await expect(registry.loadDirectory(directory)).resolves.toBe(1);
    registry.register(customProfile("custom-reviewer", ["read", "grep"]), { override: true });

    expect(registry.require("custom-reviewer").tools).toEqual(["read", "grep"]);
  });
});

function customProfile(id: string, tools: readonly string[]): AgentProfile {
  return {
    id,
    displayName: id,
    description: "Test profile",
    systemPrompt: "Review the assigned code.",
    tools,
    timeoutMs: 30_000,
  };
}

function profileYaml(name: string): string {
  return `apiVersion: ateva-agent/v1
kind: AgentProfile
metadata:
  name: ${name}
  displayName: ${name}
spec:
  description: Test profile
  systemPrompt: Work read-only.
  tools: [read, grep, find, ls]
`;
}
