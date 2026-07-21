import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JsonlSessionStorage, Session, uuidv7 } from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { afterEach, describe, expect, it } from "vitest";

import { resolveAtevaPaths } from "../../src/config/paths.js";
import { SessionService } from "../../src/session/service.js";

describe("AgentHarness session compatibility", () => {
  const roots: string[] = [];
  afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

  it("indexes pi-agent-core JSONL sessions in the existing session catalog", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-harness-session-"));
    roots.push(root);
    const paths = resolveAtevaPaths(join(root, "home"));
    const env = new NodeExecutionEnv({ cwd: root });
    await mkdir(paths.sessionsDir, { recursive: true });
    const id = uuidv7();
    const sessionPath = join(paths.sessionsDir, `test_${id}.jsonl`);
    const storage = await JsonlSessionStorage.create(env, sessionPath, {
      cwd: root, sessionId: id, metadata: { kernel: "ateva-harness" },
    });
    const session = new Session(storage);
    await session.appendMessage({ role: "user", content: "persistent harness conversation", timestamp: Date.now() });
    const metadata = await session.getMetadata();

    const service = new SessionService(paths);
    const result = await service.reconcile();
    expect(result.discovered).toBe(1);
    expect(service.catalog.get(metadata.id)).toMatchObject({
      id: metadata.id,
      preview: "persistent harness conversation",
    });
    service.close();
    await env.cleanup();
  });
});
