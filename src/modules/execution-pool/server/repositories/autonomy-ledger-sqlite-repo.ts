import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  type AcceptedFinding,
  computeFindingId,
  stripFindingLabel,
  type AutonomyRiskTier,
  type AutonomyRunOutcome,
  type AutonomyTrackRecordSnapshot,
  type FindingDisposition,
} from "../../models/autonomy-and-feedback";

export const HANDOFF_V160_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN risk_tier TEXT",
  "ALTER TABLE handoff_pipelines ADD COLUMN quick_loop_eligible INTEGER",
  "CREATE TABLE IF NOT EXISTS finding_decisions (project_id TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (project_id, finding_id))",
  "CREATE TABLE IF NOT EXISTS autonomy_track_record (project_id TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, work_type, risk_tier))",
  "CREATE TABLE IF NOT EXISTS friction_log (friction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_friction_log_project_created ON friction_log (project_id, created_at DESC)",
];

/** A finding names its place and its scenario; both are needed to know it again. */
const ACCEPTED_TEXT_MAX_CHARS = 2000;

export interface FindingDecisionRecord {
  projectId: string;
  findingId: string;
  disposition: FindingDisposition;
  sampleText: string;
  reason: string | null;
  createdAt: number;
  expiresAt: number | null;
}

export interface FrictionLogRecord {
  frictionId: string;
  projectId: string;
  runId: string;
  stageKey: string;
  category: string;
  summary: string;
  createdAt: number;
}

export interface AutonomyLedgerSqliteRepo {
  recordFindingDecision(input: {
    projectId: string;
    blockerText: string;
    disposition: FindingDisposition;
    reason?: string | null;
    expiresAt?: number | null;
  }): FindingDecisionRecord;
  /** What the owner took as it is and has not taken back, the newest first. */
  listAcceptedFindings(projectId: string): AcceptedFinding[];
  /** The finding holds runs again. False when no decision has this number. */
  forgetAcceptedFinding(projectId: string, number: string): boolean;
  recordRunOutcome(input: {
    projectId: string;
    workType: string;
    riskTier: AutonomyRiskTier;
    outcome: AutonomyRunOutcome;
  }): AutonomyTrackRecordSnapshot;
  getTrackRecord(
    projectId: string,
    workType: string,
    riskTier: AutonomyRiskTier,
  ): AutonomyTrackRecordSnapshot | null;
  recordFrictionEntries(input: {
    projectId: string;
    runId: string;
    stageKey: string;
    category?: string;
    entries: readonly string[];
  }): FrictionLogRecord[];
  listFrictionEntries(projectId: string, limit?: number): FrictionLogRecord[];
  listRecentFrictionAcrossProjects(sinceMs: number, limit?: number): FrictionLogRecord[];
}

export interface AutonomyLedgerSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
}

