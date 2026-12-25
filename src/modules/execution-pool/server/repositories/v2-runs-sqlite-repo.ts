/**
 * The runs of v2 and their stages, in the tables v2_runs and v2_stages of the hub. The statements that make the tables
 * are part of ALL_MIGRATION_STATEMENTS in src/shared/earlier-tables.ts; the composition root migrates them, not this file.
 *
 * An unreadable run is left out of lists and warned about once. A stage history is all or nothing. Asked by id, a broken run throws:
 * "not there" would show it to the owner as a run of an older version. A call SQLite refuses is logged and thrown.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import {
  v2RunRecordSchema, v2StageRecordSchema, type V2ListRunsInput, type V2RunRecord, type V2RunRecordInput,
  type V2RunStatus, type V2StageRecord, type V2StageRecordInput,
} from "@/src/contracts/v2-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export type NewV2Run = Omit<V2RunRecordInput, "createdAt" | "updatedAt">;
export type NewV2Stage = Omit<V2StageRecordInput, "createdAt" | "updatedAt">;
/** A field that is left out stays as it is. `data` and `slices` are replaced as a whole. */
export type V2RunPatch = Partial<Omit<V2RunRecordInput, "runId" | "projectId" | "createdAt" | "updatedAt">>;
export type V2StagePatch = Partial<Omit<V2StageRecordInput, "runId" | "stageKey" | "createdAt" | "updatedAt">>;

export interface V2RunsSqliteRepo {
  /** A run that is already there under this id is returned as it is. */
  createRun(run: NewV2Run): { run: V2RunRecord; created: boolean };
  /** Null when there is no such run. Throws for one that is stored and cannot be read. */
  getRun(runId: string): V2RunRecord | null;
  /** Newest first; a list of ended runs goes by when they ended. `threadId` is the chat of the owner. */
  listRuns(filter?: Partial<V2ListRunsInput>): V2RunRecord[];
  /** Every run in that status, oldest first: what has to be looked at after a restart. */
  listRunsByStatus(status: V2RunStatus, threadId?: string): V2RunRecord[];
  /** Newest stopped run across the whole scope (no 200-run window). */
  latestStoppedRun(filter?: { projectId?: string; threadId?: string }): { runId: string; stoppedAt: number; parentThreadId: string | null } | null;
  /** Newest owner grant spent by any run in this chat (including via spentOwnerThreadId) or project. */
  latestSpentOwnerGrant(filter?: { projectId?: string; threadId?: string }): { runId: string; spentOwnerMessageAt: number; threadId: string | null } | null;
  /** Newest owner message timestamp already spent by any run in this chat or project. */
  latestSpentOwnerMessageAt(filter?: { projectId?: string; threadId?: string }): number | null;
  /**
   * Null when there is no such run, or when `seenUpdatedAt` is given and the run has changed since. `updatedAt` grows
   * with every change, also within one millisecond.
   */
  updateRun(runId: string, patch: V2RunPatch, options?: { seenUpdatedAt?: number }): V2RunRecord | null;
  /**
   * Writes a stage and, in the same transaction, what it costs the run (counters, stage). Call it before BB is asked to
   * start or continue a chat, with `pendingSpawn` set. A stage that is already there is returned unchanged and the run
   * is not touched, so a repeated step counts nothing twice.
   */
  journalStage(stage: NewV2Stage, runPatch?: V2RunPatch): { stage: V2StageRecord; created: boolean };
  updateStage(runId: string, stageKey: string, patch: V2StagePatch): V2StageRecord | null;
  getStage(runId: string, stageKey: string): V2StageRecord | null;
  /** Null if even one stored stage cannot be read. Never use a partial history to decide what may run. */
  readStageHistory(runId: string): V2StageRecord[] | null;
  /** In the order they were written. Throws on incomplete history. */
  listStages(runId: string): V2StageRecord[];
  /** The newest stage of a chat: a warm repair is a new stage in the chat of its author. */
  findStageByThreadId(threadId: string): V2StageRecord | null;
  /** Stages BB was asked to start and has not answered for. */
  listPendingSpawns(): V2StageRecord[];
}

export interface V2RunsSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

