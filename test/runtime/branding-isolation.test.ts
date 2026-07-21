import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { ConfigStore } from "../../src/config/store.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";

describe("AtevaRuntimeFactory brand isolation", () => {
  const temporaryRoots: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("does not consume project-local upstream settings", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-agent-test-"));
    temporaryRoots.push(root);
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, ".pi"), { recursive: true });
    await writeFile(
      join(workspace, ".pi", "settings.json"),
      JSON.stringify({ defaultProvider: "untrusted-provider", defaultModel: "untrusted-model", extensions: ["bad"] }),
      "utf8",
    );

    const runtime = new AtevaRuntimeFactory(new ConfigStore(resolveAtevaPaths(join(root, "ATEVA Agent"))));
    const session = await runtime.createSession({
      cwd: workspace,
      profile: new AgentRegistry().require("scout"),
      persistSession: false,
    });

    expect(session.agentId).toBe("scout");
    session.dispose();
  });
});