export function createAutonomyLedgerSqliteRepo(
  bb: BbPluginApi,
  options: AutonomyLedgerSqliteRepoOptions = {},
): AutonomyLedgerSqliteRepo {
  const nowFn = options.nowFn ?? (() => Date.now());
  const db: Database.Database = options.db ?? (bb.storage.database() as unknown as Database.Database);

  function ensureTables(): void {
    db.exec(
      "CREATE TABLE IF NOT EXISTS finding_decisions (project_id TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (project_id, finding_id))",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS autonomy_track_record (project_id TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, work_type, risk_tier))",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS friction_log (friction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
  }

  function recordFindingDecision(input: {
    projectId: string;
    blockerText: string;
    disposition: FindingDisposition;
    reason?: string | null;
    expiresAt?: number | null;
  }): FindingDecisionRecord {
    ensureTables();
    const findingId = computeFindingId(input.blockerText);
    const now = nowFn();
    const record: FindingDecisionRecord = {
      projectId: input.projectId,
      findingId,
      disposition: input.disposition,
      sampleText: stripFindingLabel(input.blockerText).slice(0, ACCEPTED_TEXT_MAX_CHARS),
      reason: input.reason ?? null,
      createdAt: now,
      expiresAt: input.expiresAt ?? null,
    };
    db.prepare(
      "INSERT INTO finding_decisions (project_id, finding_id, disposition, sample_text, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, finding_id) DO UPDATE SET disposition = excluded.disposition, sample_text = excluded.sample_text, reason = excluded.reason, created_at = excluded.created_at, expires_at = excluded.expires_at",
    ).run(
      record.projectId,
      record.findingId,
      record.disposition,
      record.sampleText,
      record.reason,
      record.createdAt,
      record.expiresAt,
    );
    return record;
  }

  function listAcceptedFindings(projectId: string): AcceptedFinding[] {
    ensureTables();
    // The row keeps its number when the same decision is made again.
    const rows = db
      .prepare(
        "SELECT rowid AS number, finding_id, sample_text FROM finding_decisions WHERE project_id = ? AND disposition IN ('accepted_risk', 'deferred', 'suppressed') AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC, rowid DESC",
      )
      .all(projectId, nowFn()) as Array<{ number: number; finding_id: string; sample_text: string }>;
    return rows.map((row) => ({ number: "A" + String(row.number), findingId: row.finding_id, text: row.sample_text }));
  }

  function forgetAcceptedFinding(projectId: string, number: string): boolean {
    ensureTables();
    // The row stays, so that nobody else ever gets its number: a reviewer that is reading now may still name it.
    return db.prepare("UPDATE finding_decisions SET disposition = 'resolved' WHERE project_id = ? AND rowid = ? AND disposition <> 'resolved'")
      .run(projectId, Number(number.replace(/^A/i, ""))).changes > 0;
  }

  function getTrackRecord(
    projectId: string,
    workType: string,
    riskTier: AutonomyRiskTier,
  ): AutonomyTrackRecordSnapshot | null {
    ensureTables();
    const row = db
      .prepare(
        "SELECT project_id, work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at FROM autonomy_track_record WHERE project_id = ? AND work_type = ? AND risk_tier = ?",
      )
      .get(projectId, workType, riskTier) as
      | {
          project_id: string;
          work_type: string;
          risk_tier: AutonomyRiskTier;
          clean_streak: number;
          total_clean: number;
          total_failures: number;
          total_reverts: number;
          last_outcome: AutonomyRunOutcome | null;
          updated_at: number;
        }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      projectId: row.project_id,
      workType: row.work_type,
      riskTier: row.risk_tier,
      cleanStreak: row.clean_streak,
      totalClean: row.total_clean,
      totalFailures: row.total_failures,
      totalReverts: row.total_reverts,
      lastOutcome: row.last_outcome,
      updatedAt: row.updated_at,
    };
  }

  function recordRunOutcome(input: {
    projectId: string;
    workType: string;
    riskTier: AutonomyRiskTier;
    outcome: AutonomyRunOutcome;
  }): AutonomyTrackRecordSnapshot {
    ensureTables();
    const prev = getTrackRecord(input.projectId, input.workType, input.riskTier);
    const now = nowFn();
    const cleanStreak =
      input.outcome === "clean_pass"
        ? (prev?.cleanStreak ?? 0) + 1
        : input.outcome === "human_override"
          ? prev?.cleanStreak ?? 0
          : 0;
    const totalClean = (prev?.totalClean ?? 0) + (input.outcome === "clean_pass" ? 1 : 0);
    const totalFailures = (prev?.totalFailures ?? 0) + (input.outcome === "failed" ? 1 : 0);
    const totalReverts = (prev?.totalReverts ?? 0) + (input.outcome === "reverted" ? 1 : 0);
    const next: AutonomyTrackRecordSnapshot = {
      projectId: input.projectId,
      workType: input.workType,
      riskTier: input.riskTier,
      cleanStreak,
      totalClean,
      totalFailures,
      totalReverts,
      lastOutcome: input.outcome,
      updatedAt: now,
    };
    db.prepare(
      "INSERT INTO autonomy_track_record (project_id, work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, work_type, risk_tier) DO UPDATE SET clean_streak = excluded.clean_streak, total_clean = excluded.total_clean, total_failures = excluded.total_failures, total_reverts = excluded.total_reverts, last_outcome = excluded.last_outcome, updated_at = excluded.updated_at",
    ).run(
      next.projectId,
      next.workType,
      next.riskTier,
      next.cleanStreak,
      next.totalClean,
      next.totalFailures,
      next.totalReverts,
      next.lastOutcome,
      next.updatedAt,
    );
    return next;
  }

  function recordFrictionEntries(input: {
    projectId: string;
    runId: string;
    stageKey: string;
    category?: string;
    entries: readonly string[];
  }): FrictionLogRecord[] {
    if (input.entries.length === 0) {
      return [];
    }
    ensureTables();
    const now = nowFn();
    const category = input.category ?? "execution";
    const stmt = db.prepare(
      "INSERT INTO friction_log (friction_id, project_id, run_id, stage_key, category, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const inserted: FrictionLogRecord[] = [];
    for (const raw of input.entries) {
      const summary = raw.trim().slice(0, 400);
      if (summary === "") {
        continue;
      }
      const rec: FrictionLogRecord = {
        frictionId: "frc_" + randomUUID().slice(0, 12),
        projectId: input.projectId,
        runId: input.runId,
        stageKey: input.stageKey,
        category,
        summary,
        createdAt: now,
      };
      stmt.run(rec.frictionId, rec.projectId, rec.runId, rec.stageKey, rec.category, rec.summary, rec.createdAt);
      inserted.push(rec);
    }
    return inserted;
  }

  function listFrictionEntries(projectId: string, limit = 50): FrictionLogRecord[] {
    ensureTables();
    const rows = db
      .prepare(
        "SELECT friction_id, project_id, run_id, stage_key, category, summary, created_at FROM friction_log WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(projectId, Math.max(1, Math.min(200, limit))) as Array<{
      friction_id: string;
      project_id: string;
      run_id: string;
      stage_key: string;
      category: string;
      summary: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      frictionId: r.friction_id,
      projectId: r.project_id,
      runId: r.run_id,
      stageKey: r.stage_key,
      category: r.category,
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  function listRecentFrictionAcrossProjects(sinceMs: number, limit = 100): FrictionLogRecord[] {
    ensureTables();
    const rows = db
      .prepare(
        "SELECT friction_id, project_id, run_id, stage_key, category, summary, created_at FROM friction_log WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(sinceMs, Math.max(1, Math.min(500, limit))) as Array<{
      friction_id: string;
      project_id: string;
      run_id: string;
      stage_key: string;
      category: string;
      summary: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      frictionId: r.friction_id,
      projectId: r.project_id,
      runId: r.run_id,
      stageKey: r.stage_key,
      category: r.category,
      summary: r.summary,
      createdAt: r.created_at,
    }));
  }

  return {
    recordFindingDecision,
    listAcceptedFindings,
    forgetAcceptedFinding,
    recordRunOutcome,
    getTrackRecord,
    recordFrictionEntries,
    listFrictionEntries,
    listRecentFrictionAcrossProjects,
  };
}
