import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  distillerFailureRegimeSchema,
  distillerGetOverviewInputSchema,
  distillerGetOverviewOutputSchema,
  distillerRegimeHistogramSchema,
  distillerRegimeRunRecordSchema,
  distillerTrainingEventRecordSchema,
  skillEvolutionCandidateRecordSchema,
  type CandidateStatus,
  type DistillerFailureRegime,
  type DistillerGetOverviewOutput,
  type DistillerRegimeHistogram,
  type DistillerRegimeRunRecord,
  type DistillerSourceKind,
  type DistillerStopReason,
  type DistillerTrainingEventRecord,
  type EvolveBlockPruneResult,
  type RepairSeamKind,
  type SkillEvolutionCandidateRecord,
  type SkillPoolScope,
} from "@/src/contracts/distiller-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import { EXECUTION_POOL_MIGRATION_STATEMENTS } from "@/src/modules/execution-pool/server";
import { createEmptyRegimeHistogram } from "@/src/modules/memory-hub";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { REVIEW_GATE_MIGRATION_STATEMENTS } from "@/src/modules/review-gate/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS } from "@/src/modules/spec-planner/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS } from "./bitemporal-memory-repo";
import { MEMORY_HUB_MIGRATION_STATEMENTS } from "./memory-sqlite-repo";

