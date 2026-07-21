import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ExecutionRunStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "guarded"
  | "interrupted";

export interface ExecutionRunRecord {
  id: string;
  kind: string;
  cwd: string;
  status: ExecutionRunStatus;
  request: unknown;
  checkpoint?: unknown;
  result?: unknown;
  error?: string;
  ownerPid: number;
  startedAt: number;
  heartbeatAt: number;
  updatedAt: number;
  finishedAt?: number;
}

export interface ExecutionRunEvent {
  sequence: number;
  runId: string;
  type: string;
  data?: unknown;
  createdAt: number;
}

interface RunRow {
  id: string;
  kind: string;
  cwd: string;
  status: ExecutionRunStatus;
  request_json: string;
  checkpoint_json: string | null;
  result_json: string | null;
  error: string | null;
  owner_pid: number;
  started_at: number;
  heartbeat_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface EventRow {
  sequence: number;
  run_id: string;
  type: string;
  data_json: string | null;
  created_at: number;
}

/** Durable lease and event journal for unattended agent processes. */
export class ExecutionRunStore {
  readonly file: string;
  readonly #database: DatabaseSync;
  readonly #now: () => number;
  #closed = false;

  constructor(file: string, options: { now?: () => number } = {}) {
    this.file = file;
    this.#now = options.now ?? Date.now;
    mkdirSync(dirname(file), { recursive: true });
    this.#database = new DatabaseSync(file);
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#migrate();
  }

  start(input: { id: string; kind: string; cwd: string; request: unknown; ownerPid?: number }): void {
    this.#assertOpen();
    const now = this.#now();
    this.#database.prepare([
      "INSERT INTO execution_runs (",
      "  id, kind, cwd, status, request_json, owner_pid,",
      "  started_at, heartbeat_at, updated_at",
      ") VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)",
    ].join("\n")).run(
      input.id,
      input.kind,
      input.cwd,
      JSON.stringify(input.request),
      input.ownerPid ?? process.pid,
      now,
      now,
      now,
    );
    this.appendEvent(input.id, "started", { ownerPid: input.ownerPid ?? process.pid });
  }

  heartbeat(id: string, ownerPid = process.pid): boolean {
    this.#assertOpen();
    const now = this.#now();
    return this.#database.prepare([
      "UPDATE execution_runs SET heartbeat_at = ?, updated_at = ?",
      "WHERE id = ? AND owner_pid = ? AND status = 'running'",
    ].join("\n")).run(now, now, id, ownerPid).changes === 1;
  }

  checkpoint(id: string, checkpoint: unknown): void {
    this.#updateRunning(id, "checkpoint_json = ?, updated_at = ?", JSON.stringify(checkpoint), this.#now());
    this.appendEvent(id, "checkpoint", checkpoint);
  }

  appendEvent(id: string, type: string, data?: unknown): void {
    this.#assertOpen();
    this.#database.prepare(
      "INSERT INTO execution_events (run_id, type, data_json, created_at) VALUES (?, ?, ?, ?)",
    ).run(id, type, data === undefined ? null : JSON.stringify(data), this.#now());
  }

  finish(id: string, status: Exclude<ExecutionRunStatus, "running">, options: { result?: unknown; error?: string } = {}): void {
    this.#assertOpen();
    const now = this.#now();
    const updated = this.#database.prepare([
      "UPDATE execution_runs SET status = ?, result_json = ?, error = ?,",
      "  finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
    ].join("\n")).run(
      status,
      options.result === undefined ? null : JSON.stringify(options.result),
      options.error ?? null,
      now,
      now,
      id,
    );
    if (updated.changes !== 1) throw new Error(`Execution run is not active: ${id}`);
    this.appendEvent(id, "finished", { status, ...(options.error ? { error: options.error } : {}) });
  }

  recoverStale(staleBefore: number): string[] {
    this.#assertOpen();
    const rows = this.#database.prepare(
      "SELECT id FROM execution_runs WHERE status = 'running' AND heartbeat_at < ?",
    ).all(staleBefore) as Array<{ id: string }>;
    if (rows.length === 0) return [];
    const now = this.#now();
    const statement = this.#database.prepare([
      "UPDATE execution_runs SET status = 'interrupted',",
      "  error = 'Process heartbeat expired; explicit resume is required.',",
      "  finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
    ].join("\n"));
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows) statement.run(now, now, row.id);
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
    return rows.map((row) => row.id);
  }

  get(id: string): ExecutionRunRecord | undefined {
    this.#assertOpen();
    const row = this.#database.prepare("SELECT * FROM execution_runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
    return row ? mapRun(row) : undefined;
  }

  list(limit = 100): ExecutionRunRecord[] {
    this.#assertOpen();
    const rows = this.#database.prepare(
      "SELECT * FROM execution_runs ORDER BY updated_at DESC LIMIT ?",
    ).all(Math.max(1, Math.min(1_000, limit))) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  listEvents(id: string): ExecutionRunEvent[] {
    this.#assertOpen();
    const rows = this.#database.prepare(
      "SELECT * FROM execution_events WHERE run_id = ? ORDER BY sequence",
    ).all(id) as unknown as EventRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      runId: row.run_id,
      type: row.type,
      ...(row.data_json ? { data: JSON.parse(row.data_json) as unknown } : {}),
      createdAt: row.created_at,
    }));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #updateRunning(id: string, assignment: string, ...parameters: Array<string | number>): void {
    this.#assertOpen();
    const updated = this.#database.prepare(
      `UPDATE execution_runs SET ${assignment} WHERE id = ? AND status = 'running'`,
    ).run(...parameters, id);
    if (updated.changes !== 1) throw new Error(`Execution run is not active: ${id}`);
  }

  #migrate(): void {
    this.#database.exec([
      "CREATE TABLE IF NOT EXISTS execution_runs (",
      "  id TEXT PRIMARY KEY, kind TEXT NOT NULL, cwd TEXT NOT NULL,",
      "  status TEXT NOT NULL, request_json TEXT NOT NULL, checkpoint_json TEXT,",
      "  result_json TEXT, error TEXT, owner_pid INTEGER NOT NULL,",
      "  started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL,",
      "  updated_at INTEGER NOT NULL, finished_at INTEGER",
      ");",
      "CREATE TABLE IF NOT EXISTS execution_events (",
      "  sequence INTEGER PRIMARY KEY AUTOINCREMENT,",
      "  run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE,",
      "  type TEXT NOT NULL, data_json TEXT, created_at INTEGER NOT NULL",
      ");",
      "CREATE INDEX IF NOT EXISTS execution_runs_status_heartbeat",
      "  ON execution_runs(status, heartbeat_at);",
      "CREATE INDEX IF NOT EXISTS execution_events_run_sequence",
      "  ON execution_events(run_id, sequence);",
    ].join("\n"));
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Execution run store is closed.");
  }
}

function mapRun(row: RunRow): ExecutionRunRecord {
  return {
    id: row.id,
    kind: row.kind,
    cwd: row.cwd,
    status: row.status,
    request: JSON.parse(row.request_json) as unknown,
    ...(row.checkpoint_json ? { checkpoint: JSON.parse(row.checkpoint_json) as unknown } : {}),
    ...(row.result_json ? { result: JSON.parse(row.result_json) as unknown } : {}),
    ...(row.error ? { error: row.error } : {}),
    ownerPid: row.owner_pid,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    updatedAt: row.updated_at,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
  };
}
