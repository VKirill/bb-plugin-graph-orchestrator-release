import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  nightLessonRecordSchema,
  nightLessonVariantSchema,
  nightReviewNightSummarySchema,
  nightRunReviewStateSchema,
  type NightLessonDraft,
  type NightLessonRecord,
  type NightLessonTarget,
  type NightLessonVariant,
  type NightReviewNightStatus,
  type NightReviewNightSummary,
  type NightReviewSkippedRun,
  type NightRunReviewState,
} from "@/src/contracts/night-reviewer-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { HANDOFF_MIGRATION_STATEMENTS, HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS, HANDOFF_TWO_TIER_MIGRATION_STATEMENTS, HANDOFF_V160_MIGRATION_STATEMENTS } from "@/src/modules/execution-pool/server";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
  PLAYBOOK_DREAMER_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  DAG_SQLITE_MIGRATION_STATEMENTS,
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  M8_PORTFOLIO_MIGRATION_STATEMENTS,
  M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  REVIEW_GATE_MIGRATION_STATEMENTS,
  SPEC_PLANNER_MIGRATION_STATEMENTS,
} from "@/src/shared/earlier-tables";

export const NIGHT_REVIEWER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS night_review_nights (night_id TEXT PRIMARY KEY, status TEXT NOT NULL, model TEXT NOT NULL, started_at INTEGER NOT NULL, completed_at INTEGER, runs_read INTEGER NOT NULL DEFAULT 0, new_lessons INTEGER NOT NULL DEFAULT 0, repeats INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0, skipped_runs_json TEXT NOT NULL DEFAULT '[]', skip_reason TEXT, error TEXT, dry_run INTEGER NOT NULL DEFAULT 0)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_night_review_one_running ON night_review_nights (status) WHERE status = 'running'",
  "CREATE TABLE IF NOT EXISTS night_review_lessons (lesson_id TEXT PRIMARY KEY, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), title TEXT NOT NULL, when_text TEXT NOT NULL, cause TEXT NOT NULL, rule TEXT NOT NULL, owner_ru TEXT NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, evidence_json TEXT NOT NULL, related_to TEXT REFERENCES night_review_lessons(lesson_id), hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS night_review_lesson_runs (lesson_id TEXT NOT NULL REFERENCES night_review_lessons(lesson_id) ON DELETE CASCADE, run_id TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(lesson_id, run_id))",
  "CREATE TABLE IF NOT EXISTS night_review_lesson_variants (variant_id TEXT PRIMARY KEY, lesson_id TEXT NOT NULL REFERENCES night_review_lessons(lesson_id) ON DELETE CASCADE, run_id TEXT NOT NULL, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), title TEXT NOT NULL, when_text TEXT NOT NULL, cause TEXT NOT NULL, rule TEXT NOT NULL, owner_ru TEXT NOT NULL, target TEXT NOT NULL, scope TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS night_review_run_states (run_id TEXT PRIMARY KEY, evidence_hash TEXT NOT NULL, night_id TEXT NOT NULL REFERENCES night_review_nights(night_id), reviewed_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_lessons_night ON night_review_lessons (night_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_lesson_runs_run ON night_review_lesson_runs (run_id, lesson_id)",
  "CREATE INDEX IF NOT EXISTS idx_night_review_variants_lesson ON night_review_lesson_variants (lesson_id, created_at)",
  "ALTER TABLE night_review_nights ADD COLUMN heartbeat_at INTEGER",
  "ALTER TABLE night_review_lessons ADD COLUMN prevention_json TEXT",
  "ALTER TABLE night_review_lessons ADD COLUMN taken_at INTEGER",
];

export const NIGHT_REVIEWER_ALL_MIGRATION_STATEMENTS: readonly string[] = [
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
  ...PLAYBOOK_DREAMER_MIGRATION_STATEMENTS,
  ...M8_PORTFOLIO_MIGRATION_STATEMENTS,
  ...M9_GROWTH_PACKS_MIGRATION_STATEMENTS,
  ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  ...HANDOFF_V160_MIGRATION_STATEMENTS,
  ...NIGHT_REVIEWER_MIGRATION_STATEMENTS,
];