// Append-only M7 distiller statements. Appended strictly after the M1..M6
// statements occupying shared _bb_migrations indexes 0..58; these five statements
// occupy indexes 59..63. Never reorder or edit shipped statements.
export const DISTILLER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS distiller_training_events (event_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT, route_kind TEXT NOT NULL, source_kind TEXT NOT NULL, dedupe_key TEXT NOT NULL, failure_regime TEXT NOT NULL, bad_example TEXT, why_explanation TEXT, good_example TEXT, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS skill_evolution_candidates (candidate_id TEXT PRIMARY KEY, pool_scope TEXT NOT NULL, route_kind TEXT NOT NULL, target_skill_path TEXT NOT NULL, target_regime TEXT NOT NULL, seam_kind TEXT NOT NULL, parent_candidate_id TEXT REFERENCES skill_evolution_candidates(candidate_id), evolve_block_markdown TEXT NOT NULL, char_count INTEGER NOT NULL, factscore_2x2_json TEXT NOT NULL, static_gate_passed INTEGER NOT NULL, optimize_delta REAL, target_regime_delta INTEGER, confirm_delta REAL, confirm_threshold REAL NOT NULL DEFAULT 0.02, status TEXT NOT NULL, rejection_reasons_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS distiller_regime_runs (distill_run_id TEXT PRIMARY KEY, route_kind TEXT NOT NULL, baseline_score REAL NOT NULL, final_score REAL NOT NULL, histogram_json TEXT NOT NULL, exhausted_regimes_json TEXT NOT NULL DEFAULT '[]', promotions_count INTEGER NOT NULL DEFAULT 0, max_promotions_cap INTEGER NOT NULL DEFAULT 2, stop_reason TEXT NOT NULL, named_wall TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_distiller_events_dedupe ON distiller_training_events (dedupe_key, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_skill_candidates_scope ON skill_evolution_candidates (pool_scope, route_kind, status)",
];

export interface DistillerSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface RecordTrainingEventInput {
  eventId?: string;
  projectId: string;
  runId?: string | null;
  routeKind: string;
  sourceKind: DistillerSourceKind;
  dedupeKey: string;
  failureRegime: DistillerFailureRegime;
  badExample?: string | null;
  whyExplanation?: string | null;
  goodExample?: string | null;
  payload?: Record<string, unknown>;
  nowMs?: number;
}

export interface RecordTrainingEventResult {
  deduplicated: boolean;
  event: DistillerTrainingEventRecord;
}

export interface InsertSkillCandidateInput {
  candidateId?: string;
  poolScope: SkillPoolScope;
  routeKind: string;
  targetSkillPath: string;
  targetRegime: DistillerFailureRegime;
  seamKind: RepairSeamKind;
  parentCandidateId?: string | null;
  evolveBlockMarkdown: string;
  charCount: number;
  factscore2x2: EvolveBlockPruneResult;
  staticGatePassed: boolean;
  optimizeDelta?: number | null;
  targetRegimeDelta?: number | null;
  confirmDelta?: number | null;
  confirmThreshold?: number;
  status: CandidateStatus;
  rejectionReasons?: readonly string[];
  nowMs?: number;
}

export interface UpdateSkillCandidateEvaluationInput {
  candidateId: string;
  optimizeDelta?: number | null;
  targetRegimeDelta?: number | null;
  confirmDelta?: number | null;
  confirmThreshold?: number;
  status: CandidateStatus;
  rejectionReasons?: readonly string[];
}

export interface InsertRegimeRunInput {
  distillRunId?: string;
  routeKind: string;
  baselineScore: number;
  finalScore: number;
  histogram: DistillerRegimeHistogram;
  exhaustedRegimes: readonly DistillerFailureRegime[];
  promotionsCount: number;
  maxPromotionsCap: number;
  stopReason: DistillerStopReason;
  namedWall: string;
  nowMs?: number;
}

export interface DistillerFilterParams {
  projectId?: string;
  routeKind?: string;
}

export interface DistillerGetOverviewParams extends DistillerFilterParams {
  limit?: number;
}

export interface DistillerSqliteRepo {
  migrate(): void;
  recordTrainingEvent(input: RecordTrainingEventInput): RecordTrainingEventResult;
  insertSkillCandidate(input: InsertSkillCandidateInput): SkillEvolutionCandidateRecord;
  updateSkillCandidateEvaluation(
    input: UpdateSkillCandidateEvaluationInput,
  ): SkillEvolutionCandidateRecord | null;
  insertRegimeRun(input: InsertRegimeRunInput): DistillerRegimeRunRecord;
  computeRegimeHistogram(params?: DistillerFilterParams): DistillerRegimeHistogram;
  getDistillerOverview(params?: DistillerGetOverviewParams): DistillerGetOverviewOutput;
}

interface DistillerTrainingEventRow {
  event_id: string;
  project_id: string;
  run_id: string | null;
  route_kind: string;
  source_kind: string;
  dedupe_key: string;
  failure_regime: string;
  bad_example: string | null;
  why_explanation: string | null;
  good_example: string | null;
  payload_json: string;
  created_at: number;
}

interface SkillEvolutionCandidateRow {
  candidate_id: string;
  pool_scope: string;
  route_kind: string;
  target_skill_path: string;
  target_regime: string;
  seam_kind: string;
  parent_candidate_id: string | null;
  evolve_block_markdown: string;
  char_count: number;
  factscore_2x2_json: string;
  static_gate_passed: number;
  optimize_delta: number | null;
  target_regime_delta: number | null;
  confirm_delta: number | null;
  confirm_threshold: number;
  status: string;
  rejection_reasons_json: string;
  created_at: number;
}

interface DistillerRegimeRunRow {
  distill_run_id: string;
  route_kind: string;
  baseline_score: number;
  final_score: number;
  histogram_json: string;
  exhausted_regimes_json: string;
  promotions_count: number;
  max_promotions_cap: number;
  stop_reason: string;
  named_wall: string;
  created_at: number;
}

const TRAINING_EVENT_COLUMNS =
  "event_id, project_id, run_id, route_kind, source_kind, dedupe_key, failure_regime, " +
  "bad_example, why_explanation, good_example, payload_json, created_at";

const SKILL_CANDIDATE_COLUMNS =
  "candidate_id, pool_scope, route_kind, target_skill_path, target_regime, seam_kind, " +
  "parent_candidate_id, evolve_block_markdown, char_count, factscore_2x2_json, static_gate_passed, " +
  "optimize_delta, target_regime_delta, confirm_delta, confirm_threshold, status, " +
  "rejection_reasons_json, created_at";

const REGIME_RUN_COLUMNS =
  "distill_run_id, route_kind, baseline_score, final_score, histogram_json, exhausted_regimes_json, " +
  "promotions_count, max_promotions_cap, stop_reason, named_wall, created_at";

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

function stringifyJson(value: unknown): string {
  const serialized = JSON.stringify(value === undefined ? null : value);
  return serialized === undefined ? "null" : serialized;
}

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function toTrainingEventRecord(row: DistillerTrainingEventRow): DistillerTrainingEventRecord {
  return distillerTrainingEventRecordSchema.parse({
    eventId: row.event_id,
    projectId: row.project_id,
    runId: row.run_id,
    routeKind: row.route_kind,
    sourceKind: row.source_kind,
    dedupeKey: row.dedupe_key,
    failureRegime: row.failure_regime,
    badExample: row.bad_example,
    whyExplanation: row.why_explanation,
    goodExample: row.good_example,
    payload: parseJson(row.payload_json),
    createdAt: row.created_at,
  });
}

function toSkillCandidateRecord(row: SkillEvolutionCandidateRow): SkillEvolutionCandidateRecord {
  return skillEvolutionCandidateRecordSchema.parse({
    candidateId: row.candidate_id,
    poolScope: row.pool_scope,
    routeKind: row.route_kind,
    targetSkillPath: row.target_skill_path,
    targetRegime: row.target_regime,
    seamKind: row.seam_kind,
    parentCandidateId: row.parent_candidate_id,
    evolveBlockMarkdown: row.evolve_block_markdown,
    charCount: row.char_count,
    factscore2x2: parseJson(row.factscore_2x2_json),
    staticGatePassed: row.static_gate_passed !== 0,
    optimizeDelta: row.optimize_delta,
    targetRegimeDelta: row.target_regime_delta,
    confirmDelta: row.confirm_delta,
    confirmThreshold: row.confirm_threshold,
    status: row.status,
    rejectionReasons: parseJson(row.rejection_reasons_json),
    createdAt: row.created_at,
  });
}

function toRegimeRunRecord(row: DistillerRegimeRunRow): DistillerRegimeRunRecord {
  return distillerRegimeRunRecordSchema.parse({
    distillRunId: row.distill_run_id,
    routeKind: row.route_kind,
    baselineScore: row.baseline_score,
    finalScore: row.final_score,
    histogram: parseJson(row.histogram_json),
    exhaustedRegimes: parseJson(row.exhausted_regimes_json),
    promotionsCount: row.promotions_count,
    maxPromotionsCap: row.max_promotions_cap,
    stopReason: row.stop_reason,
    namedWall: row.named_wall,
    createdAt: row.created_at,
  });
}

function readTrainingEventRow(
  database: Database.Database,
  eventId: string,
): DistillerTrainingEventRow | null {
  const row = database
    .prepare("SELECT " + TRAINING_EVENT_COLUMNS + " FROM distiller_training_events WHERE event_id = ?")
    .get(eventId) as DistillerTrainingEventRow | undefined;
  return row === undefined ? null : row;
}

function readLatestTrainingEventRowByDedupeKey(
  database: Database.Database,
  dedupeKey: string,
): DistillerTrainingEventRow | null {
  const row = database
    .prepare("SELECT * FROM distiller_training_events WHERE dedupe_key = ? ORDER BY created_at DESC LIMIT 1")
    .get(dedupeKey) as DistillerTrainingEventRow | undefined;
  return row === undefined ? null : row;
}

function readSkillCandidateRow(
  database: Database.Database,
  candidateId: string,
): SkillEvolutionCandidateRow | null {
  const row = database
    .prepare("SELECT " + SKILL_CANDIDATE_COLUMNS + " FROM skill_evolution_candidates WHERE candidate_id = ?")
    .get(candidateId) as SkillEvolutionCandidateRow | undefined;
  return row === undefined ? null : row;
}

function readRegimeRunRow(
  database: Database.Database,
  distillRunId: string,
): DistillerRegimeRunRow | null {
  const row = database
    .prepare("SELECT " + REGIME_RUN_COLUMNS + " FROM distiller_regime_runs WHERE distill_run_id = ?")
    .get(distillRunId) as DistillerRegimeRunRow | undefined;
  return row === undefined ? null : row;
}

function appendFilters(
  params: DistillerFilterParams | undefined,
  where: string[],
  values: unknown[],
  options: { includeProjectId: boolean; includeRouteKind: boolean },
): void {
  if (options.includeProjectId && params?.projectId !== undefined) {
    where.push("project_id = ?");
    values.push(params.projectId);
  }
  if (options.includeRouteKind && params?.routeKind !== undefined) {
    where.push("route_kind = ?");
    values.push(params.routeKind);
  }
}

function whereSql(where: readonly string[]): string {
  return where.length === 0 ? "" : " WHERE " + where.join(" AND ");
}

export function createDistillerSqliteRepo(
  bb: BbPluginApi,
  options?: DistillerSqliteRepoOptions,
): DistillerSqliteRepo {
  const logger = options?.logger ?? createLogger("DistillerSqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    return db;
  }

  function logSqlError(
    method: string,
    message: string,
    error: unknown,
    context: Record<string, unknown> = {},
  ): void {
    logger.error(method, message, {
      ...context,
      ...sqliteErrorContext(error),
    });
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
        ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
        ...SPEC_PLANNER_MIGRATION_STATEMENTS,
        ...EXECUTION_POOL_MIGRATION_STATEMENTS,
        ...REVIEW_GATE_MIGRATION_STATEMENTS,
        ...DISTILLER_MIGRATION_STATEMENTS,
      ];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "Distiller SQLite migrations applied", {
        statementCount: statements.length,
        distillerStatementCount: DISTILLER_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logSqlError("migrate", "Failed to migrate distiller SQLite schema", error);
      throw error;
    }
  }

  function recordTrainingEvent(input: RecordTrainingEventInput): RecordTrainingEventResult {
    try {
      const database = ensureDb();
      const result = database
        .transaction((): RecordTrainingEventResult => {
          const existingRow = readLatestTrainingEventRowByDedupeKey(database, input.dedupeKey);
          if (existingRow !== null) {
            return { deduplicated: true, event: toTrainingEventRecord(existingRow) };
          }

          const eventId = input.eventId ?? "devt_" + randomUUID();
          const now = input.nowMs ?? nowFn();
          database
            .prepare(
              "INSERT INTO distiller_training_events (event_id, project_id, run_id, route_kind, source_kind, " +
                "dedupe_key, failure_regime, bad_example, why_explanation, good_example, payload_json, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              eventId,
              input.projectId,
              input.runId ?? null,
              input.routeKind,
              input.sourceKind,
              input.dedupeKey,
              input.failureRegime,
              input.badExample ?? null,
              input.whyExplanation ?? null,
              input.goodExample ?? null,
              stringifyJson(input.payload ?? {}),
              now,
            );
          const row = readTrainingEventRow(database, eventId);
          if (row === null) {
            throw new Error("distiller training event insert did not produce a readable row");
          }
          return { deduplicated: false, event: toTrainingEventRecord(row) };
        })
        .immediate();
      logger.info("recordTrainingEvent", "Distiller training event recorded", {
        eventId: result.event.eventId,
        projectId: result.event.projectId,
        routeKind: result.event.routeKind,
        sourceKind: result.event.sourceKind,
        failureRegime: result.event.failureRegime,
        deduplicated: result.deduplicated,
      });
      return result;
    } catch (error) {
      logSqlError("recordTrainingEvent", "Failed to record distiller training event", error, {
        projectId: input.projectId,
        routeKind: input.routeKind,
        sourceKind: input.sourceKind,
        failureRegime: input.failureRegime,
      });
      throw error;
    }
  }

  function insertSkillCandidate(input: InsertSkillCandidateInput): SkillEvolutionCandidateRecord {
    try {
      const database = ensureDb();
      const candidate = database
        .transaction((): SkillEvolutionCandidateRecord => {
          const candidateId = input.candidateId ?? "cand_" + randomUUID();
          const now = input.nowMs ?? nowFn();
          database
            .prepare(
              "INSERT INTO skill_evolution_candidates (candidate_id, pool_scope, route_kind, target_skill_path, " +
                "target_regime, seam_kind, parent_candidate_id, evolve_block_markdown, char_count, " +
                "factscore_2x2_json, static_gate_passed, optimize_delta, target_regime_delta, confirm_delta, " +
                "confirm_threshold, status, rejection_reasons_json, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              candidateId,
              input.poolScope,
              input.routeKind,
              input.targetSkillPath,
              input.targetRegime,
              input.seamKind,
              input.parentCandidateId ?? null,
              input.evolveBlockMarkdown,
              input.charCount,
              stringifyJson(input.factscore2x2),
              input.staticGatePassed ? 1 : 0,
              input.optimizeDelta ?? null,
              input.targetRegimeDelta ?? null,
              input.confirmDelta ?? null,
              input.confirmThreshold ?? 0.02,
              input.status,
              stringifyJson(input.rejectionReasons ?? []),
              now,
            );
          const row = readSkillCandidateRow(database, candidateId);
          if (row === null) {
            throw new Error("skill candidate insert did not produce a readable row");
          }
          return toSkillCandidateRecord(row);
        })
        .immediate();
      logger.info("insertSkillCandidate", "Skill evolution candidate inserted", {
        candidateId: candidate.candidateId,
        poolScope: candidate.poolScope,
        routeKind: candidate.routeKind,
        targetRegime: candidate.targetRegime,
        seamKind: candidate.seamKind,
        status: candidate.status,
      });
      return candidate;
    } catch (error) {
      logSqlError("insertSkillCandidate", "Failed to insert skill evolution candidate", error, {
        poolScope: input.poolScope,
        routeKind: input.routeKind,
        targetRegime: input.targetRegime,
        seamKind: input.seamKind,
        status: input.status,
      });
      throw error;
    }
  }

  function updateSkillCandidateEvaluation(
    input: UpdateSkillCandidateEvaluationInput,
  ): SkillEvolutionCandidateRecord | null {
    try {
      const database = ensureDb();
      const candidate = database
        .transaction((): SkillEvolutionCandidateRecord | null => {
          if (readSkillCandidateRow(database, input.candidateId) === null) {
            return null;
          }

          const assignments: string[] = [];
          const values: unknown[] = [];
          if (input.optimizeDelta !== undefined) {
            assignments.push("optimize_delta = ?");
            values.push(input.optimizeDelta);
          }
          if (input.targetRegimeDelta !== undefined) {
            assignments.push("target_regime_delta = ?");
            values.push(input.targetRegimeDelta);
          }
          if (input.confirmDelta !== undefined) {
            assignments.push("confirm_delta = ?");
            values.push(input.confirmDelta);
          }
          if (input.confirmThreshold !== undefined) {
            assignments.push("confirm_threshold = ?");
            values.push(input.confirmThreshold);
          }
          assignments.push("status = ?");
          values.push(input.status);
          if (input.rejectionReasons !== undefined) {
            assignments.push("rejection_reasons_json = ?");
            values.push(stringifyJson(input.rejectionReasons));
          }
          values.push(input.candidateId);

          database
            .prepare(
              "UPDATE skill_evolution_candidates SET " + assignments.join(", ") + " WHERE candidate_id = ?",
            )
            .run(...values);
          const row = readSkillCandidateRow(database, input.candidateId);
          if (row === null) {
            throw new Error("skill candidate evaluation update did not produce a readable row");
          }
          return toSkillCandidateRecord(row);
        })
        .immediate();
      logger.info("updateSkillCandidateEvaluation", "Skill evolution candidate evaluation updated", {
        candidateId: input.candidateId,
        found: candidate !== null,
        status: candidate?.status ?? null,
      });
      return candidate;
    } catch (error) {
      logSqlError(
        "updateSkillCandidateEvaluation",
        "Failed to update skill evolution candidate evaluation",
        error,
        { candidateId: input.candidateId, status: input.status },
      );
      throw error;
    }
  }

  function insertRegimeRun(input: InsertRegimeRunInput): DistillerRegimeRunRecord {
    try {
      const database = ensureDb();
      const run = database
        .transaction((): DistillerRegimeRunRecord => {
          const distillRunId = input.distillRunId ?? "drun_" + randomUUID();
          const now = input.nowMs ?? nowFn();
          database
            .prepare(
              "INSERT INTO distiller_regime_runs (distill_run_id, route_kind, baseline_score, final_score, " +
                "histogram_json, exhausted_regimes_json, promotions_count, max_promotions_cap, stop_reason, " +
                "named_wall, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              distillRunId,
              input.routeKind,
              input.baselineScore,
              input.finalScore,
              stringifyJson(input.histogram),
              stringifyJson(input.exhaustedRegimes),
              input.promotionsCount,
              input.maxPromotionsCap,
              input.stopReason,
              input.namedWall,
              now,
            );
          const row = readRegimeRunRow(database, distillRunId);
          if (row === null) {
            throw new Error("distiller regime run insert did not produce a readable row");
          }
          return toRegimeRunRecord(row);
        })
        .immediate();
      logger.info("insertRegimeRun", "Distiller regime run inserted", {
        distillRunId: run.distillRunId,
        routeKind: run.routeKind,
        stopReason: run.stopReason,
        namedWall: run.namedWall,
        promotionsCount: run.promotionsCount,
      });
      return run;
    } catch (error) {
      logSqlError("insertRegimeRun", "Failed to insert distiller regime run", error, {
        routeKind: input.routeKind,
        stopReason: input.stopReason,
        namedWall: input.namedWall,
      });
      throw error;
    }
  }

  function computeRegimeHistogram(params?: DistillerFilterParams): DistillerRegimeHistogram {
    try {
      const where = ["source_kind != 'run_pass'"];
      const values: unknown[] = [];
      appendFilters(params, where, values, { includeProjectId: true, includeRouteKind: true });
      const rows = ensureDb()
        .prepare(
          "SELECT failure_regime, COUNT(*) AS count FROM distiller_training_events" +
            whereSql(where) +
            " GROUP BY failure_regime",
        )
        .all(...values) as Array<{ failure_regime: string; count: number }>;

      const histogram = createEmptyRegimeHistogram();
      for (const row of rows) {
        const parsedRegime = distillerFailureRegimeSchema.safeParse(row.failure_regime);
        if (parsedRegime.success) {
          histogram[parsedRegime.data] = row.count;
        }
      }
      return distillerRegimeHistogramSchema.parse(histogram);
    } catch (error) {
      logSqlError("computeRegimeHistogram", "Failed to compute distiller regime histogram", error, {
        projectId: params?.projectId ?? null,
        routeKind: params?.routeKind ?? null,
      });
      throw error;
    }
  }

  function listTrainingEvents(
    database: Database.Database,
    params: DistillerGetOverviewParams,
    limit: number,
  ): DistillerTrainingEventRecord[] {
    const where: string[] = [];
    const values: unknown[] = [];
    appendFilters(params, where, values, { includeProjectId: true, includeRouteKind: true });
    const rows = database
      .prepare(
        "SELECT " + TRAINING_EVENT_COLUMNS + " FROM distiller_training_events" +
          whereSql(where) +
          " ORDER BY created_at DESC, event_id DESC LIMIT ?",
      )
      .all(...values, limit) as DistillerTrainingEventRow[];
    return rows.map(toTrainingEventRecord);
  }

  function listSkillCandidates(
    database: Database.Database,
    params: DistillerGetOverviewParams,
    limit: number,
  ): SkillEvolutionCandidateRecord[] {
    const where: string[] = [];
    const values: unknown[] = [];
    appendFilters(params, where, values, { includeProjectId: false, includeRouteKind: true });
    const rows = database
      .prepare(
        "SELECT " + SKILL_CANDIDATE_COLUMNS + " FROM skill_evolution_candidates" +
          whereSql(where) +
          " ORDER BY created_at DESC, candidate_id DESC LIMIT ?",
      )
      .all(...values, limit) as SkillEvolutionCandidateRow[];
    return rows.map(toSkillCandidateRecord);
  }

  function listRegimeRuns(
    database: Database.Database,
    params: DistillerGetOverviewParams,
    limit: number,
  ): DistillerRegimeRunRecord[] {
    const where: string[] = [];
    const values: unknown[] = [];
    appendFilters(params, where, values, { includeProjectId: false, includeRouteKind: true });
    const rows = database
      .prepare(
        "SELECT " + REGIME_RUN_COLUMNS + " FROM distiller_regime_runs" +
          whereSql(where) +
          " ORDER BY created_at DESC, distill_run_id DESC LIMIT ?",
      )
      .all(...values, limit) as DistillerRegimeRunRow[];
    return rows.map(toRegimeRunRecord);
  }

  function getDistillerOverview(params?: DistillerGetOverviewParams): DistillerGetOverviewOutput {
    try {
      const parsedParams = distillerGetOverviewInputSchema.parse(params ?? {});
      const database = ensureDb();
      const output = {
        histogram: computeRegimeHistogram(parsedParams),
        events: listTrainingEvents(database, parsedParams, parsedParams.limit),
        candidates: listSkillCandidates(database, parsedParams, parsedParams.limit),
        runs: listRegimeRuns(database, parsedParams, parsedParams.limit),
      };
      return distillerGetOverviewOutputSchema.parse(output);
    } catch (error) {
      logSqlError("getDistillerOverview", "Failed to read distiller overview", error, {
        projectId: params?.projectId ?? null,
        routeKind: params?.routeKind ?? null,
        limit: params?.limit ?? null,
      });
      throw error;
    }
  }

  migrate();

  return {
    migrate,
    recordTrainingEvent,
    insertSkillCandidate,
    updateSkillCandidateEvaluation,
    insertRegimeRun,
    computeRegimeHistogram,
    getDistillerOverview,
  };
}
