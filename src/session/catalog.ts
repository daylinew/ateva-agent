import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AtevaProjectInfo } from "./project.js";

export type SessionScope = "project" | "global";
export type SessionArchiveFilter = "active" | "archived" | "all";

export interface AtevaSessionRecord {
  id: string;
  sessionFile: string;
  scope: SessionScope;
  projectId?: string;
  projectRoot?: string;
  projectName?: string;
  cwd: string;
  title: string;
  preview: string;
  agentId?: string;
  model?: string;
  parentSessionFile?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  archivedAt?: number;
}

export interface AtevaProjectSummary extends AtevaProjectInfo {
  activeSessions: number;
  archivedSessions: number;
  updatedAt: number;
}

export interface UpsertSessionInput {
  id: string;
  sessionFile: string;
  scope: SessionScope;
  project?: AtevaProjectInfo;
  cwd: string;
  title: string;
  preview?: string;
  agentId?: string;
  model?: string;
  parentSessionFile?: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
}

export interface SessionListFilter {
  archived?: SessionArchiveFilter;
  scope?: SessionScope;
  projectId?: string;
  search?: string;
  limit?: number;
}

interface SessionRow {
  id: string;
  session_file: string;
  scope: SessionScope;
  project_id: string | null;
  project_root: string | null;
  project_name: string | null;
  cwd: string;
  title: string;
  preview: string;
  agent_id: string | null;
  model: string | null;
  parent_session_file: string | null;
  message_count: number;
  created_at: number;
  updated_at: number;
  last_opened_at: number | null;
  archived_at: number | null;
}

interface ProjectSummaryRow {
  id: string;
  root: string;
  name: string;
  active_sessions: number;
  archived_sessions: number;
  updated_at: number;
}

type SqlValue = string | number | null;

