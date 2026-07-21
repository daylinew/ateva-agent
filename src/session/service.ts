import { existsSync } from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import {
  SessionManager,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";

import type { AtevaPaths } from "../config/paths.js";
import {
  SessionCatalog,
  type AtevaProjectSummary,
  type AtevaSessionRecord,
  type SessionListFilter,
  type SessionScope,
} from "./catalog.js";
import { resolveProjectInfo, sameProjectPath } from "./project.js";

export interface SessionReconcileResult {
  discovered: number;
  indexed: number;
}

export interface RegisterSessionOptions {
  scope?: SessionScope;
  agentId?: string;
  model?: string;
  lastOpenedAt?: number;
}

export class SessionService {
  readonly paths: AtevaPaths;
  readonly catalog: SessionCatalog;
  readonly #ownsCatalog: boolean;

  constructor(paths: AtevaPaths, catalog?: SessionCatalog) {
    this.paths = paths;
    this.catalog = catalog ?? new SessionCatalog(paths.sessionCatalogFile);
    this.#ownsCatalog = catalog === undefined;
  }

  async reconcile(): Promise<SessionReconcileResult> {
    await Promise.all([
      mkdir(this.paths.sessionsDir, { recursive: true }),
      mkdir(this.paths.globalWorkspaceDir, { recursive: true }),
    ]);
    const sessions = await SessionManager.listAll(this.paths.sessionsDir);
    for (const session of sessions) this.registerPiSession(session);
    return { discovered: sessions.length, indexed: sessions.length };
  }

  registerPiSession(
    info: SessionInfo,
    options: RegisterSessionOptions = {},
  ): AtevaSessionRecord {
    const cwd = info.cwd.trim() || this.paths.globalWorkspaceDir;
    const scope = options.scope ?? (
      !info.cwd.trim() || sameProjectPath(cwd, this.paths.globalWorkspaceDir)
        ? "global"
        : "project"
    );
    const project = scope === "project" ? resolveProjectInfo(cwd) : undefined;
    return this.catalog.upsertSession({
      id: info.id,
      sessionFile: resolve(info.path),
      scope,
      ...(project ? { project } : {}),
      cwd: resolve(cwd),
      title: sessionTitle(info),
      preview: sessionPreview(info.firstMessage),
      ...(options.agentId ? { agentId: options.agentId } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(info.parentSessionPath
        ? { parentSessionFile: resolve(info.parentSessionPath) }
        : {}),
      messageCount: info.messageCount,
      createdAt: info.created.getTime(),
      updatedAt: info.modified.getTime(),
      ...(options.lastOpenedAt !== undefined
        ? { lastOpenedAt: options.lastOpenedAt }
        : {}),
    });
  }

  list(filter: SessionListFilter = {}): AtevaSessionRecord[] {
    return this.catalog.list(filter);
  }

  listProjects(): AtevaProjectSummary[] {
    return this.catalog.listProjects();
  }

  archive(id: string, at = Date.now()): AtevaSessionRecord {
    return this.catalog.setArchived(id, at);
  }

  restore(id: string): AtevaSessionRecord {
    return this.catalog.setArchived(id, undefined);
  }

  rename(id: string, title: string): AtevaSessionRecord {
    const normalized = title.trim();
    if (!normalized) throw new Error("Session title cannot be empty.");
    const session = this.catalog.require(id);
    if (!existsSync(session.sessionFile)) {
      throw new Error("Session transcript does not exist: " + session.sessionFile);
    }
    SessionManager.open(session.sessionFile).appendSessionInfo(normalized);
    return this.catalog.rename(id, normalized);
  }

  markOpened(id: string, at = Date.now()): AtevaSessionRecord {
    return this.catalog.touch(id, at);
  }

  async delete(id: string): Promise<boolean> {
    const session = this.catalog.require(id);
    assertManagedSessionPath(this.paths.sessionsDir, session.sessionFile);
    try {
      await unlink(session.sessionFile);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return this.catalog.delete(id);
  }

  close(): void {
    if (this.#ownsCatalog) this.catalog.close();
  }

  dispose(): void {
    this.close();
  }
}

function sessionTitle(info: SessionInfo): string {
  const explicit = info.name?.trim();
  if (explicit) return explicit;
  const preview = sessionPreview(info.firstMessage);
  return preview || "New conversation";
}

function sessionPreview(value: string): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (normalized.length <= 240) return normalized;
  return normalized.slice(0, 237) + "...";
}

function assertManagedSessionPath(sessionsDir: string, sessionFile: string): void {
  const root = resolve(sessionsDir);
  const candidate = resolve(sessionFile);
  const pathFromRoot = relative(root, candidate);
  if (
    pathFromRoot === "" ||
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(".." + sep) ||
    isAbsolute(pathFromRoot)
  ) {
    throw new Error("Refusing to delete a session outside the ATEVA Agent session directory.");
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
