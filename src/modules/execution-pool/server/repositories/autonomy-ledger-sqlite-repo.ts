import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import { comparableFolder } from "@/src/shared/sections";
import {
  type AcceptedFinding,
  computeFindingId,
  stripFindingLabel,
  type AutonomyRiskTier,
  type AutonomyRunOutcome,
  type AutonomyTrackRecordSnapshot,
  type FindingDisposition,
} from "../../models/autonomy-and-feedback";
import type { RunsBySection } from "../../models/project-notes";

export const HANDOFF_V160_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN risk_tier TEXT",
  "ALTER TABLE handoff_pipelines ADD COLUMN quick_loop_eligible INTEGER",
  "CREATE TABLE IF NOT EXISTS finding_decisions (project_id TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (project_id, finding_id))",
  "CREATE TABLE IF NOT EXISTS autonomy_track_record (project_id TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, work_type, risk_tier))",
  "CREATE TABLE IF NOT EXISTS friction_log (friction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_friction_log_project_created ON friction_log (project_id, created_at DESC)",
];

const ACCEPTED_FINDINGS_TABLE =
  "CREATE TABLE IF NOT EXISTS accepted_findings (number INTEGER PRIMARY KEY, project_id TEXT NOT NULL, host_id TEXT NOT NULL, folder TEXT NOT NULL, finding_id TEXT NOT NULL, disposition TEXT NOT NULL, sample_text TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, UNIQUE (project_id, host_id, folder, finding_id))";
const SECTION_TRUST_TABLE =
  "CREATE TABLE IF NOT EXISTS section_track_record (project_id TEXT NOT NULL, host_id TEXT NOT NULL, folder TEXT NOT NULL, work_type TEXT NOT NULL, risk_tier TEXT NOT NULL, clean_streak INTEGER NOT NULL, total_clean INTEGER NOT NULL, total_failures INTEGER NOT NULL, total_reverts INTEGER NOT NULL, last_outcome TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (project_id, host_id, folder, work_type, risk_tier))";

/**
 * Since v1.22.0 by section. What was written before for a whole project of BB is taken over without a folder, and its
 * numbers stay: a reviewer that is reading now may name one. The two earlier tables are no longer read.
 */
export const LEDGER_BY_SECTION_MIGRATION_STATEMENTS: readonly string[] = [
  ACCEPTED_FINDINGS_TABLE,
  "INSERT OR IGNORE INTO accepted_findings (number, project_id, host_id, folder, finding_id, disposition, sample_text, reason, created_at, expires_at) SELECT rowid, project_id, '', '', finding_id, disposition, sample_text, reason, created_at, expires_at FROM finding_decisions",
  SECTION_TRUST_TABLE,
  "INSERT OR IGNORE INTO section_track_record (project_id, host_id, folder, work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at) SELECT project_id, '', '', work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at FROM autonomy_track_record",
];

/** The reason of an accepted finding leads to its run, and that one to its section. */
export const TAKEN_IN_RUN = "taken as it is in run ";

/** A finding names its place and its scenario; both are needed to know it again. */
const ACCEPTED_TEXT_MAX_CHARS = 2000;

export interface FindingDecisionRecord {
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
    section: SectionOrProject;
    blockerText: string;
    disposition: FindingDisposition;
    reason?: string | null;
    expiresAt?: number | null;
  }): FindingDecisionRecord;
  /** What the owner took as it is in this section and has not taken back, the newest first. Without a folder of all sections. */
  listAcceptedFindings(section: SectionOrProject): AcceptedFinding[];
  /** The finding holds runs again. False when no decision has this number. */
  forgetAcceptedFinding(projectId: string, number: string): boolean;
  recordRunOutcome(input: {
    section: SectionOrProject;
    workType: string;
    riskTier: AutonomyRiskTier;
    outcome: AutonomyRunOutcome;
  }): AutonomyTrackRecordSnapshot;
  getTrackRecord(
    section: SectionOrProject,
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
  /** Tells whose the rows are that were written before v1.22.0 for a whole project of BB. */
  runsBySection?: (section: SectionOrProject) => RunsBySection;
}

