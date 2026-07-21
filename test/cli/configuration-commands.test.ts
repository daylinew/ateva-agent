import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli, type CliWriter } from "../../src/cli/app.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";

const cleanup: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("ATEVA Agent configuration commands", () => {
  it("validates and persists config set values", async () => {
    const { store, stdout, stderr } = await fixture();

    expect(await runCli(["config", "set", "provider", "openai"], deps(store, stdout, stderr))).toBe(0);
    expect(
      await runCli(
        ["config", "set", "model", "openai/approved-model"],
        deps(store, stdout, stderr),
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["config", "set", "toolOutputCompressionThresholdBytes", "32768"],
        deps(store, stdout, stderr),
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["config", "set", "toolOutputCompressionTargetBytes", "12288"],
        deps(store, stdout, stderr),
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["config", "set", "toolOutputCompression", "false"],
        deps(store, stdout, stderr),
      ),
    ).toBe(0);
    expect(
      await runCli(
        ["config", "set", "automaticCodeVerification", "false"],
        deps(store, stdout, stderr),
      ),
    ).toBe(0);

    const persisted = JSON.parse(await readFile(store.paths.configFile, "utf8")) as {
      provider?: string;
      model?: string;
      toolOutputCompression?: boolean;
      automaticCodeVerification?: boolean;
      toolOutputCompressionThresholdBytes?: number;
      toolOutputCompressionTargetBytes?: number;
    };
    expect(persisted.provider).toBe("openai");
    expect(persisted.model).toBe("openai/approved-model");
    expect(persisted.toolOutputCompression).toBe(false);
    expect(persisted.automaticCodeVerification).toBe(false);
    expect(persisted.toolOutputCompressionThresholdBytes).toBe(32 * 1024);
    expect(persisted.toolOutputCompressionTargetBytes).toBe(12 * 1024);
    expect(stdout.text).toContain("Updated ATEVA Agent setting");
    expect(stderr.text).toBe("");
  });

  it("rejects invalid settings without changing the config", async () => {
    const { store, stdout, stderr } = await fixture();
    const before = await readFile(store.paths.configFile, "utf8");

    expect(
      await runCli(["config", "set", "maxParallelAgents", "999"], deps(store, stdout, stderr)),
    ).toBe(1);
    expect(await readFile(store.paths.configFile, "utf8")).toBe(before);
    expect(stderr.text).toContain("ATEVA Agent:");
  });

  it("lists only models explicitly declared in models.json, even when a built-in provider is authenticated", async () => {
    const { store, stdout, stderr } = await fixture();
    vi.stubEnv("ANTHROPIC_API_KEY", "authenticated-but-not-allowlisted");
    await writeFile(
      store.paths.modelsFile,
      `${JSON.stringify(
        {
          providers: {
            apiyi: {
              baseUrl: "https://api.apiyi.com/v1",
              api: "openai-completions",
              apiKey: "plaintext-test-key",
              models: [
                {
                  id: "gpt-5.6-sol",
                  name: "APIYi GPT 5.6 SOL",
                  reasoning: true,
                  contextWindow: 128000,
                  maxTokens: 16384,
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    expect(await runCli(["model", "list", "--all", "--json"], deps(store, stdout, stderr))).toBe(0);

    const models = JSON.parse(stdout.text) as Array<Record<string, unknown>>;
    expect(models).toEqual([
      {
        provider: "apiyi",
        id: "gpt-5.6-sol",
        name: "APIYi GPT 5.6 SOL",
        reasoning: true,
        contextWindow: 128000,
      },
    ]);
    expect(models.some((model) => model.provider === "anthropic")).toBe(false);
    expect(stderr.text).toBe("");
    expect(stdout.text).not.toMatch(/earendil|\.pi(?:[\\/]|")/iu);
  });

  it("reports an invalid models.json schema without exposing built-in models", async () => {
    const { store, stdout, stderr } = await fixture();
    await writeFile(
      store.paths.modelsFile,
      `${JSON.stringify(
        {
          providers: {
            "invalid-provider": {
              models: [{ name: "Missing model identifier" }],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    expect(await runCli(["model", "list", "--all", "--json"], deps(store, stdout, stderr))).toBe(0);

    const models = JSON.parse(stdout.text) as Array<{ provider: string; id: string }>;
    expect(models).toEqual([]);
    expect(stderr.text).toContain("[ATEVA Agent] models.json error:");
    expect(stderr.text).toContain("Invalid models.json schema");
    expect(stderr.text).toContain("providers.invalid-provider.models.0.id");
    expect(stderr.text).toContain(`File: ${store.paths.modelsFile}`);
    expect(stderr.text).not.toContain("earendil");
    expect(stderr.text).not.toContain(".pi");
  });
});

async function fixture(): Promise<{
  store: ConfigStore;
  stdout: BufferWriter;
  stderr: BufferWriter;
}> {
  const home = await mkdtemp(join(tmpdir(), "ateva-agent-config-command-"));
  cleanup.push(home);
  const store = new ConfigStore(resolveAtevaPaths(home));
  await store.initialize();
  return { store, stdout: new BufferWriter(), stderr: new BufferWriter() };
}

function deps(store: ConfigStore, stdout: CliWriter, stderr: CliWriter) {
  return {
    cwd: process.cwd(),
    env: {},
    stdout,
    stderr,
    readStdin: async () => "",
    configStore: store,
    interactive: false,
  };
}

class BufferWriter implements CliWriter {
  text = "";

  write(text: string): void {
    this.text += text;
  }
}
