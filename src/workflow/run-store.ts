import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
  JsonValue,
  TerminalStatus,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowRunResult,
  WorkflowRunSnapshot,
} from "./types.js";

export type StoredWorkflowRunStatus = "running" | TerminalStatus;

export interface StartStoredWorkflowRun {
  cwd: string;
  definition: WorkflowDefinition;
  inputs: Record<string, JsonValue>;
  snapshot: WorkflowRunSnapshot;
}

export interface StoredWorkflowRun extends StartStoredWorkflowRun {
  result?: WorkflowRunResult;
  updatedAt: number;
}

export interface StoredWorkflowEvent {
  sequence: number;
  runId: string;
  event: WorkflowEvent;
  createdAt: number;
}

export interface WorkflowRunListFilter {
  status?: StoredWorkflowRunStatus;
  workflowName?: string;
  limit?: number;
}

export interface WorkflowRunStoreWriter {
  startRun(run: StartStoredWorkflowRun): void;
  resumeRun(runId: string, snapshot: WorkflowRunSnapshot): void;
  recordEvent(event: WorkflowEvent, snapshot: WorkflowRunSnapshot): void;
}

interface RunRow {
  run_id: string;
  workflow_name: string;
  cwd: string;
  status: StoredWorkflowRunStatus;
  started_at: string;
  finished_at: string | null;
  definition_json: string;
  inputs_json: string;
  snapshot_json: string;
  result_json: string | null;
  updated_at: number;
}

interface EventRow {
  sequence: number;
  run_id: string;
  event_json: string;
  created_at: number;
}

export class WorkflowRunStore implements WorkflowRunStoreWriter {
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
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#migrate();
  }

  startRun(run: StartStoredWorkflowRun): void {
    this.#assertOpen();
    this.#database.prepare([
      "INSERT INTO workflow_runs (",
      "  run_id, workflow_name, cwd, status, started_at, finished_at,",
      "  definition_json, inputs_json, snapshot_json, result_json, updated_at",
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ].join("\n")).run(
      run.snapshot.runId,
      run.snapshot.workflowName,
      run.cwd,
      run.snapshot.status,
      run.snapshot.startedAt,
      run.snapshot.finishedAt ?? null,
      stringify(run.definition),
      stringify(run.inputs),
      stringify(run.snapshot),
      null,
      this.#now(),
    );
  }

  resumeRun(runId: string, snapshot: WorkflowRunSnapshot): void {
    this.#assertOpen();
    const updated = this.#database.prepare([
      "UPDATE workflow_runs SET status = 'running', finished_at = NULL,",
      "  snapshot_json = ?, result_json = NULL, updated_at = ? WHERE run_id = ?",
    ].join("\n")).run(stringify(snapshot), this.#now(), runId);
    if (updated.changes !== 1) throw new Error(`Unknown ATEVA workflow run: ${runId}`);
  }
  recordEvent(event: WorkflowEvent, snapshot: WorkflowRunSnapshot): void {
    this.#assertOpen();
    const result = event.type === "ateva.workflow.run.completed" ? event.result : undefined;
    const now = this.#now();
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const updated = this.#database.prepare([
        "UPDATE workflow_runs SET",
        "  status = ?, finished_at = ?, snapshot_json = ?,",
        "  result_json = COALESCE(?, result_json), updated_at = ?",
        "WHERE run_id = ?",
      ].join("\n")).run(
        snapshot.status,
        snapshot.finishedAt ?? null,
        stringify(snapshot),
        result ? stringify(result) : null,
        now,
        snapshot.runId,
      );
      if (updated.changes !== 1) {
        throw new Error(`Unknown ATEVA workflow run: ${snapshot.runId}`);
      }
      this.#database.prepare(
        "INSERT INTO workflow_events (run_id, event_json, created_at) VALUES (?, ?, ?)",
      ).run(snapshot.runId, stringify(event), now);
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  get(runId: string): StoredWorkflowRun | undefined {
    this.#assertOpen();
    const row = this.#database.prepare(
      "SELECT * FROM workflow_runs WHERE run_id = ?",
    ).get(runId) as unknown as RunRow | undefined;
    return row ? mapRun(row) : undefined;
  }

  list(filter: WorkflowRunListFilter = {}): StoredWorkflowRun[] {
    this.#assertOpen();
    const conditions: string[] = [];
    const parameters: Array<string | number> = [];
    if (filter.status) {
      conditions.push("status = ?");
      parameters.push(filter.status);
    }
    if (filter.workflowName?.trim()) {
      conditions.push("workflow_name = ?");
      parameters.push(filter.workflowName.trim());
    }
    const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
    parameters.push(Math.min(1_000, Math.max(1, filter.limit ?? 100)));
    const rows = this.#database.prepare(
      "SELECT * FROM workflow_runs" + where + " ORDER BY updated_at DESC, run_id DESC LIMIT ?",
    ).all(...parameters) as unknown as RunRow[];
    return rows.map(mapRun);
  }

  listEvents(runId: string): StoredWorkflowEvent[] {
    this.#assertOpen();
    const rows = this.#database.prepare([
      "SELECT sequence, run_id, event_json, created_at",
      "FROM workflow_events WHERE run_id = ? ORDER BY sequence ASC",
    ].join("\n")).all(runId) as unknown as EventRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      runId: row.run_id,
      event: JSON.parse(row.event_json) as WorkflowEvent,
      createdAt: row.created_at,
    }));
  }

  delete(runId: string): boolean {
    this.#assertOpen();
    return this.#database.prepare(
      "DELETE FROM workflow_runs WHERE run_id = ?",
    ).run(runId).changes === 1;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close();
  }

  #migrate(): void {
    this.#database.exec([
      "CREATE TABLE IF NOT EXISTS workflow_runs (",
      "  run_id TEXT PRIMARY KEY,",
      "  workflow_name TEXT NOT NULL,",
      "  cwd TEXT NOT NULL,",
      "  status TEXT NOT NULL,",
      "  started_at TEXT NOT NULL,",
      "  finished_at TEXT,",
      "  definition_json TEXT NOT NULL,",
      "  inputs_json TEXT NOT NULL,",
      "  snapshot_json TEXT NOT NULL,",
      "  result_json TEXT,",
      "  updated_at INTEGER NOT NULL",
      ");",
      "CREATE TABLE IF NOT EXISTS workflow_events (",
      "  sequence INTEGER PRIMARY KEY AUTOINCREMENT,",
      "  run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,",
      "  event_json TEXT NOT NULL,",
      "  created_at INTEGER NOT NULL",
      ");",
      "CREATE INDEX IF NOT EXISTS workflow_runs_status_updated",
      "  ON workflow_runs(status, updated_at DESC);",
      "CREATE INDEX IF NOT EXISTS workflow_events_run_sequence",
      "  ON workflow_events(run_id, sequence);",
    ].join("\n"));
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("ATEVA workflow run store is closed.");
  }
}

function mapRun(row: RunRow): StoredWorkflowRun {
  const run: StoredWorkflowRun = {
    cwd: row.cwd,
    definition: JSON.parse(row.definition_json) as WorkflowDefinition,
    inputs: JSON.parse(row.inputs_json) as Record<string, JsonValue>,
    snapshot: JSON.parse(row.snapshot_json) as WorkflowRunSnapshot,
    updatedAt: row.updated_at,
  };
  if (row.result_json) run.result = JSON.parse(row.result_json) as WorkflowRunResult;
  return run;
}

function stringify(value: unknown): string {
  return JSON.stringify(value);
}
