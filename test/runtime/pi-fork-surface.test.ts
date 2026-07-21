import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
const forkRoot = join(workspaceRoot, "vendor", "pi-coding-agent");
const argsSource = readFileSync(join(forkRoot, "dist", "cli", "args.js"), "utf8");
const argsTypes = readFileSync(join(forkRoot, "dist", "cli", "args.d.ts"), "utf8");
const mainSource = readFileSync(join(forkRoot, "dist", "main.js"), "utf8");
const slashCommandsSource = readFileSync(join(forkRoot, "dist", "core", "slash-commands.js"), "utf8");
const modelSelectorSource = readFileSync(
  join(forkRoot, "dist", "modes", "interactive", "components", "model-selector.js"),
  "utf8",
);

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("ATEVA Pi thin-fork surface", () => {
  it("keeps authentication, sharing, and changelog commands out of the visible command set", () => {
    const names = Array.from(slashCommandsSource.matchAll(/\{ name: "([^"]+)"/gu)).flatMap((match) =>
      match[1] ? [match[1]] : [],
    );

    expect(names).toContain("model");
    expect(names).toContain("reload");
    expect(names).not.toContain("login");
    expect(names).not.toContain("logout");
    expect(names).not.toContain("share");
    expect(names).not.toContain("changelog");
  });

  it("does not advertise or recognize the temporary --api-key option", () => {
    expect(argsSource).not.toContain('arg === "--api-key"');
    expect(argsSource).not.toMatch(/^\s+--api-key\b/mu);
    expect(argsTypes).not.toContain("apiKey?:");
    expect(mainSource).not.toContain("parsed.apiKey");
    expect(argsSource).not.toMatch(/\/(?:login|logout|share|changelog)\b/u);
  });

  it("keeps the model selector branded and hot-reloads models.json with visible errors", () => {
    expect(modelSelectorSource).toContain("ATEVA Agent models");
    expect(modelSelectorSource).toContain("Only models explicitly declared in ATEVA Agent models.json are available.");
    expect(modelSelectorSource).toContain("this.modelRuntime.reloadConfig()");
    expect(modelSelectorSource).toContain("this.modelRuntime.getError()");
    expect(modelSelectorSource).not.toContain("Use /login");
    expect(slashCommandsSource).toContain("ATEVA extensions");
  });

  it("installs the branded fork through a local file dependency", () => {
    const rootPackage = readJson(join(workspaceRoot, "package.json"));
    const runtimePackage = readJson(join(workspaceRoot, "pi-runtime", "package.json"));
    const forkPackage = readJson(join(forkRoot, "package.json"));
    const dependencies = rootPackage.dependencies as Record<string, string>;
    const rootPiConfig = rootPackage.piConfig as Record<string, unknown>;
    const runtimePiConfig = runtimePackage.piConfig as Record<string, unknown>;
    const forkPiConfig = forkPackage.piConfig as Record<string, unknown>;
    const bins = forkPackage.bin as Record<string, string>;
    const expectedPiConfig = {
      name: "ateva-agent",
      configDir: ".ateva-agent",
      modelsJsonOnly: true,
    };

    expect(dependencies["@earendil-works/pi-coding-agent"]).toBe("file:vendor/pi-coding-agent");
    expect(forkPackage.version).toBe("0.80.10-ateva.1");
    expect(forkPackage.private).toBe(true);
    expect(rootPiConfig).toEqual(expectedPiConfig);
    expect(runtimePiConfig).toEqual(expectedPiConfig);
    expect(forkPiConfig).toEqual(expectedPiConfig);
    expect(bins).toEqual({ "ateva-pi-engine": "dist/cli.js" });
  });
});