/** A column whose name ends in `_json` holds JSON. */
const RUN_COLUMNS: Record<keyof V2RunRecord, string> = {
  runId: "run_id", projectId: "project_id", sectionKey: "section_key", sectionFolder: "section_folder",
  parentThreadId: "parent_thread_id", environmentId: "environment_id", hostId: "host_id", workspaceRoot: "workspace_root",
  runWorkspace: "run_workspace_json", reviewChange: "review_change_json", delivery: "delivery_json", title: "title",
  goal: "goal", status: "status", stage: "stage", slices: "slices_json", currentSliceIndex: "current_slice_index",
  planAttempts: "plan_attempts", buildFixCount: "build_fix_count", reviewRound: "review_round",
  reviewFixCount: "review_fix_count", strongFixCount: "strong_fix_count", ownerGrants: "owner_grants",
  stoppedAt: "stopped_at", stopReason: "stop_reason", error: "error", data: "data_json", createdAt: "created_at",
  updatedAt: "updated_at", completedAt: "completed_at",
};

const STAGE_COLUMNS: Record<keyof V2StageRecord, string> = {
  runId: "run_id", stageKey: "stage_key", stage: "stage", sliceId: "slice_id", threadId: "thread_id", role: "role",
  providerId: "provider_id", model: "model", status: "status", verdict: "verdict", summary: "summary",
  pendingSpawn: "pending_spawn_json", result: "result_json", formRefusals: "form_refusals", tokensTotal: "tokens_total",
  cacheReadTokens: "cache_read_tokens", outputTokens: "output_tokens", underReportedLikely: "under_reported_likely",
  wallMs: "wall_ms", data: "data_json", createdAt: "created_at", updatedAt: "updated_at", completedAt: "completed_at",
};

const ENDED: ReadonlySet<V2RunStatus> = new Set<V2RunStatus>(["completed", "failed", "closed"]);

type Row = Record<string, unknown>;

function toRow(record: object, columns: Record<string, string>): Row {
  const values = record as Row;
  return Object.fromEntries(Object.entries(columns).map(([field, column]) => {
    const value = values[field] ?? null;
    if (value === null) return [column, null];
    if (column.endsWith("_json")) return [column, JSON.stringify(value)];
    return [column, typeof value === "boolean" ? Number(value) : value];
  }));
}

/** Throws for a JSON column that does not hold JSON. */
function fromRow(row: Row, columns: Record<string, string>): Row {
  return Object.fromEntries(Object.entries(columns).map(([field, column]) => {
    const value = row[column];
    if (column.endsWith("_json") && typeof value === "string") return [field, JSON.parse(value) as unknown];
    if (column === "under_reported_likely" && typeof value === "number") return [field, value !== 0];
    return [field, value];
  }));
}

function insertSql(table: string, columns: Record<string, string>, conflict: string): string {
  const names = Object.values(columns);
  return "INSERT INTO " + table + " (" + names.join(", ") + ") VALUES (" + names.map((name) => "@" + name).join(", ") +
    ") ON CONFLICT(" + conflict + ") DO NOTHING";
}

function updateSql(table: string, columns: Record<string, string>, keys: readonly string[]): string {
  const assigned = Object.values(columns).filter((name) => !keys.includes(name)).map((name) => name + " = @" + name);
  return "UPDATE " + table + " SET " + assigned.join(", ") + " WHERE " + keys.map((key) => key + " = @" + key).join(" AND ");
}

function withoutUndefined(patch: object): Row {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
}