export class SessionCatalog {
  readonly file: string;
  readonly #database: DatabaseSync;
  #closed = false;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.#database = new DatabaseSync(file);
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#migrate();
  }

  upsertSession(input: UpsertSessionInput): AtevaSessionRecord {
    this.#assertOpen();
    if (input.project) this.upsertProject(input.project, input.updatedAt);
    this.#database.prepare([
      "INSERT INTO sessions (",
      "  id, session_file, scope, project_id, cwd, title, preview, agent_id, model,",
      "  parent_session_file, message_count, created_at, updated_at, last_opened_at",
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      "ON CONFLICT(id) DO UPDATE SET",
      "  session_file = excluded.session_file,",
      "  scope = excluded.scope,",
      "  project_id = excluded.project_id,",
      "  cwd = excluded.cwd,",
      "  title = excluded.title,",
      "  preview = excluded.preview,",
      "  agent_id = COALESCE(excluded.agent_id, sessions.agent_id),",
      "  model = COALESCE(excluded.model, sessions.model),",
      "  parent_session_file = excluded.parent_session_file,",
      "  message_count = excluded.message_count,",
      "  created_at = MIN(sessions.created_at, excluded.created_at),",
      "  updated_at = MAX(sessions.updated_at, excluded.updated_at),",
      "  last_opened_at = COALESCE(excluded.last_opened_at, sessions.last_opened_at)",
    ].join("\n")).run(
      input.id,
      input.sessionFile,
      input.scope,
      input.project?.id ?? null,
      input.cwd,
      input.title,
      input.preview ?? "",
      input.agentId ?? null,
      input.model ?? null,
      input.parentSessionFile ?? null,
      Math.max(0, input.messageCount),
      input.createdAt,
      input.updatedAt,
      input.lastOpenedAt ?? null,
    );
    return this.require(input.id);
  }

  upsertProject(project: AtevaProjectInfo, updatedAt = Date.now()): void {
    this.#assertOpen();
    this.#database.prepare([
      "INSERT INTO projects (id, root, name, created_at, updated_at)",
      "VALUES (?, ?, ?, ?, ?)",
      "ON CONFLICT(id) DO UPDATE SET",
      "  root = excluded.root,",
      "  name = excluded.name,",
      "  updated_at = MAX(projects.updated_at, excluded.updated_at)",
    ].join("\n")).run(project.id, project.root, project.name, updatedAt, updatedAt);
  }

  get(id: string): AtevaSessionRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare(this.#selectSql() + " WHERE s.id = ?")
      .get(id) as unknown as SessionRow | undefined;
    return row ? mapSessionRow(row) : undefined;
  }

  require(id: string): AtevaSessionRecord {
    const session = this.get(id);
    if (!session) throw new Error("Unknown ATEVA Agent session: " + id);
    return session;
  }

  list(filter: SessionListFilter = {}): AtevaSessionRecord[] {
    this.#assertOpen();
    const conditions: string[] = [];
    const parameters: SqlValue[] = [];
    const archived = filter.archived ?? "active";
    if (archived === "active") conditions.push("s.archived_at IS NULL");
    if (archived === "archived") conditions.push("s.archived_at IS NOT NULL");
    if (filter.scope) {
      conditions.push("s.scope = ?");
      parameters.push(filter.scope);
    }
    if (filter.projectId) {
      conditions.push("s.project_id = ?");
      parameters.push(filter.projectId);
    }
    if (filter.search?.trim()) {
      const search = "%" + escapeLike(filter.search.trim()) + "%";
      conditions.push([
        "(",
        "lower(s.title) LIKE lower(?) ESCAPE '\\' OR",
        "lower(s.preview) LIKE lower(?) ESCAPE '\\' OR",
        "lower(s.cwd) LIKE lower(?) ESCAPE '\\' OR",
        "lower(COALESCE(p.name, '')) LIKE lower(?) ESCAPE '\\'",
        ")",
      ].join(" "));
      parameters.push(search, search, search, search);
    }
    const limit = Math.min(5_000, Math.max(1, filter.limit ?? 500));
    parameters.push(limit);
    const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
    const rows = this.#database.prepare(
      this.#selectSql() + where + " ORDER BY s.updated_at DESC, s.id DESC LIMIT ?",
    ).all(...parameters) as unknown as SessionRow[];
    return rows.map(mapSessionRow);
  }

  listProjects(): AtevaProjectSummary[] {
    this.#assertOpen();
    const rows = this.#database.prepare([
      "SELECT p.id, p.root, p.name,",
      "  SUM(CASE WHEN s.id IS NOT NULL AND s.archived_at IS NULL THEN 1 ELSE 0 END) AS active_sessions,",
      "  SUM(CASE WHEN s.archived_at IS NOT NULL THEN 1 ELSE 0 END) AS archived_sessions,",
      "  MAX(COALESCE(s.updated_at, p.updated_at)) AS updated_at",
      "FROM projects p",
      "LEFT JOIN sessions s ON s.project_id = p.id",
      "GROUP BY p.id, p.root, p.name",
      "ORDER BY updated_at DESC, p.name ASC",
    ].join("\n")).all() as unknown as ProjectSummaryRow[];
    return rows.map((row) => ({
      id: row.id,
      root: row.root,
      name: row.name,
      activeSessions: row.active_sessions,
      archivedSessions: row.archived_sessions,
      updatedAt: row.updated_at,
    }));
  }

  rename(id: string, title: string, updatedAt = Date.now()): AtevaSessionRecord {
    this.#assertOpen();
    const normalized = title.trim();
    if (!normalized) throw new Error("Session title cannot be empty.");
    this.require(id);
    this.#database.prepare(
      "UPDATE sessions SET title = ?, updated_at = MAX(updated_at, ?) WHERE id = ?",
    ).run(normalized, updatedAt, id);
    return this.require(id);
  }

  setArchived(id: string, archivedAt: number | undefined): AtevaSessionRecord {
    this.#assertOpen();
    this.require(id);
    this.#database.prepare(
      "UPDATE sessions SET archived_at = ?, updated_at = MAX(updated_at, ?) WHERE id = ?",
    ).run(archivedAt ?? null, archivedAt ?? Date.now(), id);
    return this.require(id);
  }

  touch(id: string, openedAt = Date.now()): AtevaSessionRecord {
    this.#assertOpen();
    this.require(id);
    this.#database.prepare(
      "UPDATE sessions SET last_opened_at = ?, updated_at = MAX(updated_at, ?) WHERE id = ?",
    ).run(openedAt, openedAt, id);
    return this.require(id);
  }

  delete(id: string): boolean {
    this.#assertOpen();
    const result = this.#database.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    return result.changes > 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #selectSql(): string {
    return [
      "SELECT",
      "  s.id, s.session_file, s.scope, s.project_id, p.root AS project_root,",
      "  p.name AS project_name, s.cwd, s.title, s.preview, s.agent_id, s.model,",
      "  s.parent_session_file, s.message_count, s.created_at, s.updated_at,",
      "  s.last_opened_at, s.archived_at",
      "FROM sessions s",
      "LEFT JOIN projects p ON p.id = s.project_id",
    ].join("\n");
  }

  #migrate(): void {
    this.#database.exec([
      "CREATE TABLE IF NOT EXISTS projects (",
      "  id TEXT PRIMARY KEY,",
      "  root TEXT NOT NULL UNIQUE,",
      "  name TEXT NOT NULL,",
      "  created_at INTEGER NOT NULL,",
      "  updated_at INTEGER NOT NULL",
      ") STRICT;",
      "CREATE TABLE IF NOT EXISTS sessions (",
      "  id TEXT PRIMARY KEY,",
      "  session_file TEXT NOT NULL UNIQUE,",
      "  scope TEXT NOT NULL CHECK (scope IN ('project', 'global')),",
      "  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,",
      "  cwd TEXT NOT NULL,",
      "  title TEXT NOT NULL,",
      "  preview TEXT NOT NULL DEFAULT '',",
      "  agent_id TEXT,",
      "  model TEXT,",
      "  parent_session_file TEXT,",
      "  message_count INTEGER NOT NULL DEFAULT 0,",
      "  created_at INTEGER NOT NULL,",
      "  updated_at INTEGER NOT NULL,",
      "  last_opened_at INTEGER,",
      "  archived_at INTEGER",
      ") STRICT;",
      "CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC);",
      "CREATE INDEX IF NOT EXISTS sessions_project_idx ON sessions(project_id, updated_at DESC);",
      "CREATE INDEX IF NOT EXISTS sessions_archive_idx ON sessions(archived_at, updated_at DESC);",
      "PRAGMA user_version = 1;",
    ].join("\n"));
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Session catalog is closed.");
  }
}

function mapSessionRow(row: SessionRow): AtevaSessionRecord {
  return {
    id: row.id,
    sessionFile: row.session_file,
    scope: row.scope,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.project_root ? { projectRoot: row.project_root } : {}),
    ...(row.project_name ? { projectName: row.project_name } : {}),
    cwd: row.cwd,
    title: row.title,
    preview: row.preview,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.parent_session_file ? { parentSessionFile: row.parent_session_file } : {}),
    messageCount: row.message_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_opened_at === null ? {} : { lastOpenedAt: row.last_opened_at }),
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
  };
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