/** Another night has taken the place of this one, so it may not write any more. */
export class NightLeaseLostError extends Error {
  constructor(nightId: string) {
    super("night is not running any more: " + nightId);
    this.name = "NightLeaseLostError";
  }
}

export interface NightLessonsSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface BeginNightInput {
  nightId?: string;
  model?: string;
  startedAt?: number;
  dryRun?: boolean;
}

export interface FinishNightInput {
  nightId: string;
  status?: Exclude<NightReviewNightStatus, "running">;
  completedAt?: number;
  runsRead?: number;
  newLessons?: number;
  repeats?: number;
  skipped?: number;
  skippedRuns?: readonly NightReviewSkippedRun[];
  skipReason?: string | null;
  error?: string | null;
}

export interface ReclaimStaleRunningNightInput {
  staleBefore: number;
  completedAt?: number;
  error?: string;
}

export interface NightLessonNewCommitInput extends NightLessonDraft {
  lessonId?: string;
  relatedTo?: string | null;
}

export interface NightLessonMergeCommitInput {
  lessonId: string;
  variant: NightLessonDraft;
}

export interface NightLessonRelatedCommitInput {
  lessonId: string;
  relatedTo: string;
}

export interface CommitRunReviewInput {
  nightId: string;
  runId: string;
  evidenceHash: string;
  newLessons?: readonly NightLessonNewCommitInput[];
  merges?: readonly NightLessonMergeCommitInput[];
  relatedToLinks?: readonly NightLessonRelatedCommitInput[];
  nowMs?: number;
}

export interface CommitRunReviewResult {
  state: NightRunReviewState;
  newLessons: NightLessonRecord[];
  mergedLessons: NightLessonRecord[];
  affectedLessons: NightLessonRecord[];
}

export interface ListNightLessonsInput {
  target?: NightLessonTarget;
  nightId?: string;
  includeHidden?: boolean;
  limit?: number;
}

export interface NightLessonsSqliteRepo {
  migrate(): void;
  beginNight(input?: BeginNightInput): NightReviewNightSummary;
  /** Null when the night is not running any more: its end was written by whoever took its place. */
  finishNight(input: FinishNightInput): NightReviewNightSummary | null;
  touchRunningNight(nightId: string, at?: number): boolean;
  reclaimStaleRunningNight(input: ReclaimStaleRunningNightInput): NightReviewNightSummary | null;
  getNight(nightId: string): NightReviewNightSummary | null;
  getRunningNight(): NightReviewNightSummary | null;
  isRunningNightStale(staleBefore: number): boolean;
  getLatestNight(): NightReviewNightSummary | null;
  /** Throws NightLeaseLostError when the night is not running any more. */
  commitRunReview(input: CommitRunReviewInput): CommitRunReviewResult;
  getRunReviewState(runId: string): NightRunReviewState | null;
  listRunReviewStates(): NightRunReviewState[];
  listLessons(input?: ListNightLessonsInput): NightLessonRecord[];
  listRepeatPoolLessons(target?: NightLessonTarget): NightLessonRecord[];
  listVariants(lessonIds?: readonly string[]): NightLessonVariant[];
  hideLesson(lessonId: string): NightLessonRecord | null;
  /** The owner opened the request that comes from this lesson. */
  takeLesson(lessonId: string): NightLessonRecord | null;
}

interface NightRow {
  night_id: string;
  status: string;
  model: string;
  started_at: number;
  completed_at: number | null;
  runs_read: number;
  new_lessons: number;
  repeats: number;
  skipped: number;
  skipped_runs_json: string;
  skip_reason: string | null;
  error: string | null;
  dry_run: number;
  heartbeat_at: number | null;
}

interface LessonRow {
  lesson_id: string;
  night_id: string;
  title: string;
  when_text: string;
  cause: string;
  rule: string;
  owner_ru: string;
  target: string;
  scope: string;
  evidence_json: string;
  related_to: string | null;
  prevention_json: string | null;
  taken_at: number | null;
  hidden: number;
  created_at: number;
  updated_at: number;
}