export function createV2RunsSqliteRepo(
  bb: Pick<BbPluginApi, "storage">,
  options: V2RunsSqliteRepoOptions = {},
): V2RunsSqliteRepo {
  const logger = options.logger ?? createLogger("V2RunsRepo");
  const nowFn = options.nowFn ?? (() => Date.now());
  let database: Database.Database | null = null;
  const warned = new Set<string>();

  function open(): Database.Database {
    if (database === null) {
      database = options.db ?? bb.storage.database();
      database.pragma("foreign_keys = ON");
    }
    return database;
  }

  function guarded<T>(operation: string, context: Row, work: (db: Database.Database) => T): T {
    try {
      return work(open());
    } catch (error) {
      logger.error(operation, "The database call failed", { ...context, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  function parsed<T>(
    row: unknown,
    columns: Record<string, string>,
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[] }[] } } },
  ): T | null {
    if (row === undefined) return null;
    const stored = row as Row;
    const skip = (fields: string): null => {
      const name = String(stored.run_id) + " " + String(stored.stage_key ?? "");
      if (!warned.has(name)) {
        warned.add(name);
        logger.warn("readRow", "Skipped a stored row that cannot be read", { runId: stored.run_id, stageKey: stored.stage_key, fields });
      }
      return null;
    };
    let record: Row;
    try {
      record = fromRow(stored, columns);
    } catch {
      return skip("invalid JSON");
    }
    const result = schema.safeParse(record);
    return result.success ? result.data : skip(result.error.issues.map((issue) => issue.path.join(".")).join(", "));
  }

  const runFrom = (row: unknown): V2RunRecord | null => parsed(row, RUN_COLUMNS, v2RunRecordSchema);
  const stageFrom = (row: unknown): V2StageRecord | null => parsed(row, STAGE_COLUMNS, v2StageRecordSchema);
  const present = <T>(records: (T | null)[]): T[] => records.filter((record): record is T => record !== null);

  function readRun(db: Database.Database, runId: string): V2RunRecord | null {
    const row = db.prepare("SELECT * FROM v2_runs WHERE run_id = ?").get(runId);
    const run = runFrom(row);
    if (row !== undefined && run === null) throw new Error("Run " + runId + " is stored but cannot be read; update the plugin.");
    return run;
  }
  const readStage = (db: Database.Database, runId: string, stageKey: string): V2StageRecord | null =>
    stageFrom(db.prepare("SELECT * FROM v2_stages WHERE run_id = ? AND stage_key = ?").get(runId, stageKey));

  /** Inside a transaction only: it reads the run and writes it back. */
  function changeRun(db: Database.Database, runId: string, patch: V2RunPatch, seenUpdatedAt?: number): V2RunRecord | null {
    const current = readRun(db, runId);
    if (current === null || (seenUpdatedAt !== undefined && current.updatedAt !== seenUpdatedAt)) {
      logger.debug("updateRun", "The run was not changed", { runId, reason: current === null ? "missing" : "changed_since_seen" });
      return null;
    }
    const next = v2RunRecordSchema.parse({
      ...current, ...withoutUndefined(patch), updatedAt: Math.max(nowFn(), current.updatedAt + 1),
    });
    db.prepare(updateSql("v2_runs", RUN_COLUMNS, ["run_id"])).run(toRow(next, RUN_COLUMNS));
    logger.debug("updateRun", "Updated a run", {
      runId, fields: Object.keys(withoutUndefined(patch)), status: next.status, stage: next.stage,
      buildFixCount: next.buildFixCount, reviewRound: next.reviewRound, ownerGrants: next.ownerGrants,
    });
    return next;
  }

  return {
    createRun(run) {
      return guarded("createRun", { runId: run.runId }, (db) => {
        const now = nowFn();
        const record = v2RunRecordSchema.parse({ ...run, createdAt: now, updatedAt: now });
        return db.transaction(() => {
          const created = db.prepare(insertSql("v2_runs", RUN_COLUMNS, "run_id")).run(toRow(record, RUN_COLUMNS)).changes === 1;
          logger.debug("createRun", created ? "Inserted a run" : "Skipped a run that is already there", {
            runId: record.runId, projectId: record.projectId,
          });
          return { run: created ? record : readRun(db, record.runId)!, created };
        })();
      });
    },

    getRun(runId) {
      return guarded("getRun", { runId }, (db) => readRun(db, runId));
    },

    listRuns(filter = {}) {
      return guarded("listRuns", { projectId: filter.projectId }, (db) => {
        const conditions: string[] = [];
        const values: unknown[] = [];
        const only = (column: string, value: string | undefined): void => {
          if (value === undefined) return;
          conditions.push(column + " = ?");
          values.push(value);
        };
        only("project_id", filter.projectId);
        only("parent_thread_id", filter.threadId);
        only("status", filter.status);
        if (filter.waitsForRelease === true) {
          const read = (path: string): string => "CASE WHEN json_valid(delivery_json) THEN json_extract(delivery_json, '" + path + "') END";
          conditions.push("status = 'completed'", read("$.pullRequest.url") + " IS NOT NULL", read("$.pullRequest.releasedAt") + " IS NULL");
        }
        const where = conditions.length === 0 ? "" : " WHERE " + conditions.join(" AND ");
        const ended = filter.waitsForRelease === true || (filter.status !== undefined && ENDED.has(filter.status));
        const order = ended ? "COALESCE(completed_at, created_at)" : "created_at";
        const rows = db.prepare("SELECT * FROM v2_runs" + where + " ORDER BY " + order + " DESC, rowid DESC LIMIT ?")
          .all(...values, filter.limit ?? 50);
        return present(rows.map(runFrom));
      });
    },

    listRunsByStatus(status, threadId) {
      return guarded("listRunsByStatus", { status, threadId }, (db) => {
        const parent = threadId === undefined ? "" : " AND parent_thread_id = ?";
        const query = db.prepare("SELECT * FROM v2_runs WHERE status = ?" + parent + " ORDER BY created_at, rowid");
        return present((threadId === undefined ? query.all(status) : query.all(status, threadId)).map(runFrom));
      });
    },

    latestStoppedRun(filter = {}) {
      return guarded("latestStoppedRun", { projectId: filter.projectId, threadId: filter.threadId }, (db) => {
        const conditions: string[] = ["stopped_at IS NOT NULL"];
        const values: unknown[] = [];
        if (filter.projectId !== undefined) {
          conditions.push("project_id = ?");
          values.push(filter.projectId);
        }
        if (filter.threadId !== undefined) {
          conditions.push(
            "(parent_thread_id = ? OR (parent_thread_id IS NULL AND json_valid(data_json) AND json_extract(data_json, '$.spentOwnerThreadId') = ?))",
          );
          values.push(filter.threadId, filter.threadId);
        }
        const row = db.prepare(
          "SELECT run_id, stopped_at, " +
            "COALESCE(parent_thread_id, CASE WHEN json_valid(data_json) THEN json_extract(data_json, '$.spentOwnerThreadId') END) AS origin_thread_id " +
            "FROM v2_runs WHERE " + conditions.join(" AND ") +
            " ORDER BY stopped_at DESC, rowid DESC LIMIT 1",
        ).get(...values) as { run_id?: unknown; stopped_at?: unknown; origin_thread_id?: unknown } | undefined;
        if (typeof row?.run_id !== "string" || typeof row.stopped_at !== "number" || !Number.isFinite(row.stopped_at)) return null;
        const origin = typeof row.origin_thread_id === "string" && row.origin_thread_id.trim() !== "" ? row.origin_thread_id : null;
        return { runId: row.run_id, stoppedAt: row.stopped_at, parentThreadId: origin };
      });
    },

    latestSpentOwnerGrant(filter = {}) {
      return guarded("latestSpentOwnerGrant", { projectId: filter.projectId, threadId: filter.threadId }, (db) => {
        const mapConds: string[] = [
          "json_valid(r.data_json)",
          "json_type(r.data_json, '$.spentOwnerByThread') = 'object'",
          "g.type IN ('integer', 'real')",
        ];
        const mapValues: unknown[] = [];
        const scalarConds: string[] = [
          "json_valid(r.data_json)",
          "json_extract(r.data_json, '$.spentOwnerMessageAt') IS NOT NULL",
        ];
        const scalarValues: unknown[] = [];
        if (filter.projectId !== undefined) {
          mapConds.push("r.project_id = ?");
          mapValues.push(filter.projectId);
          scalarConds.push("r.project_id = ?");
          scalarValues.push(filter.projectId);
        }
        if (filter.threadId !== undefined) {
          mapConds.push("g.key = ?");
          mapValues.push(filter.threadId);
          scalarConds.push("COALESCE(json_extract(r.data_json, '$.spentOwnerThreadId'), r.parent_thread_id) = ?");
          scalarValues.push(filter.threadId);
        }
        const mapQuery =
          "SELECT r.run_id AS run_id, CAST(g.value AS INTEGER) AS spent_at, g.key AS origin_thread_id, r.rowid AS row_ord " +
          "FROM v2_runs r " +
          "JOIN json_each(CASE WHEN json_valid(r.data_json) AND json_type(r.data_json, '$.spentOwnerByThread') = 'object' " +
          "THEN json_extract(r.data_json, '$.spentOwnerByThread') ELSE '{}' END) g " +
          "WHERE " + mapConds.join(" AND ");
        const scalarQuery =
          "SELECT r.run_id AS run_id, CAST(json_extract(r.data_json, '$.spentOwnerMessageAt') AS INTEGER) AS spent_at, " +
          "COALESCE(json_extract(r.data_json, '$.spentOwnerThreadId'), r.parent_thread_id) AS origin_thread_id, r.rowid AS row_ord " +
          "FROM v2_runs r WHERE " + scalarConds.join(" AND ");
        const row = db.prepare(
          "SELECT run_id, spent_at, origin_thread_id FROM (" + mapQuery + " UNION ALL " + scalarQuery + ") " +
            "ORDER BY spent_at DESC, row_ord DESC LIMIT 1",
        ).get(...mapValues, ...scalarValues) as { run_id?: unknown; spent_at?: unknown; origin_thread_id?: unknown } | undefined;
        if (typeof row?.run_id !== "string" || typeof row.spent_at !== "number" || !Number.isFinite(row.spent_at)) return null;
        const origin = typeof row.origin_thread_id === "string" && row.origin_thread_id.trim() !== "" ? row.origin_thread_id : null;
        return { runId: row.run_id, spentOwnerMessageAt: row.spent_at, threadId: origin };
      });
    },

    latestSpentOwnerMessageAt(filter = {}) {
      return this.latestSpentOwnerGrant(filter)?.spentOwnerMessageAt ?? null;
    },

    updateRun(runId, patch, updateOptions) {
      return guarded("updateRun", { runId }, (db) =>
        db.transaction(() => changeRun(db, runId, patch, updateOptions?.seenUpdatedAt))());
    },

    journalStage(stage, runPatch) {
      return guarded("journalStage", { runId: stage.runId, stageKey: stage.stageKey }, (db) => {
        const now = nowFn();
        const record = v2StageRecordSchema.parse({ ...stage, createdAt: now, updatedAt: now });
        return db.transaction(() => {
          const context = { runId: record.runId, stageKey: record.stageKey, status: record.status, way: record.pendingSpawn?.way };
          const stored = readStage(db, record.runId, record.stageKey);
          if (stored !== null) {
            logger.debug("journalStage", "Skipped a stage that is already there", context);
            return { stage: stored, created: false };
          }
          // A stored stage that cannot be read makes this insert do nothing: then the step must not go on.
          const inserted = db.prepare(insertSql("v2_stages", STAGE_COLUMNS, "run_id, stage_key")).run(toRow(record, STAGE_COLUMNS));
          if (inserted.changes !== 1) throw new Error("Stage " + record.stageKey + " is stored but cannot be read");
          if (runPatch !== undefined) changeRun(db, record.runId, runPatch);
          logger.debug("journalStage", "Inserted a stage", context);
          return { stage: record, created: true };
        })();
      });
    },

    updateStage(runId, stageKey, patch) {
      return guarded("updateStage", { runId, stageKey }, (db) => db.transaction(() => {
        const current = readStage(db, runId, stageKey);
        if (current === null) {
          logger.debug("updateStage", "The stage was not changed", { runId, stageKey, reason: "missing" });
          return null;
        }
        const next = v2StageRecordSchema.parse({
          ...current, ...withoutUndefined(patch), updatedAt: Math.max(nowFn(), current.updatedAt + 1),
        });
        db.prepare(updateSql("v2_stages", STAGE_COLUMNS, ["run_id", "stage_key"])).run(toRow(next, STAGE_COLUMNS));
        logger.debug("updateStage", "Updated a stage", {
          runId, stageKey, fields: Object.keys(withoutUndefined(patch)), status: next.status, verdict: next.verdict,
        });
        return next;
      })());
    },

    getStage(runId, stageKey) {
      return guarded("getStage", { runId, stageKey }, (db) => readStage(db, runId, stageKey));
    },

    readStageHistory(runId) {
      return guarded("readStageHistory", { runId }, (db) => {
        const stages: V2StageRecord[] = [];
        for (const row of db.prepare("SELECT * FROM v2_stages WHERE run_id = ? ORDER BY created_at, rowid").all(runId)) {
          const stage = stageFrom(row);
          if (stage === null) return null;
          stages.push(stage);
        }
        return stages;
      });
    },

    listStages(runId) {
      const stages = this.readStageHistory(runId);
      if (stages === null) throw new Error("Cannot read the complete stage history of " + runId);
      return stages;
    },

    findStageByThreadId(threadId) {
      return guarded("findStageByThreadId", { threadId }, (db) => stageFrom(
        db.prepare("SELECT * FROM v2_stages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(threadId),
      ));
    },

    listPendingSpawns() {
      return guarded("listPendingSpawns", {}, (db) => present(
        db.prepare("SELECT * FROM v2_stages WHERE status = 'pending_spawn' ORDER BY created_at, rowid").all().map(stageFrom),
      ));
    },
  };
}
