import { describe, expect, it } from "vitest";

import type {
  AtevaProjectSummary,
  AtevaSessionRecord,
} from "../../src/session/catalog.js";
import {
  ALL_PROJECTS_KEY,
  GLOBAL_PROJECT_KEY,
  SessionCenterComponent,
  createSessionCenterProjectOptions,
  defaultSessionCenterState,
  filterSessionCenterSessions,
  type SessionCenterAction,
} from "../../src/session/tui.js";

describe("session center model", () => {
  it("filters active, archived, projectless, project, and search views", () => {
    const sessions = [
      record({
        id: "project-new",
        projectId: "project-a",
        projectName: "alpha",
        title: "Fix braking diagnostics",
        updatedAt: 300,
      }),
      record({
        id: "global",
        scope: "global",
        title: "General question",
        updatedAt: 200,
      }),
      record({
        id: "archived",
        projectId: "project-a",
        projectName: "alpha",
        title: "Archived CAN review",
        updatedAt: 400,
        archivedAt: 500,
      }),
    ];

    const active = defaultSessionCenterState();
    expect(filterSessionCenterSessions(sessions, active).map((session) => session.id)).toEqual([
      "project-new",
      "global",
    ]);

    expect(
      filterSessionCenterSessions(sessions, {
        ...active,
        projectKey: GLOBAL_PROJECT_KEY,
      }).map((session) => session.id),
    ).toEqual(["global"]);

    expect(
      filterSessionCenterSessions(sessions, {
        ...active,
        archived: "all",
        projectKey: "project-a",
        search: "can",
      }).map((session) => session.id),
    ).toEqual(["archived"]);
  });

  it("builds project counts for the selected archive view", () => {
    const sessions = [
      record({ id: "one", projectId: "project-a", projectName: "alpha" }),
      record({ id: "two", scope: "global" }),
      record({
        id: "three",
        projectId: "project-a",
        projectName: "alpha",
        archivedAt: 900,
      }),
    ];
    const projects: AtevaProjectSummary[] = [{
      id: "project-a",
      root: "D:/alpha",
      name: "alpha",
      activeSessions: 1,
      archivedSessions: 1,
      updatedAt: 900,
    }];

    expect(createSessionCenterProjectOptions(sessions, projects, "active")).toEqual([
      { key: ALL_PROJECTS_KEY, label: "All conversations", count: 2 },
      { key: GLOBAL_PROJECT_KEY, label: "No project", count: 1 },
      { key: "project-a", label: "alpha", count: 1 },
    ]);
    expect(createSessionCenterProjectOptions(sessions, projects, "archived")[2]?.count).toBe(1);
  });
});

function record(
  overrides: Partial<AtevaSessionRecord> & Pick<AtevaSessionRecord, "id">,
): AtevaSessionRecord {
  const scope = overrides.scope ?? "project";
  return {
    id: overrides.id,
    sessionFile: "D:/sessions/" + overrides.id + ".jsonl",
    scope,
    ...(scope === "project"
      ? {
          projectId: overrides.projectId ?? "project-a",
          projectRoot: "D:/alpha",
          projectName: overrides.projectName ?? "alpha",
        }
      : {}),
    cwd: scope === "global" ? "D:/home/workspace" : "D:/alpha",
    title: overrides.title ?? overrides.id,
    preview: overrides.preview ?? "",
    messageCount: overrides.messageCount ?? 1,
    createdAt: overrides.createdAt ?? 100,
    updatedAt: overrides.updatedAt ?? 100,
    ...(overrides.archivedAt !== undefined ? { archivedAt: overrides.archivedAt } : {}),
  };
}

