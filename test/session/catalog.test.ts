import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveAtevaPaths } from "../../src/config/paths.js";
import { SessionCatalog } from "../../src/session/catalog.js";
import { resolveProjectInfo } from "../../src/session/project.js";
import { SessionService } from "../../src/session/service.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ),
  );
});

describe("SessionCatalog", () => {
  it("lists active and archived sessions across stable project identities", async () => {
    const root = await temporaryDirectory();
    const projectRoot = join(root, "vehicle");
    const nested = join(projectRoot, "packages", "diagnostics");
    await mkdir(join(projectRoot, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });

    const project = resolveProjectInfo(nested);
    expect(project.root).toBe(projectRoot);
    expect(resolveProjectInfo(projectRoot).id).toBe(project.id);

    const catalog = new SessionCatalog(join(root, "sessions.sqlite"));
    try {
      catalog.upsertSession({
        id: "session-project",
        sessionFile: join(root, "sessions", "project.jsonl"),
        scope: "project",
        project,
        cwd: nested,
        title: "Inspect CAN diagnostics",
        preview: "Inspect the DID dispatcher",
        messageCount: 4,
        createdAt: 100,
        updatedAt: 200,
      });
      catalog.upsertSession({
        id: "session-global",
        sessionFile: join(root, "sessions", "global.jsonl"),
        scope: "global",
        cwd: join(root, "workspace"),
        title: "General discussion",
        messageCount: 2,
        createdAt: 150,
        updatedAt: 250,
      });

      expect(catalog.list().map((session) => session.id)).toEqual([
        "session-global",
        "session-project",
      ]);
      expect(catalog.list({ scope: "project" })[0]?.projectName).toBe("vehicle");
      expect(catalog.list({ search: "dispatcher" })[0]?.id).toBe("session-project");

      catalog.setArchived("session-project", 300);
      expect(catalog.list().map((session) => session.id)).toEqual(["session-global"]);
      expect(catalog.list({ archived: "archived" })[0]?.archivedAt).toBe(300);
      expect(catalog.listProjects()).toMatchObject([{
        id: project.id,
        activeSessions: 0,
        archivedSessions: 1,
      }]);

      catalog.setArchived("session-project", undefined);
      expect(catalog.list({ scope: "project" })[0]?.archivedAt).toBeUndefined();
    } finally {
      catalog.close();
    }
  });

  it("reconciles existing Pi JSONL sessions without losing archive state", async () => {
    const home = await temporaryDirectory();
    const paths = resolveAtevaPaths(home);
    const projectRoot = join(home, "vehicle-project");
    await mkdir(join(projectRoot, ".git"), { recursive: true });
    await mkdir(paths.sessionsDir, { recursive: true });

    const sessionFile = join(paths.sessionsDir, "session-test.jsonl");
    const timestamp = new Date("2026-07-17T06:00:00.000Z").toISOString();
    await writeFile(sessionFile, [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "session-test",
        timestamp,
        cwd: projectRoot,
      }),
      JSON.stringify({
        type: "message",
        id: "message-1",
        parentId: null,
        timestamp,
        message: {
          role: "user",
          content: "Review the CAN parser",
          timestamp: Date.parse(timestamp),
        },
      }),
      "",
    ].join("\n"), "utf8");

    const service = new SessionService(paths);
    try {
      expect(await service.reconcile()).toEqual({ discovered: 1, indexed: 1 });
      const indexed = service.list()[0];
      expect(indexed).toMatchObject({
        id: "session-test",
        scope: "project",
        projectName: "vehicle-project",
        title: "Review the CAN parser",
        messageCount: 1,
      });

      service.archive("session-test", 500);
      await service.reconcile();
      expect(service.list()).toEqual([]);
      expect(service.list({ archived: "archived" })[0]?.archivedAt).toBe(500);

      service.rename("session-test", "CAN parser review");
      expect(service.list({ archived: "all" })[0]?.title).toBe("CAN parser review");

      expect(await service.delete("session-test")).toBe(true);
      expect(service.list({ archived: "all" })).toEqual([]);
    } finally {
      service.close();
    }
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ateva-session-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