const WHOLE_PROJECT = { hostId: "", folder: "" };

/** What stands in the table for a section, and for a whole project of BB. */
function placeOf(section: SectionOrProject): { hostId: string; folder: string } {
  return section.folder === null ? WHOLE_PROJECT : { hostId: section.hostId, folder: comparableFolder(section.folder) };
}

export function createAutonomyLedgerSqliteRepo(
  bb: BbPluginApi,
  options: AutonomyLedgerSqliteRepoOptions = {},
): AutonomyLedgerSqliteRepo {
  const nowFn = options.nowFn ?? (() => Date.now());
  const db: Database.Database = options.db ?? (bb.storage.database() as unknown as Database.Database);
  const runsBySection = options.runsBySection ?? (() => ({ elsewhere: [], firstEndedHereAt: null }));

  function ensureTables(): void {
    db.exec(ACCEPTED_FINDINGS_TABLE);
    db.exec(SECTION_TRUST_TABLE);
    db.exec(
      "CREATE TABLE IF NOT EXISTS friction_log (friction_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, stage_key TEXT NOT NULL, category TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL)",
    );
  }

  function recordFindingDecision(input: {
    section: SectionOrProject;
    blockerText: string;
    disposition: FindingDisposition;
    reason?: string | null;
    expiresAt?: number | null;
  }): FindingDecisionRecord {
    ensureTables();
    const record: FindingDecisionRecord = {
      findingId: computeFindingId(input.blockerText),
      disposition: input.disposition,
      sampleText: stripFindingLabel(input.blockerText).slice(0, ACCEPTED_TEXT_MAX_CHARS),
      reason: input.reason ?? null,
      createdAt: nowFn(),
      expiresAt: input.expiresAt ?? null,
    };
    const { hostId, folder } = placeOf(input.section);
    // The row keeps its number when the same decision is made again.
    db.prepare(
      "INSERT INTO accepted_findings (project_id, host_id, folder, finding_id, disposition, sample_text, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, host_id, folder, finding_id) DO UPDATE SET disposition = excluded.disposition, sample_text = excluded.sample_text, reason = excluded.reason, created_at = excluded.created_at, expires_at = excluded.expires_at",
    ).run(input.section.projectId, hostId, folder, record.findingId, record.disposition, record.sampleText, record.reason, record.createdAt, record.expiresAt);
    return record;
  }

  function listAcceptedFindings(section: SectionOrProject): AcceptedFinding[] {
    ensureTables();
    interface Row { number: number; folder: string; finding_id: string; disposition: FindingDisposition; sample_text: string; reason: string | null; expires_at: number | null }
    const { hostId, folder } = placeOf(section);
    const rows = db.prepare(
      "SELECT number, folder, finding_id, disposition, sample_text, reason, expires_at FROM accepted_findings WHERE project_id = ?" +
        (section.folder === null ? "" : " AND ((host_id = ? AND folder = ?) OR folder = '')") + " ORDER BY created_at DESC, number DESC",
    ).all(section.projectId, ...(section.folder === null ? [] : [hostId, folder])) as Row[];
    // An earlier decision for the whole project counts here too, unless its run worked elsewhere or this section has decided itself.
    const elsewhere = new Set(runsBySection(section).elsewhere.map((runId) => TAKEN_IN_RUN + runId));
    const decidedHere = new Set(section.folder === null ? [] : rows.filter((row) => row.folder !== "").map((row) => row.finding_id));
    const now = nowFn();
    return rows
      .filter((row) => row.folder !== "" || (!decidedHere.has(row.finding_id) && !elsewhere.has(row.reason ?? "")))
      .filter((row) => row.disposition !== "resolved" && (row.expires_at === null || row.expires_at > now))
      .map((row) => ({ number: "A" + String(row.number), findingId: row.finding_id, text: row.sample_text }));
  }

  function forgetAcceptedFinding(projectId: string, number: string): boolean {
    ensureTables();
    // The row stays, so that nobody else ever gets its number: a reviewer that is reading now may still name it.
    return db.prepare("UPDATE accepted_findings SET disposition = 'resolved' WHERE project_id = ? AND number = ? AND disposition <> 'resolved'")
      .run(projectId, Number(number.replace(/^A/i, ""))).changes > 0;
  }

  function trackRecordAt(projectId: string, place: { hostId: string; folder: string }, workType: string, riskTier: AutonomyRiskTier): AutonomyTrackRecordSnapshot | null {
    const row = db.prepare(
      "SELECT clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at FROM section_track_record WHERE project_id = ? AND host_id = ? AND folder = ? AND work_type = ? AND risk_tier = ?",
    ).get(projectId, place.hostId, place.folder, workType, riskTier) as
      | { clean_streak: number; total_clean: number; total_failures: number; total_reverts: number; last_outcome: AutonomyRunOutcome | null; updated_at: number }
      | undefined;
    return row === undefined ? null : {
      projectId, workType, riskTier, cleanStreak: row.clean_streak, totalClean: row.total_clean, totalFailures: row.total_failures,
      totalReverts: row.total_reverts, lastOutcome: row.last_outcome, updatedAt: row.updated_at,
    };
  }

  function getTrackRecord(section: SectionOrProject, workType: string, riskTier: AutonomyRiskTier): AutonomyTrackRecordSnapshot | null {
    ensureTables();
    const own = trackRecordAt(section.projectId, placeOf(section), workType, riskTier);
    if (own !== null || section.folder === null) return own;
    // The earlier record adds up all sections of the project. It says nothing about one that had no part in it.
    const shared = trackRecordAt(section.projectId, WHOLE_PROJECT, workType, riskTier);
    const { elsewhere, firstEndedHereAt } = runsBySection(section);
    return shared === null || elsewhere.length === 0 || (firstEndedHereAt !== null && firstEndedHereAt <= shared.updatedAt) ? shared : null;
  }

  function recordRunOutcome(input: {
    section: SectionOrProject;
    workType: string;
    riskTier: AutonomyRiskTier;
    outcome: AutonomyRunOutcome;
  }): AutonomyTrackRecordSnapshot {
    ensureTables();
    const { section, workType, riskTier, outcome } = input;
    const place = placeOf(section);
    // Trust is carried on only where all of it was earned here. A streak that others helped to make begins anew.
    const prev = trackRecordAt(section.projectId, place, workType, riskTier) ??
      (runsBySection(section).elsewhere.length === 0 ? trackRecordAt(section.projectId, WHOLE_PROJECT, workType, riskTier) : null);
    const next: AutonomyTrackRecordSnapshot = {
      projectId: section.projectId,
      workType,
      riskTier,
      cleanStreak: outcome === "clean_pass" ? (prev?.cleanStreak ?? 0) + 1 : outcome === "human_override" ? prev?.cleanStreak ?? 0 : 0,
      totalClean: (prev?.totalClean ?? 0) + (outcome === "clean_pass" ? 1 : 0),
      totalFailures: (prev?.totalFailures ?? 0) + (outcome === "failed" ? 1 : 0),
      totalReverts: (prev?.totalReverts ?? 0) + (outcome === "reverted" ? 1 : 0),
      lastOutcome: outcome,
      updatedAt: nowFn(),
    };
    db.prepare(
      "INSERT INTO section_track_record (project_id, host_id, folder, work_type, risk_tier, clean_streak, total_clean, total_failures, total_reverts, last_outcome, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, host_id, folder, work_type, risk_tier) DO UPDATE SET clean_streak = excluded.clean_streak, total_clean = excluded.total_clean, total_failures = excluded.total_failures, total_reverts = excluded.total_reverts, last_outcome = excluded.last_outcome, updated_at = excluded.updated_at",
    ).run(
      next.projectId, place.hostId, place.folder, workType, riskTier, next.cleanStreak, next.totalClean, next.totalFailures, next.totalReverts, next.lastOutcome, next.updatedAt,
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
