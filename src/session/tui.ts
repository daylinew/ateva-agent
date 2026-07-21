import {
  decodeKittyPrintable,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

import type {
  AtevaProjectSummary,
  AtevaSessionRecord,
  SessionArchiveFilter,
} from "./catalog.js";

export const ALL_PROJECTS_KEY = "all";
export const GLOBAL_PROJECT_KEY = "global";

export interface SessionCenterState {
  archived: SessionArchiveFilter;
  projectKey: string;
  search: string;
  selectedSessionId: string | undefined;
  /** Last highlighted row, used to keep the cursor in place when the
   *  previously selected session disappears (e.g. after a delete). */
  selectedIndex?: number;
}

export type SessionCenterActionType =
  | "close"
  | "new"
  | "resume"
  | "archive"
  | "restore"
  | "rename"
  | "delete";

export interface SessionCenterAction {
  type: SessionCenterActionType;
  state: SessionCenterState;
  sessionId?: string;
}

export interface SessionCenterProjectOption {
  key: string;
  label: string;
  count: number;
}

export function defaultSessionCenterState(
  projectKey: string = ALL_PROJECTS_KEY,
): SessionCenterState {
  return {
    archived: "active",
    projectKey,
    search: "",
    selectedSessionId: undefined,
  };
}

export function filterSessionCenterSessions(
  sessions: readonly AtevaSessionRecord[],
  state: SessionCenterState,
): AtevaSessionRecord[] {
  const query = state.search.trim().toLowerCase();
  return sessions
    .filter((session) => {
      if (state.archived === "active" && session.archivedAt !== undefined) return false;
      if (state.archived === "archived" && session.archivedAt === undefined) return false;
      if (state.projectKey === GLOBAL_PROJECT_KEY && session.scope !== "global") return false;
      if (
        state.projectKey !== ALL_PROJECTS_KEY &&
        state.projectKey !== GLOBAL_PROJECT_KEY &&
        session.projectId !== state.projectKey
      ) {
        return false;
      }
      if (!query) return true;
      return [
        session.title,
        session.preview,
        session.projectName,
        session.cwd,
        session.agentId,
        session.model,
      ].some((value) => value?.toLowerCase().includes(query));
    })
    .sort((left, right) => {
      const leftTime = left.lastOpenedAt ?? left.updatedAt;
      const rightTime = right.lastOpenedAt ?? right.updatedAt;
      return rightTime - leftTime || right.updatedAt - left.updatedAt || right.id.localeCompare(left.id);
    });
}

export function createSessionCenterProjectOptions(
  sessions: readonly AtevaSessionRecord[],
  projects: readonly AtevaProjectSummary[],
  archived: SessionArchiveFilter,
): SessionCenterProjectOption[] {
  const visible = sessions.filter((session) => {
    if (archived === "active") return session.archivedAt === undefined;
    if (archived === "archived") return session.archivedAt !== undefined;
    return true;
  });
  const countFor = (predicate: (session: AtevaSessionRecord) => boolean): number =>
    visible.filter(predicate).length;
  return [
    { key: ALL_PROJECTS_KEY, label: "All conversations", count: visible.length },
    {
      key: GLOBAL_PROJECT_KEY,
      label: "No project",
      count: countFor((session) => session.scope === "global"),
    },
    ...projects.map((project) => ({
      key: project.id,
      label: project.name,
      count: countFor((session) => session.projectId === project.id),
    })),
  ];
}

export interface SessionCenterCurrentProject {
  key: string;
  label: string;
}

export class SessionCenterComponent implements Component, Focusable {
  focused = true;

  readonly #sessions: readonly AtevaSessionRecord[];
  readonly #projects: readonly AtevaProjectSummary[];
  readonly #theme: Theme;
  readonly #tui: TUI;
  readonly #done: (action: SessionCenterAction) => void;
  readonly #state: SessionCenterState;
  readonly #activeSessionId: string | undefined;
  readonly #currentProject: SessionCenterCurrentProject | undefined;
  #selectedIndex = 0;
  #searching = false;
  #pendingDeleteSessionId: string | undefined;

  constructor(
    sessions: readonly AtevaSessionRecord[],
    projects: readonly AtevaProjectSummary[],
    theme: Theme,
    tui: TUI,
    done: (action: SessionCenterAction) => void,
    initialState: SessionCenterState = defaultSessionCenterState(),
    activeSessionId?: string,
    currentProject?: SessionCenterCurrentProject,
  ) {
    this.#sessions = sessions;
    this.#projects = projects;
    this.#theme = theme;
    this.#tui = tui;
    this.#done = done;
    this.#state = { ...initialState };
    this.#activeSessionId = activeSessionId;
    this.#currentProject = currentProject;
    this.#ensureProjectExists();
    this.#syncSelection();
  }

  invalidate(): void {
    // Rendering is derived from current state and does not use a cache.
  }

  render(width: number): string[] {
    const safeWidth = Math.max(40, width);
    const height = Math.max(12, this.#tui.terminal.rows - 2);
    const sessions = this.#filteredSessions();
    const bodyRows = Math.max(6, height - 5);
    const start = viewportStart(this.#selectedIndex, sessions.length, bodyRows);

    const lines = [this.#header(safeWidth), this.#filterLine(safeWidth), this.#rule(safeWidth)];
    if (sessions.length === 0) {
      lines.push(...this.#emptyLines(safeWidth));
    } else {
      for (let row = 0; row < bodyRows; row += 1) {
        const session = sessions[start + row];
        lines.push(
          session
            ? this.#sessionRow(session, session.id === this.#selectedSession()?.id, safeWidth)
            : " ".repeat(safeWidth),
        );
      }
    }
    lines.push(this.#footer(safeWidth));
    return lines;
  }

  handleInput(data: string): void {
    if (this.#pendingDeleteSessionId) {
      this.#handleDeleteConfirmation(data);
      return;
    }
    if (this.#searching) {
      this.#handleSearchInput(data);
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
      this.#finish("close");
    } else if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.#moveSelection(-1);
    } else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.#moveSelection(1);
    } else if (matchesKey(data, Key.pageUp)) {
      this.#moveSelection(-10);
    } else if (matchesKey(data, Key.pageDown)) {
      this.#moveSelection(10);
    } else if (matchesKey(data, Key.home)) {
      this.#selectedIndex = 0;
      this.#requestRender();
    } else if (matchesKey(data, Key.end)) {
      this.#selectedIndex = Math.max(0, this.#filteredSessions().length - 1);
      this.#requestRender();
    } else if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.#cycleProject(1);
    } else if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
      this.#cycleProject(-1);
    } else if (matchesKey(data, "v")) {
      this.#cycleArchiveFilter();
    } else if (matchesKey(data, Key.slash)) {
      this.#searching = true;
      this.#requestRender();
    } else if (matchesKey(data, Key.enter)) {
      this.#finishForSelected("resume");
    } else if (matchesKey(data, "a")) {
      const selected = this.#selectedSession();
      if (selected) this.#finishForSelected(selected.archivedAt === undefined ? "archive" : "restore");
    } else if (matchesKey(data, "r")) {
      this.#finishForSelected("rename");
    } else if (matchesKey(data, "d")) {
      this.#requestDeleteForSelected();
    } else if (matchesKey(data, "n")) {
      this.#finish("new");
    }
  }

  #header(width: number): string {
    const count = this.#filteredSessions().length;
    const project = this.#projectOptions().find((item) => item.key === this.#state.projectKey);
    const prefix = " Sessions";
    const metaPlain = `  ${project?.label ?? "All conversations"} · ${count}`;
    const budget = Math.max(0, width - 1 - visibleWidth(prefix));
    return (
      this.#theme.fg("accent", "▍") +
      this.#theme.bold(this.#theme.fg("text", prefix)) +
      this.#theme.fg("muted", truncateToWidth(metaPlain, budget, "…", true))
    );
  }

  #filterLine(width: number): string {
    const archiveLabel =
      this.#state.archived === "active"
        ? "Active"
        : this.#state.archived === "archived"
          ? "Archived"
          : "Active + archived";
    const search = this.#searching
      ? `  Search: ${this.#state.search}▌`
      : this.#state.search
        ? `  Search: ${this.#state.search}`
        : "";
    return this.#plainLine(`[${archiveLabel}]${search}`, width, "muted");
  }

  #rule(width: number): string {
    return " " + this.#theme.fg("borderMuted", "─".repeat(Math.max(1, width - 2)));
  }

  #sessionRow(session: AtevaSessionRecord, selected: boolean, width: number): string {
    const inner = Math.max(10, width - 1);
    const isCurrent = session.id === this.#activeSessionId;
    const date = formatSessionDate(session.lastOpenedAt ?? session.updatedAt);
    const right = `${session.messageCount} msgs`;
    const marker = isCurrent ? "● " : "";
    const titleBudget = Math.max(
      8,
      inner - 1 - visibleWidth(date) - 2 - visibleWidth(marker) - visibleWidth(right) - 1,
    );
    const title = truncateToWidth(session.title.replace(/[\r\n]+/gu, " "), titleBudget, "…", true);
    const padding = " ".repeat(
      Math.max(
        1,
        inner - 1 - visibleWidth(date) - 2 - visibleWidth(marker) - visibleWidth(title) - visibleWidth(right),
      ),
    );
    const body =
      " " +
      this.#theme.fg("muted", date) +
      "  " +
      (isCurrent ? this.#theme.fg("success", marker) : "") +
      this.#theme.fg("text", isCurrent ? this.#theme.bold(title) : title) +
      padding +
      this.#theme.fg("muted", right);
    const gutter = selected ? this.#theme.fg("accent", "▍") : " ";
    return gutter + (selected ? this.#theme.bg("selectedBg", body) : body);
  }

  #emptyLines(width: number): string[] {
    const hint =
      this.#state.projectKey === ALL_PROJECTS_KEY
        ? "n new conversation"
        : "n new conversation · Tab browse all projects";
    return [
      "",
      this.#plainLine("No conversations in this view.", width, "muted"),
      this.#plainLine(hint, width, "dim"),
      "",
    ];
  }

  #footer(width: number): string {
    const pendingDelete = this.#pendingDeleteSession();
    const text = pendingDelete
      ? pendingDelete.id === this.#activeSessionId
        ? `Permanently delete current '${pendingDelete.title.replace(/[\r\n]+/gu, " ")}' and start a new conversation? Enter/y confirm · Esc/n cancel`
        : `Permanently delete '${pendingDelete.title.replace(/[\r\n]+/gu, " ")}'? Enter/y confirm · Esc/n cancel`
      : this.#searching
        ? "Type to search · Enter accept · Esc stop · Backspace delete"
        : "↑↓ navigate · Enter resume · d delete · n new · / search · Tab project · r rename · a archive · q close";
    return this.#plainLine(text, width, "dim");
  }

  #plainLine(text: string, width: number, color: "dim" | "muted"): string {
    const fit = truncateToWidth(" " + text, width, "…", true);
    return this.#theme.fg(color, fit);
  }

  #handleSearchInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
      this.#searching = false;
      this.#syncSelection();
      this.#requestRender();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.#state.search = Array.from(this.#state.search).slice(0, -1).join("");
      this.#syncSelection();
      this.#requestRender();
      return;
    }
    const printable = decodeKittyPrintable(data) ?? (data.length === 1 ? data : undefined);
    if (printable && printable >= " " && printable !== "\x7f") {
      this.#state.search += printable;
      this.#syncSelection();
      this.#requestRender();
    }
  }

  #cycleArchiveFilter(): void {
    const filters: SessionArchiveFilter[] = ["active", "archived", "all"];
    const index = filters.indexOf(this.#state.archived);
    this.#state.archived = filters[(index + 1) % filters.length] ?? "active";
    this.#ensureProjectExists();
    this.#syncSelection();
    this.#requestRender();
  }

  #cycleProject(delta: number): void {
    const options = this.#projectOptions();
    if (options.length === 0) return;
    const index = Math.max(0, options.findIndex((item) => item.key === this.#state.projectKey));
    this.#state.projectKey = options[(index + delta + options.length) % options.length]?.key ?? ALL_PROJECTS_KEY;
    this.#syncSelection();
    this.#requestRender();
  }

  #moveSelection(delta: number): void {
    const sessions = this.#filteredSessions();
    if (sessions.length === 0) return;
    this.#selectedIndex = Math.max(0, Math.min(sessions.length - 1, this.#selectedIndex + delta));
    this.#state.selectedSessionId = sessions[this.#selectedIndex]?.id;
    this.#state.selectedIndex = this.#selectedIndex;
    this.#requestRender();
  }

  #syncSelection(): void {
    const sessions = this.#filteredSessions();
    const requested = this.#state.selectedSessionId;
    const index = requested ? sessions.findIndex((session) => session.id === requested) : -1;
    if (index >= 0) {
      this.#selectedIndex = index;
    } else {
      // The previously selected session is gone (e.g. just deleted): keep the
      // cursor at its last position so the next row slides under the cursor
      // instead of snapping back to the top of the list.
      const fallback = this.#state.selectedIndex ?? this.#selectedIndex;
      this.#selectedIndex = Math.min(Math.max(0, fallback), Math.max(0, sessions.length - 1));
    }
    this.#state.selectedSessionId = sessions[this.#selectedIndex]?.id;
    this.#state.selectedIndex = this.#selectedIndex;
  }

  #ensureProjectExists(): void {
    if (!this.#projectOptions().some((item) => item.key === this.#state.projectKey)) {
      this.#state.projectKey = ALL_PROJECTS_KEY;
    }
  }

  #filteredSessions(): AtevaSessionRecord[] {
    return filterSessionCenterSessions(this.#sessions, this.#state);
  }

  #projectOptions(): SessionCenterProjectOption[] {
    const options = createSessionCenterProjectOptions(
      this.#sessions,
      this.#projects,
      this.#state.archived,
    );
    const current = this.#currentProject;
    if (current && !options.some((item) => item.key === current.key)) {
      // Keep the current project selectable even when it has no sessions yet.
      return [
        options[0] ?? { key: ALL_PROJECTS_KEY, label: "All conversations", count: 0 },
        { key: current.key, label: current.label, count: 0 },
        ...options.slice(1),
      ];
    }
    return options;
  }

  #selectedSession(): AtevaSessionRecord | undefined {
    return this.#filteredSessions()[this.#selectedIndex];
  }

  #pendingDeleteSession(): AtevaSessionRecord | undefined {
    const id = this.#pendingDeleteSessionId;
    return id ? this.#sessions.find((session) => session.id === id) : undefined;
  }

  #requestDeleteForSelected(): void {
    const selected = this.#selectedSession();
    if (!selected) return;
    this.#pendingDeleteSessionId = selected.id;
    this.#requestRender();
  }

  #handleDeleteConfirmation(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, "n")) {
      this.#pendingDeleteSessionId = undefined;
      this.#requestRender();
      return;
    }
    if (!matchesKey(data, Key.enter) && !matchesKey(data, "y")) return;

    const sessionId = this.#pendingDeleteSessionId;
    if (!sessionId) return;
    const sessions = this.#filteredSessions();
    const index = sessions.findIndex((session) => session.id === sessionId);
    const nextSelection = sessions[index + 1] ?? sessions[index - 1];
    this.#state.selectedSessionId = nextSelection?.id;
    if (index >= 0) {
      this.#state.selectedIndex = index;
    } else {
      delete this.#state.selectedIndex;
    }
    this.#done({
      type: "delete",
      sessionId,
      state: { ...this.#state },
    });
  }

  #finishForSelected(type: SessionCenterActionType): void {
    const selected = this.#selectedSession();
    if (!selected) return;
    this.#state.selectedSessionId = selected.id;
    this.#state.selectedIndex = this.#selectedIndex;
    this.#done({ type, sessionId: selected.id, state: { ...this.#state } });
  }

  #finish(type: SessionCenterActionType): void {
    this.#done({ type, state: { ...this.#state } });
  }

  #requestRender(): void {
    this.#tui.requestRender();
  }
}

function viewportStart(selected: number, total: number, visible: number): number {
  if (total <= visible) return 0;
  return Math.max(0, Math.min(total - visible, selected - Math.floor(visible / 2)));
}

function formatSessionDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return (
      String(date.getHours()).padStart(2, "0") +
      ":" +
      String(date.getMinutes()).padStart(2, "0")
    );
  }
  return (
    String(date.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(date.getDate()).padStart(2, "0")
  );
}