interface VariantRow {
  variant_id: string;
  lesson_id: string;
  run_id: string;
  night_id: string;
  title: string;
  when_text: string;
  cause: string;
  rule: string;
  owner_ru: string;
  target: string;
  scope: string;
  evidence_json: string;
  created_at: number;
}

interface RunStateRow {
  run_id: string;
  evidence_hash: string;
  night_id: string;
  reviewed_at: number;
}

const NIGHT_COLUMNS =
  "night_id, status, model, started_at, completed_at, runs_read, new_lessons, repeats, skipped, " +
  "skipped_runs_json, skip_reason, error, dry_run, heartbeat_at";
const LESSON_COLUMNS =
  "lesson_id, night_id, title, when_text, cause, rule, owner_ru, target, scope, evidence_json, " +
  "related_to, prevention_json, taken_at, hidden, created_at, updated_at";
const VARIANT_COLUMNS =
  "variant_id, lesson_id, run_id, night_id, title, when_text, cause, rule, owner_ru, target, scope, " +
  "evidence_json, created_at";
const RUN_STATE_COLUMNS = "run_id, evidence_hash, night_id, reviewed_at";

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function toNightRecord(row: NightRow): NightReviewNightSummary {
  return nightReviewNightSummarySchema.parse({
    nightId: row.night_id,
    status: row.status,
    model: row.model,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    runsRead: row.runs_read,
    newLessons: row.new_lessons,
    repeats: row.repeats,
    skipped: row.skipped,
    skippedRuns: parseJson(row.skipped_runs_json),
    skipReason: row.skip_reason,
    error: row.error,
    dryRun: row.dry_run !== 0,
  });
}

