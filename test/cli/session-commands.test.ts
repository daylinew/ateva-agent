import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli, type CliWriter } from "../../src/cli/app.js";
import { resolveAtevaPaths } from "../../src/config/paths.js";
import { ConfigStore } from "../../src/config/store.js";
import type { AtevaSessionRecord } from "../../src/session/catalog.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ),
  );
});

describe("session CLI", () => {
  it("lists, archives, restores, renames, and deletes indexed Pi sessions", async () => {
    const home = await temporaryDirectory();
    const store = new ConfigStore(resolveAtevaPaths(home));
    await store.ensureDirectories();
    const project = join(home, "vehicle");
    await mkdir(join(project, ".git"), { recursive: true });
    await writePiSession(
      join(store.paths.sessionsDir, "project.jsonl"),
      "session-project",
      project,
      "Inspect CAN parser",
    );
    await writePiSession(
      join(store.paths.sessionsDir, "global.jsonl"),
      "session-global",
      store.paths.globalWorkspaceDir,
      "General architecture question",
    );

    const listed = capture();
    expect(await runCli(
      ["session", "list", "--json"],
      { configStore: store, cwd: project, stdout: listed.stdout, stderr: listed.stderr },
    )).toBe(0);
    const active = JSON.parse(listed.stdout.text) as AtevaSessionRecord[];
    expect(active.map((session) => session.id)).toEqual([
      "session-project",
      "session-global",
    ]);
    expect(active.find((session) => session.id === "session-global")?.scope).toBe("global");

    const archived = capture();
    expect(await runCli(
      ["session", "archive", "session-project"],
      { configStore: store, cwd: project, stdout: archived.stdout, stderr: archived.stderr },
    )).toBe(0);
    expect(archived.stdout.text).toContain("Archived session-project");

    const archiveList = capture();
    expect(await runCli(
      ["session", "list", "--archived", "--json"],
      { configStore: store, cwd: project, stdout: archiveList.stdout, stderr: archiveList.stderr },
    )).toBe(0);
    expect((JSON.parse(archiveList.stdout.text) as AtevaSessionRecord[])[0]?.id)
      .toBe("session-project");

    const renamed = capture();
    expect(await runCli(
      ["session", "rename", "session-project", "CAN", "parser", "review"],
      { configStore: store, cwd: project, stdout: renamed.stdout, stderr: renamed.stderr },
    )).toBe(0);
    expect(renamed.stdout.text).toContain("CAN parser review");

    const restored = capture();
    expect(await runCli(
      ["session", "restore", "session-project"],
      { configStore: store, cwd: project, stdout: restored.stdout, stderr: restored.stderr },
    )).toBe(0);

    const projectList = capture();
    expect(await runCli(
      ["session", "list", "--project", project, "--json"],
      { configStore: store, cwd: project, stdout: projectList.stdout, stderr: projectList.stderr },
    )).toBe(0);
    expect((JSON.parse(projectList.stdout.text) as AtevaSessionRecord[])[0]?.title)
      .toBe("CAN parser review");

    const deleted = capture();
    expect(await runCli(
      ["session", "delete", "session-project"],
      { configStore: store, cwd: project, stdout: deleted.stdout, stderr: deleted.stderr },
    )).toBe(0);
    expect(deleted.stdout.text).toContain("Deleted session session-project");
  });
});

async function writePiSession(
  file: string,
  id: string,
  cwd: string,
  prompt: string,
): Promise<void> {
  const timestamp = "2026-07-17T08:00:00.000Z";
  await writeFile(file, [
    JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }),
    JSON.stringify({
      type: "message",
      id: id + "-message",
      parentId: null,
      timestamp,
      message: { role: "user", content: prompt, timestamp: Date.parse(timestamp) },
    }),
    "",
  ].join("\n"), "utf8");
}

function capture(): {
  stdout: CliWriter & { text: string };
  stderr: CliWriter & { text: string };
} {
  const stdout = writer();
  const stderr = writer();
  return { stdout, stderr };
}

function writer(): CliWriter & { text: string } {
  return {
    text: "",
    write(text) {
      this.text += text;
    },
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ateva-session-cli-"));
  temporaryDirectories.push(directory);
  return directory;
}
