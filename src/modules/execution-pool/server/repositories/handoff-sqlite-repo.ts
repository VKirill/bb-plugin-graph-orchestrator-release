import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  handoffPipelineRecordSchema,
  handoffSidebarThreadBadgeSchema,
  handoffStageThreadRecordSchema,
  type HandoffMergeLane,
  type HandoffPipelineRecord,
  type HandoffPipelineStatus,
  type HandoffQualityLoopMode,
  type HandoffRouteKind,
  type HandoffSidebarThreadBadge,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffStageThreadStatus,
  type HandoffVerdictStatus,
  type HandoffWaveTask,
  type HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { REVIEW_GATE_MIGRATION_STATEMENTS } from "@/src/modules/review-gate/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS } from "@/src/modules/spec-planner/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { EXECUTION_POOL_MIGRATION_STATEMENTS } from "./execution-pool-sqlite-repo";
import { HANDOFF_V160_MIGRATION_STATEMENTS } from "./autonomy-ledger-sqlite-repo";

export const HANDOFF_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_pipelines (pipeline_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, environment_id TEXT, workspace_root TEXT, host_id TEXT, parent_thread_id TEXT, route_kind TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, quality_loop_mode TEXT NOT NULL, max_fix_rounds INTEGER NOT NULL, auto_escalate_failures INTEGER NOT NULL, max_parallel_workers INTEGER NOT NULL, pilot_first_required INTEGER NOT NULL, allow_green_auto_advance INTEGER NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, fix_round INTEGER NOT NULL, current_wave_index INTEGER NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS handoff_stage_threads (stage_thread_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, stage TEXT NOT NULL, stage_key TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL, model_role TEXT NOT NULL, provider_id TEXT, model TEXT, wave_index INTEGER, node_id TEXT, status TEXT NOT NULL, verdict TEXT, merge_lane TEXT, summary TEXT, blockers_json TEXT NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE(pipeline_id, stage_key))",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_project_status ON handoff_pipelines (project_id, status, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_run ON handoff_pipelines (run_id)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_stage_threads_pipeline_stage ON handoff_stage_threads (pipeline_id, stage, status)",
  "ALTER TABLE handoff_pipelines ADD COLUMN work_type TEXT NOT NULL DEFAULT 'backend'",
];

export const HANDOFF_TWO_TIER_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN coder_fix_attempts INTEGER",
  "ALTER TABLE handoff_pipelines ADD COLUMN fixer_escalation_attempts INTEGER",
];

export const HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN parallel_research_enabled INTEGER",
];

export interface HandoffSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface CreateHandoffPipelineInput {
  runId: string;
  projectId: string;
  environmentId: string | null;
  workspaceRoot: string | null;
  hostId: string | null;
  parentThreadId: string | null;
  routeKind: HandoffRouteKind;
  workType?: HandoffWorkType;
  title: string;
  goal: string;
  qualityLoopMode: HandoffQualityLoopMode;
  maxFixRounds: number;
  coderFixAttempts?: number;
  fixerEscalationAttempts?: number;
  autoEscalateFailures: number;
  maxParallelWorkers: number;
  pilotFirstRequired: boolean;
  parallelResearchEnabled?: boolean;
  riskTier?: "low" | "medium" | "high";
  quickLoopEligible?: boolean;
  allowGreenAutoAdvance: boolean;
  stage: HandoffStage;
  waveTasks: HandoffWaveTask[];
}

export interface UpdateHandoffPipelineStateInput {
  pipelineId: string;
  stage?: HandoffStage;
  status?: HandoffPipelineStatus;
  fixRound?: number;
  currentWaveIndex?: number;
  waveTasks?: HandoffWaveTask[];
  error?: string | null;
  completedAt?: number | null;
}

export interface InsertHandoffStageThreadInput {
  pipelineId: string;
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
  role: string;
  modelRole: string;
  providerId?: string | null;
  model?: string | null;
  waveIndex?: number | null;
  nodeId?: string | null;
}

