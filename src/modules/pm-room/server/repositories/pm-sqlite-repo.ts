import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  discoveryBriefRecordSchema,
  type DiscoveryBriefRecord,
  type DiscoveryBriefStatus,
} from "@/src/contracts/pm-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { MEMORY_HUB_MIGRATION_STATEMENTS } from "@/src/modules/memory-hub/server";
import { refuseDraftChange } from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

export const PM_ROOM_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS pm_discovery_briefs (brief_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, mode TEXT NOT NULL, route_kind TEXT NOT NULL, status TEXT NOT NULL, brief_sha TEXT NOT NULL, approved_brief_sha TEXT, handoff_run_id TEXT REFERENCES dag_runs(run_id) ON DELETE SET NULL, workspace_root TEXT, host_id TEXT, brief_json TEXT NOT NULL, sketch_rel_path TEXT, brief_rel_path TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS pm_in_flight_locks (lock_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, brief_id TEXT REFERENCES pm_discovery_briefs(brief_id) ON DELETE SET NULL, claimed_paths_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_pm_briefs_project_status ON pm_discovery_briefs (project_id, status, updated_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_pm_in_flight_project_status ON pm_in_flight_locks (project_id, status)",
];

export interface PmSqliteRepoOptions {
  logger?: StructuredLogger;
}

export interface RecordApprovedBriefHandoffParams {
  briefId: string;
  expectedBriefSha: string;
  handoffRunId: string;
  updatedBrief: DiscoveryBriefRecord;
  nowMs?: number;
}

export interface RecordApprovedBriefHandoffResult {
  applied: boolean;
  idempotentReplay: boolean;
  reasonCode: string | null;
  brief: DiscoveryBriefRecord | null;
}

export interface PmSqliteRepo {
  migrate(): void;
  /** Throws when the stored brief may not be replaced. `seenBriefSha` is the version this one was made from. */
  saveBriefDraft(record: DiscoveryBriefRecord, seenBriefSha?: string): DiscoveryBriefRecord;
  getBrief(briefId: string): DiscoveryBriefRecord | null;
  listBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[];
  countPendingDecisions(): number;
  recordApprovedBriefHandoff(params: RecordApprovedBriefHandoffParams): RecordApprovedBriefHandoffResult;
  /** The files of an approval are written. The finished brief for the one caller that ends it, null for a second one. */
  finishApproval(briefId: string): DiscoveryBriefRecord | null;
  setStartPending(briefId: string, isPending: boolean): void;
}

/** An approval that is not finished still needs the owner, and so does one whose run has not started. */
const WAITS_FOR_OWNER =
  "(status = 'awaiting_approval' OR (status = 'approved' AND " +
  "(json_extract(brief_json, '$.approvalUnfinished') = 1 OR json_extract(brief_json, '$.startPending') = 1)))";

interface PmDiscoveryBriefRow {
  brief_id: string;
  project_id: string;
  thread_id: string | null;
  title: string;
  mode: string;
  route_kind: string;
  status: string;
  brief_sha: string;
  approved_brief_sha: string | null;
  handoff_run_id: string | null;
  workspace_root: string | null;
  host_id: string | null;
  brief_json: string;
  sketch_rel_path: string | null;
  brief_rel_path: string | null;
  created_at: number;
  updated_at: number;
}

function sqliteCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
}

function sqliteErrorName(error: unknown): string {
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name !== "") {
      return name;
    }
  }
  return typeof error;
}

function sqliteErrorContext(error: unknown): { code: unknown; name: string } {
  return { code: sqliteCode(error), name: sqliteErrorName(error) };
}

function parseStringArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return (parsed as unknown[]).filter((entry): entry is string => typeof entry === "string");
    }
    return [];
  } catch {
    return [];
  }
}

function toBriefRecord(row: PmDiscoveryBriefRow): DiscoveryBriefRecord {
  return discoveryBriefRecordSchema.parse(JSON.parse(row.brief_json));
}

function readBriefRow(database: Database.Database, briefId: string): PmDiscoveryBriefRow | null {
  const row = database
    .prepare(
      "SELECT brief_id, project_id, thread_id, title, mode, route_kind, status, brief_sha, " +
        "approved_brief_sha, handoff_run_id, workspace_root, host_id, brief_json, sketch_rel_path, " +
        "brief_rel_path, created_at, updated_at FROM pm_discovery_briefs WHERE brief_id = ?",
    )
    .get(briefId) as PmDiscoveryBriefRow | undefined;
  return row === undefined ? null : row;
}