describe("session center component", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as import("@earendil-works/pi-coding-agent").Theme;
  const tui = {
    terminal: { rows: 24, cols: 100 },
    requestRender() {},
  } as unknown as import("@earendil-works/pi-tui").TUI;

  it("scopes the default state to the given project", () => {
    expect(defaultSessionCenterState("project-a").projectKey).toBe("project-a");
  });

  it("renders only current-project sessions with a selection gutter", () => {
    const sessions = [
      record({
        id: "one",
        projectId: "project-a",
        projectName: "alpha",
        title: "Alpha chat",
        updatedAt: Date.now(),
      }),
      record({
        id: "two",
        projectId: "project-b",
        projectName: "beta",
        title: "Beta chat",
        updatedAt: Date.now(),
      }),
    ];
    const component = new SessionCenterComponent(
      sessions,
      [],
      theme,
      tui,
      () => {},
      defaultSessionCenterState("project-a"),
      "one",
      { key: "project-a", label: "alpha" },
    );
    const output = component.render(100).join("\n");
    expect(output).toContain("Alpha chat");
    expect(output).not.toContain("Beta chat");
    expect(output).toContain("▍");
    expect(output).toContain("●");
  });

  it("confirms and emits a delete action for the selected session", () => {
    const sessions = [
      record({
        id: "one",
        projectId: "project-a",
        title: "First chat",
        updatedAt: 300,
      }),
      record({
        id: "two",
        projectId: "project-a",
        title: "Second chat",
        updatedAt: 200,
      }),
      record({
        id: "three",
        projectId: "project-a",
        title: "Third chat",
        updatedAt: 100,
      }),
    ];
    const actions: SessionCenterAction[] = [];
    const component = new SessionCenterComponent(
      sessions,
      [],
      theme,
      tui,
      (action) => actions.push(action),
      defaultSessionCenterState("project-a"),
      undefined,
      { key: "project-a", label: "alpha" },
    );
    component.handleInput("\u001b[B");
    component.handleInput("d");
    expect(actions).toEqual([]);
    expect(component.render(100).join("\n")).toContain("Permanently delete 'Second chat'?");
    component.handleInput("\r");
    expect(actions[0]?.type).toBe("delete");
    expect(actions[0]?.sessionId).toBe("two");
    expect(actions[0]?.state.selectedSessionId).toBe("three");

    const reopened = new SessionCenterComponent(
      sessions.filter((session) => session.id !== "two"),
      [],
      theme,
      tui,
      (action) => actions.push(action),
      actions[0]!.state,
      undefined,
      { key: "project-a", label: "alpha" },
    );
    reopened.handleInput("d");
    reopened.handleInput("\r");
    expect(actions[1]?.sessionId).toBe("three");
  });

  it("cancels an in-list delete without emitting an action", () => {
    const actions: SessionCenterAction[] = [];
    const component = new SessionCenterComponent(
      [record({ id: "one", projectId: "project-a", title: "Alpha chat" })],
      [],
      theme,
      tui,
      (action) => actions.push(action),
      defaultSessionCenterState("project-a"),
      undefined,
      { key: "project-a", label: "alpha" },
    );
    component.handleInput("d");
    component.handleInput("n");
    expect(actions).toEqual([]);
    expect(component.render(100).join("\n")).not.toContain("Permanently delete 'Alpha chat'?");
  });

  it("explains that deleting the current session starts a replacement", () => {
    const component = new SessionCenterComponent(
      [record({ id: "current", projectId: "project-a", title: "Current chat" })],
      [],
      theme,
      tui,
      () => {},
      defaultSessionCenterState("project-a"),
      "current",
      { key: "project-a", label: "alpha" },
    );
    component.handleInput("d");
    expect(component.render(140).join("\n")).toContain(
      "Permanently delete current 'Current chat' and start a new conversation?",
    );
  });

  it("shows an empty state for a project without sessions", () => {
    const component = new SessionCenterComponent(
      [],
      [],
      theme,
      tui,
      () => {},
      defaultSessionCenterState("project-a"),
      undefined,
      { key: "project-a", label: "alpha" },
    );
    const output = component.render(80).join("\n");
    expect(output).toContain("No conversations in this view.");
  });
});
