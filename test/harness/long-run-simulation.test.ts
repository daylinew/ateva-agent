import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ExecutionRunStore } from "../../src/harness/run-store.js";

describe("long-run heartbeat simulation", () => {
  const roots: string[] = [];
  afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

  it("keeps a 12-hour leased task live across thousands of heartbeats", async () => {
    const root = await mkdtemp(join(tmpdir(), "ateva-long-run-"));
    roots.push(root);
    let now = Date.UTC(2026, 0, 1);
    const store = new ExecutionRunStore(join(root, "runs.sqlite"), { now: () => now });
    store.start({ id: "twelve-hours", kind: "agent", cwd: root, request: {} });
    for (let index = 0; index < 12 * 60 * 4; index += 1) {
      now += 15_000;
      expect(store.heartbeat("twelve-hours")).toBe(true);
    }
    expect(store.recoverStale(now - 60_000)).toEqual([]);
    expect(store.get("twelve-hours")).toMatchObject({ status: "running", heartbeatAt: now });
    store.finish("twelve-hours", "succeeded");
    store.close();
  });
});