export interface CompleteHandoffStageThreadInput {
  threadId: string;
  status: Exclude<HandoffStageThreadStatus, "running">;
  verdict?: HandoffVerdictStatus | null;
  mergeLane?: HandoffMergeLane | null;
  summary?: string | null;
  blockers?: string[];
  waveTasks?: HandoffWaveTask[];
  error?: string | null;
}

export interface ListHandoffPipelinesInput {
  projectId?: string;
  status?: HandoffPipelineStatus;
  limit?: number;
  offset?: number;
}

export interface UpdateHandoffPipelineEnvironmentInput {
  pipelineId: string;
  environmentId: string | null;
  workspaceRoot: string | null;
  hostId?: string | null;
}

export interface HandoffSqliteRepo {
  migrate(): void;
  createPipeline(input: CreateHandoffPipelineInput): HandoffPipelineRecord;
  getPipelineByRunId(runId: string): HandoffPipelineRecord | null;
  getPipelineById(pipelineId: string): HandoffPipelineRecord | null;
  listPipelines(input?: ListHandoffPipelinesInput): HandoffPipelineRecord[];
  updatePipelineState(input: UpdateHandoffPipelineStateInput): HandoffPipelineRecord | null;
  updatePipelineEnvironment(input: UpdateHandoffPipelineEnvironmentInput): HandoffPipelineRecord | null;
  insertStageThreadSync(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord;
  findStageThreadByThreadId(threadId: string): HandoffStageThreadRecord | null;
  listStageThreads(pipelineId: string): HandoffStageThreadRecord[];
  completeStageThread(input: CompleteHandoffStageThreadInput): HandoffStageThreadRecord | null;
  getSidebarBadgesByThreadIds(threadIds: readonly string[]): Record<string, HandoffSidebarThreadBadge | null>;
}

interface HandoffPipelineRow {
  pipeline_id: string;
  run_id: string;
  project_id: string;
  environment_id: string | null;
  workspace_root: string | null;
  host_id: string | null;
  parent_thread_id: string | null;
  route_kind: string;
  work_type: string;
  title: string;
  goal: string;
  quality_loop_mode: string;
  max_fix_rounds: number;
  coder_fix_attempts: number | null;
  fixer_escalation_attempts: number | null;
  auto_escalate_failures: number;
  max_parallel_workers: number;
  pilot_first_required: number;
  parallel_research_enabled: number | null;
  risk_tier: string | null;
  quick_loop_eligible: number | null;
  allow_green_auto_advance: number;
  stage: string;
  status: string;
  fix_round: number;
  current_wave_index: number;
  wave_tasks_json: string;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface HandoffStageThreadRow {
  stage_thread_id: string;
  pipeline_id: string;
  stage: string;
  stage_key: string;
  thread_id: string;
  role: string;
  model_role: string;
  provider_id: string | null;
  model: string | null;
  wave_index: number | null;
  node_id: string | null;
  status: string;
  verdict: string | null;
  merge_lane: string | null;
  summary: string | null;
  blockers_json: string;
  wave_tasks_json: string;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function stringifyJsonArray(value: readonly unknown[]): string {
  return JSON.stringify(value);
}

function toPipelineRecord(row: HandoffPipelineRow): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: row.pipeline_id,
    runId: row.run_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    workspaceRoot: row.workspace_root,
    hostId: row.host_id,
    parentThreadId: row.parent_thread_id,
    routeKind: row.route_kind,
    workType: row.work_type,
    title: row.title,
    goal: row.goal,
    qualityLoopMode: row.quality_loop_mode,
    maxFixRounds: row.max_fix_rounds,
    ...(typeof row.coder_fix_attempts === "number" ? { coderFixAttempts: row.coder_fix_attempts } : {}),
    ...(typeof row.fixer_escalation_attempts === "number"
      ? { fixerEscalationAttempts: row.fixer_escalation_attempts }
      : {}),
    autoEscalateFailures: row.auto_escalate_failures,
    maxParallelWorkers: row.max_parallel_workers,
    pilotFirstRequired: row.pilot_first_required !== 0,
    ...(typeof row.parallel_research_enabled === "number"
      ? { parallelResearchEnabled: row.parallel_research_enabled !== 0 }
      : {}),
    ...(row.risk_tier === "low" || row.risk_tier === "medium" || row.risk_tier === "high"
      ? { riskTier: row.risk_tier }
      : {}),
    ...(typeof row.quick_loop_eligible === "number"
      ? { quickLoopEligible: row.quick_loop_eligible !== 0 }
      : {}),
    allowGreenAutoAdvance: row.allow_green_auto_advance !== 0,
    stage: row.stage,
    status: row.status,
    fixRound: row.fix_round,
    currentWaveIndex: row.current_wave_index,
    waveTasks: parseJsonArray(row.wave_tasks_json),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function toStageThreadRecord(row: HandoffStageThreadRow): HandoffStageThreadRecord {
  return handoffStageThreadRecordSchema.parse({
    stageThreadId: row.stage_thread_id,
    pipelineId: row.pipeline_id,
    stage: row.stage,
    stageKey: row.stage_key,
    threadId: row.thread_id,
    role: row.role,
    modelRole: row.model_role,
    providerId: row.provider_id,
    model: row.model,
    waveIndex: row.wave_index,
    nodeId: row.node_id,
    status: row.status,
    verdict: row.verdict,
    mergeLane: row.merge_lane,
    summary: row.summary,
    blockers: parseJsonArray(row.blockers_json),
    waveTasks: parseJsonArray(row.wave_tasks_json),
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function pipelineSelectColumns(): string {
  return "pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, parent_thread_id, " +
    "route_kind, work_type, title, goal, quality_loop_mode, max_fix_rounds, coder_fix_attempts, " +
    "fixer_escalation_attempts, auto_escalate_failures, " +
    "max_parallel_workers, pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, stage, status, fix_round, " +
    "current_wave_index, wave_tasks_json, error, created_at, updated_at, completed_at";
}

function stageThreadSelectColumns(): string {
  return "stage_thread_id, pipeline_id, stage, stage_key, thread_id, role, model_role, provider_id, model, " +
    "wave_index, node_id, status, verdict, merge_lane, summary, blockers_json, wave_tasks_json, error, " +
    "created_at, updated_at, completed_at";
}

function readPipelineRow(
  database: Database.Database,
  field: "pipeline_id" | "run_id",
  value: string,
): HandoffPipelineRow | null {
  const row = database
    .prepare("SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines WHERE " + field + " = ?")
    .get(value) as HandoffPipelineRow | undefined;
  return row === undefined ? null : row;
}

function readStageThreadRow(
  database: Database.Database,
  threadId: string,
): HandoffStageThreadRow | null {
  const row = database
    .prepare("SELECT " + stageThreadSelectColumns() + " FROM handoff_stage_threads WHERE thread_id = ?")
    .get(threadId) as HandoffStageThreadRow | undefined;
  return row === undefined ? null : row;
}

export function createHandoffSqliteRepo(
  bb: BbPluginApi,
  options?: HandoffSqliteRepoOptions,
): HandoffSqliteRepo {
  const logger = options?.logger ?? createLogger("HandoffSqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;

  let v160ColumnsEnsured = false;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    if (!v160ColumnsEnsured) {
      try {
        const cols = db.prepare("PRAGMA table_info(handoff_pipelines)").all() as Array<{ name: string }>;
        if (cols.length > 0) {
          const names = new Set(cols.map((c) => c.name));
          if (!names.has("risk_tier")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN risk_tier TEXT");
          }
          if (!names.has("quick_loop_eligible")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN quick_loop_eligible INTEGER");
          }
          v160ColumnsEnsured = true;
        }
      } catch {
        // Table may not exist yet before migrate() runs.
      }
    }
    return db;
  }

  function migrate(): void {
    const target = ensureDb();
    target.pragma("foreign_keys = ON");
    const statements = [
      ...CORE_BRIDGE_MIGRATION_STATEMENTS,
      ...DAG_SQLITE_MIGRATION_STATEMENTS,
      ...MEMORY_HUB_MIGRATION_STATEMENTS,
      ...PM_ROOM_MIGRATION_STATEMENTS,
      ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
      ...SPEC_PLANNER_MIGRATION_STATEMENTS,
      ...EXECUTION_POOL_MIGRATION_STATEMENTS,
      ...REVIEW_GATE_MIGRATION_STATEMENTS,
      ...DISTILLER_MIGRATION_STATEMENTS,
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
      ...HANDOFF_V160_MIGRATION_STATEMENTS,
    ];
    bb.storage.migrate(target, statements);
    logger.info("migrate", "Handoff SQLite migrations applied", {
      handoffStatementCount: HANDOFF_MIGRATION_STATEMENTS.length,
    });
  }

  function createPipeline(input: CreateHandoffPipelineInput): HandoffPipelineRecord {
    const database = ensureDb();
    const now = nowFn();
    const pipelineId = "hp_" + randomUUID();
    const insert = database.transaction(() => {
      database.prepare(
        "INSERT INTO handoff_pipelines (pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, " +
          "parent_thread_id, route_kind, work_type, title, goal, quality_loop_mode, max_fix_rounds, " +
          "coder_fix_attempts, fixer_escalation_attempts, auto_escalate_failures, " +
          "max_parallel_workers, pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, stage, status, fix_round, " +
          "current_wave_index, wave_tasks_json, error, created_at, updated_at, completed_at) VALUES " +
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, 0, ?, NULL, ?, ?, NULL)",
      ).run(
        pipelineId,
        input.runId,
        input.projectId,
        input.environmentId,
        input.workspaceRoot,
        input.hostId,
        input.parentThreadId,
        input.routeKind,
        input.workType ?? "backend",
        input.title,
        input.goal,
        input.qualityLoopMode,
        input.maxFixRounds,
        input.coderFixAttempts ?? null,
        input.fixerEscalationAttempts ?? null,
        input.autoEscalateFailures,
        input.maxParallelWorkers,
        input.pilotFirstRequired ? 1 : 0,
        input.parallelResearchEnabled === undefined ? null : input.parallelResearchEnabled ? 1 : 0,
        input.riskTier ?? null,
        input.quickLoopEligible === undefined ? null : input.quickLoopEligible ? 1 : 0,
        input.allowGreenAutoAdvance ? 1 : 0,
        input.stage,
        stringifyJsonArray(input.waveTasks),
        now,
        now,
      );
    });
    insert();
    const row = readPipelineRow(database, "pipeline_id", pipelineId);
    if (row === null) {
      throw new Error("handoff_pipeline_insert_missing");
    }
    return toPipelineRecord(row);
  }

  function getPipelineByRunId(runId: string): HandoffPipelineRecord | null {
    const row = readPipelineRow(ensureDb(), "run_id", runId);
    return row === null ? null : toPipelineRecord(row);
  }

  function getPipelineById(pipelineId: string): HandoffPipelineRecord | null {
    const row = readPipelineRow(ensureDb(), "pipeline_id", pipelineId);
    return row === null ? null : toPipelineRecord(row);
  }

  function listPipelines(input?: ListHandoffPipelinesInput): HandoffPipelineRecord[] {
    const database = ensureDb();
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (input?.projectId !== undefined) {
      clauses.push("project_id = ?");
      values.push(input.projectId);
    }
    if (input?.status !== undefined) {
      clauses.push("status = ?");
      values.push(input.status);
    }
    const whereSql = clauses.length === 0 ? "" : " WHERE " + clauses.join(" AND ");
    const limit = input?.limit ?? 50;
    const offset = Math.max(0, input?.offset ?? 0);
    const rows = database
      .prepare(
        "SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines" + whereSql +
          " ORDER BY created_at DESC, pipeline_id DESC LIMIT ? OFFSET ?",
      )
      .all(...values, limit, offset) as HandoffPipelineRow[];
    return rows.map(toPipelineRecord);
  }

  function updatePipelineState(input: UpdateHandoffPipelineStateInput): HandoffPipelineRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const assignments: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [now];
    if (input.stage !== undefined) {
      assignments.push("stage = ?");
      values.push(input.stage);
    }
    if (input.status !== undefined) {
      assignments.push("status = ?");
      values.push(input.status);
    }
    if (input.fixRound !== undefined) {
      assignments.push("fix_round = ?");
      values.push(input.fixRound);
    }
    if (input.currentWaveIndex !== undefined) {
      assignments.push("current_wave_index = ?");
      values.push(input.currentWaveIndex);
    }
    if (input.waveTasks !== undefined) {
      assignments.push("wave_tasks_json = ?");
      values.push(stringifyJsonArray(input.waveTasks));
    }
    if (input.error !== undefined) {
      assignments.push("error = ?");
      values.push(input.error);
    }
    if (input.completedAt !== undefined) {
      assignments.push("completed_at = ?");
      values.push(input.completedAt);
    } else if (input.status === "completed" || input.status === "failed") {
      assignments.push("completed_at = ?");
      values.push(now);
    }
    const update = database.transaction(() => {
      database.prepare(
        "UPDATE handoff_pipelines SET " + assignments.join(", ") + " WHERE pipeline_id = ?",
      ).run(...values, input.pipelineId);
    });
    update();
    return getPipelineById(input.pipelineId);
  }

  function insertStageThreadSync(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord {
    const database = ensureDb();
    const now = nowFn();
    const stageThreadId = "hst_" + randomUUID();
    const insert = database.transaction(() => {
      database.prepare(
        "INSERT INTO handoff_stage_threads (stage_thread_id, pipeline_id, stage, stage_key, thread_id, role, model_role, " +
          "provider_id, model, wave_index, node_id, status, verdict, merge_lane, summary, blockers_json, wave_tasks_json, " +
          "error, created_at, updated_at, completed_at) VALUES " +
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, '[]', '[]', NULL, ?, ?, NULL)",
      ).run(
        stageThreadId,
        input.pipelineId,
        input.stage,
        input.stageKey,
        input.threadId,
        input.role,
        input.modelRole,
        input.providerId ?? null,
        input.model ?? null,
        input.waveIndex ?? null,
        input.nodeId ?? null,
        now,
        now,
      );
    });
    insert();
    const row = readStageThreadRow(database, input.threadId);
    if (row === null) {
      throw new Error("handoff_stage_thread_insert_missing");
    }
    return toStageThreadRecord(row);
  }

  function findStageThreadByThreadId(threadId: string): HandoffStageThreadRecord | null {
    const row = readStageThreadRow(ensureDb(), threadId);
    return row === null ? null : toStageThreadRecord(row);
  }

  function listStageThreads(pipelineId: string): HandoffStageThreadRecord[] {
    const rows = ensureDb()
      .prepare(
        "SELECT " + stageThreadSelectColumns() + " FROM handoff_stage_threads WHERE pipeline_id = ? " +
          "ORDER BY created_at ASC, rowid ASC",
      )
      .all(pipelineId) as HandoffStageThreadRow[];
    return rows.map(toStageThreadRecord);
  }

  function completeStageThread(input: CompleteHandoffStageThreadInput): HandoffStageThreadRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const complete = database.transaction(() => {
      const existing = readStageThreadRow(database, input.threadId);
      if (existing === null || existing.status !== "running") {
        return;
      }
      database.prepare(
        "UPDATE handoff_stage_threads SET status = ?, verdict = ?, merge_lane = ?, summary = ?, blockers_json = ?, " +
          "wave_tasks_json = ?, error = ?, updated_at = ?, completed_at = ? WHERE thread_id = ? AND status = 'running'",
      ).run(
        input.status,
        input.verdict ?? null,
        input.mergeLane ?? null,
        input.summary ?? null,
        stringifyJsonArray(input.blockers ?? []),
        stringifyJsonArray(input.waveTasks ?? []),
        input.error ?? null,
        now,
        now,
        input.threadId,
      );
    });
    complete();
    return findStageThreadByThreadId(input.threadId);
  }

  function getSidebarBadgesByThreadIds(
    threadIds: readonly string[],
  ): Record<string, HandoffSidebarThreadBadge | null> {
    const result: Record<string, HandoffSidebarThreadBadge | null> = {};
    const uniqueIds: string[] = [];
    for (const rawId of threadIds) {
      const trimmed = rawId.trim();
      if (trimmed !== "" && !(trimmed in result)) {
        result[trimmed] = null;
        uniqueIds.push(trimmed);
      }
    }
    if (uniqueIds.length === 0) {
      return result;
    }

    const database = ensureDb();
    const placeholders = uniqueIds.map(() => "?").join(", ");

    // 1. Direct stage threads (worker/reviewer/editor child threads)
    interface StageJoinRow {
      thread_id: string;
      role: string;
      run_id: string;
      title: string;
      route_kind: string;
      work_type: string;
      stage: string;
      status: string;
      updated_at: number;
    }
    const stageRows = database
      .prepare(
        "SELECT st.thread_id, st.role, p.run_id, p.title, p.route_kind, p.work_type, st.stage, p.status, p.updated_at " +
          "FROM handoff_stage_threads st JOIN handoff_pipelines p ON p.pipeline_id = st.pipeline_id " +
          "WHERE st.thread_id IN (" + placeholders + ") ORDER BY p.updated_at DESC",
      )
      .all(...uniqueIds) as StageJoinRow[];

    for (const row of stageRows) {
      if (result[row.thread_id] === null) {
        result[row.thread_id] = handoffSidebarThreadBadgeSchema.parse({
          runId: row.run_id,
          title: row.title,
          routeKind: row.route_kind,
          workType: row.work_type,
          stage: row.stage,
          status: row.status,
          role: row.role,
          isStageThread: true,
        });
      }
    }

    // 2. Parent threads (owner conversation threads owning a pipeline; active pipelines take precedence)
    interface ParentPipelineRow {
      parent_thread_id: string;
      run_id: string;
      title: string;
      route_kind: string;
      work_type: string;
      stage: string;
      status: string;
      updated_at: number;
    }
    const parentRows = database
      .prepare(
        "SELECT parent_thread_id, run_id, title, route_kind, work_type, stage, status, updated_at " +
          "FROM handoff_pipelines WHERE parent_thread_id IN (" + placeholders + ") " +
          "ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'awaiting_human' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END ASC, updated_at DESC",
      )
      .all(...uniqueIds) as ParentPipelineRow[];

    for (const row of parentRows) {
      if (result[row.parent_thread_id] === null) {
        result[row.parent_thread_id] = handoffSidebarThreadBadgeSchema.parse({
          runId: row.run_id,
          title: row.title,
          routeKind: row.route_kind,
          workType: row.work_type,
          stage: row.stage,
          status: row.status,
          role: null,
          isStageThread: false,
        });
      }
    }

    return result;
  }

  function updatePipelineEnvironment(
    input: UpdateHandoffPipelineEnvironmentInput,
  ): HandoffPipelineRecord | null {
    const database = ensureDb();
    const existing = readPipelineRow(database, "pipeline_id", input.pipelineId);
    if (existing === null) {
      return null;
    }
    const now = nowFn();
    const nextHostId = input.hostId === undefined ? existing.host_id : input.hostId;
    database
      .prepare(
        "UPDATE handoff_pipelines SET environment_id = ?, workspace_root = ?, host_id = ?, updated_at = ? " +
          "WHERE pipeline_id = ?",
      )
      .run(input.environmentId, input.workspaceRoot, nextHostId, now, input.pipelineId);
    const updated = readPipelineRow(database, "pipeline_id", input.pipelineId);
    return updated === null ? null : toPipelineRecord(updated);
  }

  return {
    migrate,
    createPipeline,
    getPipelineByRunId,
    getPipelineById,
    listPipelines,
    updatePipelineState,
    updatePipelineEnvironment,
    insertStageThreadSync,
    findStageThreadByThreadId,
    listStageThreads,
    completeStageThread,
    getSidebarBadgesByThreadIds,
  };
}
