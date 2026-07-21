import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentRegistry } from "../../src/agents/registry.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import { AtevaRuntimeFactory } from "../../src/runtime/ateva-runtime.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Ateva runtime event isolation", () => {
  it("does not let a throwing observer break session creation", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-runtime-observer-"));
    cleanup.push(root);
    const runtime = new AtevaRuntimeFactory(
      new ConfigStore(resolveAtevaPaths(join(root, "home"))),
    );

    const session = await runtime.createSession({
      cwd: root,
      profile: new AgentRegistry().require("scout"),
      persistSession: false,
      onEvent: () => {
        throw new Error("observer failure");
      },
    });

    expect(session.agentId).toBe("scout");
    session.dispose();
  });
});