function toLessonRecord(database: Database.Database, row: LessonRow): NightLessonRecord {
  const runRows = database
    .prepare("SELECT run_id FROM night_review_lesson_runs WHERE lesson_id = ? ORDER BY rowid ASC")
    .all(row.lesson_id) as Array<{ run_id: string }>;
  const runIds = [...new Set(runRows.map((runRow) => runRow.run_id))];
  return nightLessonRecordSchema.parse({
    lessonId: row.lesson_id,
    nightId: row.night_id,
    title: row.title,
    when: row.when_text,
    cause: row.cause,
    rule: row.rule,
    ownerRu: row.owner_ru,
    target: row.target,
    scope: row.scope,
    evidence: parseJson(row.evidence_json),
    relatedTo: row.related_to,
    prevention: row.prevention_json === null ? null : parseJson(row.prevention_json),
    takenAt: row.taken_at,
    hidden: row.hidden !== 0,
    runCount: runIds.length,
    runIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toVariantRecord(row: VariantRow): NightLessonVariant {
  return nightLessonVariantSchema.parse({
    variantId: row.variant_id,
    lessonId: row.lesson_id,
    runId: row.run_id,
    nightId: row.night_id,
    title: row.title,
    when: row.when_text,
    cause: row.cause,
    rule: row.rule,
    ownerRu: row.owner_ru,
    target: row.target,
    scope: row.scope,
    evidence: parseJson(row.evidence_json),
    createdAt: row.created_at,
  });
}

function toRunStateRecord(row: RunStateRow): NightRunReviewState {
  return nightRunReviewStateSchema.parse({
    runId: row.run_id,
    evidenceHash: row.evidence_hash,
    nightId: row.night_id,
    reviewedAt: row.reviewed_at,
  });
}

function readNightRow(database: Database.Database, nightId: string): NightRow | null {
  const row = database
    .prepare("SELECT " + NIGHT_COLUMNS + " FROM night_review_nights WHERE night_id = ?")
    .get(nightId) as NightRow | undefined;
  return row === undefined ? null : row;
}

function readLessonRow(database: Database.Database, lessonId: string): LessonRow | null {
  const row = database
    .prepare("SELECT " + LESSON_COLUMNS + " FROM night_review_lessons WHERE lesson_id = ?")
    .get(lessonId) as LessonRow | undefined;
  return row === undefined ? null : row;
}

function readRunStateRow(database: Database.Database, runId: string): RunStateRow | null {
  const row = database
    .prepare("SELECT " + RUN_STATE_COLUMNS + " FROM night_review_run_states WHERE run_id = ?")
    .get(runId) as RunStateRow | undefined;
  return row === undefined ? null : row;
}

function requireLessonRow(database: Database.Database, lessonId: string): LessonRow {
  const row = readLessonRow(database, lessonId);
  if (row === null) {
    throw new Error("night lesson not found: " + lessonId);
  }
  return row;
}

export function createNightLessonsSqliteRepo(
  bb: BbPluginApi,
  options?: NightLessonsSqliteRepoOptions,
): NightLessonsSqliteRepo {
  const logger = options?.logger ?? createLogger("NightLessonsSqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    return db;
  }

  function migrate(): void {
    const target = ensureDb();
    target.pragma("foreign_keys = ON");
    bb.storage.migrate(target, [...NIGHT_REVIEWER_ALL_MIGRATION_STATEMENTS]);
    logger.info("migrate", "Night reviewer SQLite migrations applied", {
      statementCount: NIGHT_REVIEWER_ALL_MIGRATION_STATEMENTS.length,
      nightReviewerStatementCount: NIGHT_REVIEWER_MIGRATION_STATEMENTS.length,
    });
  }

  function beginNight(input?: BeginNightInput): NightReviewNightSummary {
    const database = ensureDb();
    const nightId = input?.nightId ?? "night_" + randomUUID();
    const startedAt = input?.startedAt ?? nowFn();
    database
      .prepare(
        "INSERT INTO night_review_nights (night_id, status, model, started_at, completed_at, runs_read, " +
          "new_lessons, repeats, skipped, skipped_runs_json, skip_reason, error, dry_run, heartbeat_at) " +
          "VALUES (?, 'running', ?, ?, NULL, 0, 0, 0, 0, '[]', NULL, NULL, ?, ?)",
      )
      .run(nightId, input?.model ?? "claude-haiku-5-5", startedAt, input?.dryRun === true ? 1 : 0, startedAt);
    const row = readNightRow(database, nightId);
    if (row === null) throw new Error("night insert did not produce a readable row");
    return toNightRecord(row);
  }

  function finishNight(input: FinishNightInput): NightReviewNightSummary | null {
    const database = ensureDb();
    return database
      .transaction((): NightReviewNightSummary | null => {
        const existing = readNightRow(database, input.nightId);
        if (existing === null || existing.status !== "running") return null;
        const skippedRuns = input.skippedRuns ?? (parseJson(existing.skipped_runs_json) as NightReviewSkippedRun[]);
        database
          .prepare(
            "UPDATE night_review_nights SET status = ?, completed_at = ?, runs_read = ?, new_lessons = ?, " +
              "repeats = ?, skipped = ?, skipped_runs_json = ?, skip_reason = ?, error = ? WHERE night_id = ?",
          )
          .run(
            input.status ?? "completed",
            input.completedAt ?? nowFn(),
            input.runsRead ?? existing.runs_read,
            input.newLessons ?? existing.new_lessons,
            input.repeats ?? existing.repeats,
            input.skipped ?? existing.skipped,
            stringifyJson(skippedRuns),
            input.skipReason === undefined ? existing.skip_reason : input.skipReason,
            input.error === undefined ? existing.error : input.error,
            input.nightId,
          );
        const row = readNightRow(database, input.nightId);
        return row === null ? null : toNightRecord(row);
      })
      .immediate();
  }

  function touchRunningNight(nightId: string, at?: number): boolean {
    const result = ensureDb()
      .prepare("UPDATE night_review_nights SET heartbeat_at = ? WHERE night_id = ? AND status = 'running'")
      .run(at ?? nowFn(), nightId);
    return result.changes > 0;
  }

  function reclaimStaleRunningNight(input: ReclaimStaleRunningNightInput): NightReviewNightSummary | null {
    const database = ensureDb();
    return database
      .transaction((): NightReviewNightSummary | null => {
        const row = database
          .prepare("SELECT " + NIGHT_COLUMNS + " FROM night_review_nights WHERE status = 'running' ORDER BY started_at DESC LIMIT 1")
          .get() as NightRow | undefined;
        if (row === undefined) {
          return null;
        }
        const lastHeartbeat = row.heartbeat_at ?? row.started_at;
        if (lastHeartbeat >= input.staleBefore) {
          return null;
        }
        database
          .prepare(
            "UPDATE night_review_nights SET status = 'failed', completed_at = ?, error = ? " +
              "WHERE night_id = ? AND status = 'running'",
          )
          .run(
            input.completedAt ?? nowFn(),
            input.error ?? "stale running night reclaimed after a crash or process restart",
            row.night_id,
          );
        const updated = readNightRow(database, row.night_id);
        return updated === null ? null : toNightRecord(updated);
      })
      .immediate();
  }

  function getNight(nightId: string): NightReviewNightSummary | null {
    const row = readNightRow(ensureDb(), nightId);
    return row === null ? null : toNightRecord(row);
  }

  function getRunningNight(): NightReviewNightSummary | null {
    const row = ensureDb()
      .prepare("SELECT " + NIGHT_COLUMNS + " FROM night_review_nights WHERE status = 'running' ORDER BY started_at DESC LIMIT 1")
      .get() as NightRow | undefined;
    return row === undefined ? null : toNightRecord(row);
  }

  function isRunningNightStale(staleBefore: number): boolean {
    const row = ensureDb()
      .prepare("SELECT " + NIGHT_COLUMNS + " FROM night_review_nights WHERE status = 'running' ORDER BY started_at DESC LIMIT 1")
      .get() as NightRow | undefined;
    if (row === undefined) {
      return false;
    }
    return (row.heartbeat_at ?? row.started_at) < staleBefore;
  }

  function getLatestNight(): NightReviewNightSummary | null {
    const row = ensureDb()
      .prepare("SELECT " + NIGHT_COLUMNS + " FROM night_review_nights ORDER BY started_at DESC, night_id DESC LIMIT 1")
      .get() as NightRow | undefined;
    return row === undefined ? null : toNightRecord(row);
  }

  function applyRelatedLink(
    database: Database.Database,
    lessonId: string,
    relatedTo: string,
    now: number,
  ): void {
    if (lessonId === relatedTo) {
      throw new Error("night lesson cannot relate to itself: " + lessonId);
    }
    const source = requireLessonRow(database, lessonId);
    const target = requireLessonRow(database, relatedTo);
    if (source.target !== target.target) {
      throw new Error("night lessons with different targets cannot be related");
    }
    database
      .prepare("UPDATE night_review_lessons SET related_to = ?, updated_at = ? WHERE lesson_id = ?")
      .run(relatedTo, now, lessonId);
  }

  function commitRunReview(input: CommitRunReviewInput): CommitRunReviewResult {
    const database = ensureDb();
    return database
      .transaction((): CommitRunReviewResult => {
        // Read inside the same transaction as the writing, so nobody can take the night over in between.
        const night = readNightRow(database, input.nightId);
        if (night === null) throw new Error("night not found: " + input.nightId);
        if (night.status !== "running") throw new NightLeaseLostError(input.nightId);
        const now = input.nowMs ?? nowFn();
        const affectedIds = new Set<string>();
        const newIds: string[] = [];
        const mergedIds: string[] = [];
        const links = new Map<string, string>();

        for (const lesson of input.newLessons ?? []) {
          const lessonId = lesson.lessonId ?? "nls_" + randomUUID();
          database
            .prepare(
              "INSERT INTO night_review_lessons (lesson_id, night_id, title, when_text, cause, rule, owner_ru, " +
                "target, scope, evidence_json, prevention_json, related_to, hidden, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)",
            )
            .run(
              lessonId,
              input.nightId,
              lesson.title,
              lesson.when,
              lesson.cause,
              lesson.rule,
              lesson.ownerRu,
              lesson.target,
              lesson.scope,
              stringifyJson(lesson.evidence),
              lesson.prevention ? stringifyJson(lesson.prevention) : null,
              now,
              now,
            );
          database
            .prepare("INSERT OR IGNORE INTO night_review_lesson_runs (lesson_id, run_id, created_at) VALUES (?, ?, ?)")
            .run(lessonId, input.runId, now);
          affectedIds.add(lessonId);
          newIds.push(lessonId);
          if (lesson.relatedTo !== null && lesson.relatedTo !== undefined) {
            links.set(lessonId, lesson.relatedTo);
          }
        }

        for (const link of input.relatedToLinks ?? []) {
          if (links.has(link.lessonId) && links.get(link.lessonId) !== link.relatedTo) {
            throw new Error("conflicting relatedTo links for night lesson: " + link.lessonId);
          }
          links.set(link.lessonId, link.relatedTo);
          affectedIds.add(link.lessonId);
        }

        for (const merge of input.merges ?? []) {
          const existingLesson = requireLessonRow(database, merge.lessonId);
          if (existingLesson.target !== merge.variant.target) {
            throw new Error("night lessons with different targets cannot be merged");
          }
          const { changes: cameBack } = database
            .prepare("INSERT OR IGNORE INTO night_review_lesson_runs (lesson_id, run_id, created_at) VALUES (?, ?, ?)")
            .run(merge.lessonId, input.runId, now);
          database
            .prepare(
              "INSERT INTO night_review_lesson_variants (variant_id, lesson_id, run_id, night_id, title, when_text, " +
                "cause, rule, owner_ru, target, scope, evidence_json, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              "nlv_" + randomUUID(),
              merge.lessonId,
              input.runId,
              input.nightId,
              merge.variant.title,
              merge.variant.when,
              merge.variant.cause,
              merge.variant.rule,
              merge.variant.ownerRu,
              merge.variant.target,
              merge.variant.scope,
              stringifyJson(merge.variant.evidence),
              now,
            );
          // In another run the mistake came back, so what was done about it did not hold: it is offered to the owner again.
          database
            .prepare(
              "UPDATE night_review_lessons SET taken_at = CASE WHEN ? THEN NULL ELSE taken_at END, " +
                "prevention_json = COALESCE(prevention_json, ?) WHERE lesson_id = ?",
            )
            .run(cameBack, merge.variant.prevention ? stringifyJson(merge.variant.prevention) : null, merge.lessonId);
          affectedIds.add(merge.lessonId);
          mergedIds.push(merge.lessonId);
        }

        for (const [lessonId, relatedTo] of links) {
          applyRelatedLink(database, lessonId, relatedTo, now);
        }

        database
          .prepare(
            "INSERT INTO night_review_run_states (run_id, evidence_hash, night_id, reviewed_at) VALUES (?, ?, ?, ?) " +
              "ON CONFLICT(run_id) DO UPDATE SET evidence_hash = excluded.evidence_hash, " +
              "night_id = excluded.night_id, reviewed_at = excluded.reviewed_at",
          )
          .run(input.runId, input.evidenceHash, input.nightId, now);

        const readAffected = (lessonId: string): NightLessonRecord =>
          toLessonRecord(database, requireLessonRow(database, lessonId));
        const stateRow = readRunStateRow(database, input.runId);
        if (stateRow === null) {
          throw new Error("night run review state insert did not produce a readable row");
        }
        return {
          state: toRunStateRecord(stateRow),
          newLessons: newIds.map(readAffected),
          mergedLessons: mergedIds.map(readAffected),
          affectedLessons: [...affectedIds].map(readAffected),
        };
      })
      .immediate();
  }

  function getRunReviewState(runId: string): NightRunReviewState | null {
    const row = readRunStateRow(ensureDb(), runId);
    return row === null ? null : toRunStateRecord(row);
  }

  function listRunReviewStates(): NightRunReviewState[] {
    const rows = ensureDb()
      .prepare("SELECT " + RUN_STATE_COLUMNS + " FROM night_review_run_states ORDER BY reviewed_at DESC, run_id DESC")
      .all() as RunStateRow[];
    return rows.map(toRunStateRecord);
  }

  function listLessons(input?: ListNightLessonsInput): NightLessonRecord[] {
    const database = ensureDb();
    const where: string[] = [];
    const values: unknown[] = [];
    if (input?.includeHidden !== true) {
      where.push("hidden = 0");
    }
    if (input?.target !== undefined) {
      where.push("target = ?");
      values.push(input.target);
    }
    if (input?.nightId !== undefined) {
      where.push("night_id = ?");
      values.push(input.nightId);
    }
    const latestNight = input?.nightId === undefined
      ? database
        .prepare("SELECT night_id FROM night_review_nights ORDER BY started_at DESC, night_id DESC LIMIT 1")
        .get() as { night_id: string } | undefined
      : undefined;
    const prioritySql = latestNight === undefined
      ? ""
      : "CASE WHEN night_id = ? OR EXISTS (" +
        "SELECT 1 FROM night_review_lesson_variants priority_variants " +
        "WHERE priority_variants.lesson_id = night_review_lessons.lesson_id AND priority_variants.night_id = ?" +
        ") THEN 0 ELSE 1 END, ";
    const limit = input?.limit ?? 100;
    const rows = database
      .prepare(
        "SELECT " + LESSON_COLUMNS + " FROM night_review_lessons" +
          (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
          " ORDER BY " + prioritySql + "created_at DESC, lesson_id DESC LIMIT ?",
      )
      .all(
        ...values,
        ...(latestNight === undefined ? [] : [latestNight.night_id, latestNight.night_id]),
        limit,
      ) as LessonRow[];
    return rows.map((row) => toLessonRecord(database, row));
  }

  function listRepeatPoolLessons(target?: NightLessonTarget): NightLessonRecord[] {
    const values: unknown[] = [];
    let sql = "SELECT " + LESSON_COLUMNS + " FROM night_review_lessons";
    if (target !== undefined) {
      sql += " WHERE target = ?";
      values.push(target);
    }
    sql += " ORDER BY created_at ASC, lesson_id ASC";
    const database = ensureDb();
    const rows = database.prepare(sql).all(...values) as LessonRow[];
    return rows.map((row) => toLessonRecord(database, row));
  }

  function listVariants(lessonIds?: readonly string[]): NightLessonVariant[] {
    const database = ensureDb();
    if (lessonIds !== undefined && lessonIds.length === 0) return [];
    const values: unknown[] = [];
    let sql = "SELECT " + VARIANT_COLUMNS + " FROM night_review_lesson_variants";
    if (lessonIds !== undefined) {
      sql += " WHERE lesson_id IN (" + lessonIds.map(() => "?").join(", ") + ")";
      values.push(...lessonIds);
    }
    sql += " ORDER BY rowid ASC";
    const rows = database.prepare(sql).all(...values) as VariantRow[];
    return rows.map(toVariantRecord);
  }

  function markLesson(lessonId: string, column: "hidden" | "taken_at", value: number, now: number): NightLessonRecord | null {
    const database = ensureDb();
    return database
      .transaction((): NightLessonRecord | null => {
        const existing = readLessonRow(database, lessonId);
        if (existing === null) return null;
        database
          .prepare("UPDATE night_review_lessons SET " + column + " = ?, updated_at = ? WHERE lesson_id = ?")
          .run(value, now, lessonId);
        return toLessonRecord(database, requireLessonRow(database, lessonId));
      })
      .immediate();
  }

  function hideLesson(lessonId: string): NightLessonRecord | null {
    return markLesson(lessonId, "hidden", 1, nowFn());
  }

  function takeLesson(lessonId: string): NightLessonRecord | null {
    const now = nowFn();
    return markLesson(lessonId, "taken_at", now, now);
  }

  migrate();

  return {
    migrate,
    beginNight,
    finishNight,
    touchRunningNight,
    reclaimStaleRunningNight,
    getNight,
    getRunningNight,
    isRunningNightStale,
    getLatestNight,
    commitRunReview,
    getRunReviewState,
    listRunReviewStates,
    listLessons,
    listRepeatPoolLessons,
    listVariants,
    hideLesson,
    takeLesson,
  };
}