function upsertBriefRow(database: Database.Database, record: DiscoveryBriefRecord): DiscoveryBriefRecord {
  const existing = database
    .prepare("SELECT created_at FROM pm_discovery_briefs WHERE brief_id = ?")
    .get(record.briefId) as { created_at: number } | undefined;
  const canonicalRecord: DiscoveryBriefRecord = {
    ...record,
    createdAt: existing?.created_at ?? record.createdAt,
  };
  database
    .prepare(
      "INSERT INTO pm_discovery_briefs (brief_id, project_id, thread_id, title, mode, route_kind, status, " +
        "brief_sha, approved_brief_sha, handoff_run_id, workspace_root, host_id, brief_json, sketch_rel_path, " +
        "brief_rel_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(brief_id) DO UPDATE SET " +
        "project_id = excluded.project_id, thread_id = excluded.thread_id, title = excluded.title, " +
        "mode = excluded.mode, route_kind = excluded.route_kind, status = excluded.status, " +
        "brief_sha = excluded.brief_sha, approved_brief_sha = excluded.approved_brief_sha, " +
        "handoff_run_id = excluded.handoff_run_id, workspace_root = excluded.workspace_root, " +
        "host_id = excluded.host_id, brief_json = excluded.brief_json, " +
        "sketch_rel_path = excluded.sketch_rel_path, brief_rel_path = excluded.brief_rel_path, " +
        "updated_at = excluded.updated_at",
    )
    .run(
      canonicalRecord.briefId,
      canonicalRecord.projectId,
      canonicalRecord.threadId,
      canonicalRecord.title,
      canonicalRecord.mode,
      canonicalRecord.routeKind,
      canonicalRecord.status,
      canonicalRecord.briefSha,
      canonicalRecord.approvedBriefSha,
      canonicalRecord.handoffRunId,
      canonicalRecord.workspaceRoot,
      canonicalRecord.hostId,
      JSON.stringify(canonicalRecord),
      canonicalRecord.sketchRelPath,
      canonicalRecord.briefRelPath,
      canonicalRecord.createdAt,
      canonicalRecord.updatedAt,
    );
  return canonicalRecord;
}

export function createPmSqliteRepo(bb: BbPluginApi, options?: PmSqliteRepoOptions): PmSqliteRepo {
  const logger = options?.logger ?? createLogger("PmSqliteRepo");
  let db: Database.Database | null = null;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
      db.pragma("foreign_keys = ON");
    }
    return db;
  }

  function migrate(): void {
    try {
      const target = ensureDb();
      target.pragma("foreign_keys = ON");
      const statements = [
        ...CORE_BRIDGE_MIGRATION_STATEMENTS,
        ...DAG_SQLITE_MIGRATION_STATEMENTS,
        ...MEMORY_HUB_MIGRATION_STATEMENTS,
        ...PM_ROOM_MIGRATION_STATEMENTS,
      ];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "PM room SQLite migrations applied", {
        statementCount: statements.length,
        pmStatementCount: PM_ROOM_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logger.error("error", "Failed to migrate PM room SQLite schema", sqliteErrorContext(error));
      throw error;
    }
  }

  function saveBriefDraft(record: DiscoveryBriefRecord, seenBriefSha?: string): DiscoveryBriefRecord {
    try {
      const database = ensureDb();
      const saved = database
        .transaction((): DiscoveryBriefRecord => {
          const row = readBriefRow(database, record.briefId);
          const refusal = refuseDraftChange(row === null ? null : toBriefRecord(row), record, seenBriefSha);
          if (refusal !== null) {
            throw new Error(refusal);
          }
          return upsertBriefRow(database, record);
        })
        .immediate();
      logger.debug("saveBriefDraft", "Discovery brief draft saved", {
        briefId: saved.briefId,
        projectId: saved.projectId,
        status: saved.status,
      });
      return saved;
    } catch (error) {
      logger.error("error", "Failed to save discovery brief draft", {
        ...sqliteErrorContext(error),
        briefId: record.briefId,
        projectId: record.projectId,
      });
      throw error;
    }
  }

  function getBrief(briefId: string): DiscoveryBriefRecord | null {
    try {
      const row = readBriefRow(ensureDb(), briefId);
      return row === null ? null : toBriefRecord(row);
    } catch (error) {
      logger.error("error", "Failed to read discovery brief", {
        ...sqliteErrorContext(error),
        briefId,
      });
      throw error;
    }
  }

  function listBriefs(filter?: { projectId?: string; status?: DiscoveryBriefStatus }): DiscoveryBriefRecord[] {
    try {
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (filter?.projectId !== undefined) {
        conditions.push("project_id = ?");
        queryParams.push(filter.projectId);
      }
      if (filter?.status === "awaiting_approval") {
        conditions.push(WAITS_FOR_OWNER);
      } else if (filter?.status !== undefined) {
        conditions.push("status = ?");
        queryParams.push(filter.status);
      }
      const rows = ensureDb()
        .prepare(
          "SELECT brief_id, project_id, thread_id, title, mode, route_kind, status, brief_sha, " +
            "approved_brief_sha, handoff_run_id, workspace_root, host_id, brief_json, sketch_rel_path, " +
            "brief_rel_path, created_at, updated_at FROM pm_discovery_briefs" +
            (conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "") +
            " ORDER BY updated_at DESC, brief_id ASC",
        )
        .all(...queryParams) as PmDiscoveryBriefRow[];
      return rows.map(toBriefRecord);
    } catch (error) {
      logger.error("error", "Failed to list discovery briefs", {
        ...sqliteErrorContext(error),
        projectId: filter?.projectId,
        status: filter?.status,
      });
      throw error;
    }
  }

  function countPendingDecisions(): number {
    try {
      const row = ensureDb()
        .prepare("SELECT COUNT(*) AS value FROM pm_discovery_briefs WHERE " + WAITS_FOR_OWNER)
        .get() as { value: number };
      return row.value;
    } catch (error) {
      logger.error("error", "Failed to count pending PM decisions", sqliteErrorContext(error));
      throw error;
    }
  }

  function recordApprovedBriefHandoff(
    params: RecordApprovedBriefHandoffParams,
  ): RecordApprovedBriefHandoffResult {
    try {
      const database = ensureDb();
      const outcome = database
        .transaction((): RecordApprovedBriefHandoffResult => {
          const row = readBriefRow(database, params.briefId);
          if (row === null) {
            return {
              applied: false,
              idempotentReplay: false,
              reasonCode: "brief_not_found",
              brief: null,
            };
          }
          const liveBrief = toBriefRecord(row);
          if (
            row.status === "approved" &&
            row.approved_brief_sha === params.expectedBriefSha &&
            liveBrief.handoffRunId !== null
          ) {
            return {
              applied: false,
              idempotentReplay: true,
              reasonCode: "idempotent_replay",
              brief: liveBrief,
            };
          }
          if (row.brief_sha !== params.expectedBriefSha) {
            return {
              applied: false,
              idempotentReplay: false,
              reasonCode: "stale_or_mismatched_brief_sha",
              brief: liveBrief,
            };
          }

          const nowMs = params.nowMs ?? Date.now();
          const nextBrief: DiscoveryBriefRecord = {
            ...params.updatedBrief,
            status: "approved",
            approvedBriefSha: params.expectedBriefSha,
            handoffRunId: params.handoffRunId,
            createdAt: row.created_at,
            updatedAt: nowMs,
          };
          // The column handoff_run_id points to a table nobody writes any more, so the run stands in the brief itself.
          database
            .prepare(
              "UPDATE pm_discovery_briefs SET status = 'approved', approved_brief_sha = ?, " +
                "brief_json = ?, updated_at = ? WHERE brief_id = ?",
            )
            .run(
              params.expectedBriefSha,
              JSON.stringify(nextBrief),
              nowMs,
              params.briefId,
            );
          return {
            applied: true,
            idempotentReplay: false,
            reasonCode: null,
            brief: nextBrief,
          };
        })
        .immediate();
      logger.info("recordApprovedBriefHandoff", "Approved brief handoff evaluated", {
        briefId: params.briefId,
        handoffRunId: params.handoffRunId,
        idempotentReplay: outcome.idempotentReplay,
      });
      return outcome;
    } catch (error) {
      logger.error("error", "Failed to record approved brief handoff", {
        ...sqliteErrorContext(error),
        briefId: params.briefId,
        handoffRunId: params.handoffRunId,
      });
      throw error;
    }
  }

  function finishApproval(briefId: string): DiscoveryBriefRecord | null {
    const database = ensureDb();
    return database.transaction((): DiscoveryBriefRecord | null => {
      const row = readBriefRow(database, briefId);
      if (row === null) {
        return null;
      }
      const { approvalUnfinished, ...finished } = toBriefRecord(row);
      if (approvalUnfinished !== true) {
        return null;
      }
      database.prepare("UPDATE pm_discovery_briefs SET brief_json = ? WHERE brief_id = ?").run(JSON.stringify(finished), briefId);
      return finished;
    }).immediate();
  }

  function setStartPending(briefId: string, isPending: boolean): void {
    const database = ensureDb();
    database.transaction(() => {
      const row = readBriefRow(database, briefId);
      if (row === null) {
        return;
      }
      const { startPending: _wish, ...brief } = toBriefRecord(row);
      database.prepare("UPDATE pm_discovery_briefs SET brief_json = ? WHERE brief_id = ?")
        .run(JSON.stringify(isPending ? { ...brief, startPending: true } : brief), briefId);
    }).immediate();
  }

  return {
    migrate,
    saveBriefDraft,
    getBrief,
    listBriefs,
    countPendingDecisions,
    recordApprovedBriefHandoff,
    finishApproval,
    setStartPending,
  };
}
