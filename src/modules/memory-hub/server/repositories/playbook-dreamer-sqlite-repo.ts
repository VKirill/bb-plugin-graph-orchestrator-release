import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  dreamRunRecordSchema,
  morningDigestProposalSchema,
  playbookRecordSchema,
  playbookUpsertInputSchema,
  tasteExemplarSchema,
  type DreamRunRecord,
  type MorningDigestProposalRecord,
  type MorningDigestProposalStatus,
  type PlaybookRecord,
  type PlaybookStatus,
  type PlaybookUpsertCallInput,
  type TasteExemplarRecord,
  type TastePolarity,
} from "@/src/contracts/playbook-dreamer-schemas";
import {
  BUILTIN_STARTER_PLAYBOOKS,
  MAX_TASTE_EXEMPLARS_PER_POLARITY,
  trimTasteWindow,
  type DreamSignalDraft,
} from "../../models/playbooks-and-dreamer";

export const PLAYBOOK_DREAMER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS orchestrator_playbooks (playbook_id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, domain TEXT NOT NULL, route_kind TEXT NOT NULL, base_work_type TEXT NOT NULL, stages_json TEXT NOT NULL, trigger_keywords_json TEXT NOT NULL, version INTEGER NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_orchestrator_playbooks_status_domain ON orchestrator_playbooks (status, domain)",
  "CREATE TABLE IF NOT EXISTS taste_exemplars (exemplar_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, domain TEXT NOT NULL, polarity TEXT NOT NULL, excerpt TEXT NOT NULL, reason TEXT NOT NULL, source_thread_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_taste_exemplars_domain_polarity ON taste_exemplars (domain, polarity, created_at DESC)",
  "CREATE TABLE IF NOT EXISTS dream_runs (dream_run_id TEXT PRIMARY KEY, trigger_kind TEXT NOT NULL, scanned_thread_count INTEGER NOT NULL, pushback_count INTEGER NOT NULL, golden_count INTEGER NOT NULL, proposals_created INTEGER NOT NULL, taste_added INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, started_at INTEGER NOT NULL, completed_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS morning_digest_proposals (proposal_id TEXT PRIMARY KEY, dream_run_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, summary TEXT NOT NULL, evidence_thread_ids_json TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER)",
  "CREATE INDEX IF NOT EXISTS idx_morning_digest_status ON morning_digest_proposals (status, created_at DESC)",
];

/** What was stored before v1.20.0 also came from automations and other agents, so nobody can say it was the owner. */
export const PLAYBOOK_DREAMER_AUTHOR_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE taste_exemplars ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE morning_digest_proposals ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0",
];

export interface PlaybookDreamerSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
}

/** The number of suggestions is no input: only the storing itself knows it. */
export type NewDreamRun = Omit<DreamRunRecord, "dreamRunId" | "proposalsCreated">;

export interface PlaybookDreamerSqliteRepo {
  ensureSeeded(): void;
  listPlaybooks(filter?: { status?: PlaybookStatus; domain?: string }): PlaybookRecord[];
  getPlaybookBySlug(slug: string): PlaybookRecord | null;
  upsertPlaybook(input: PlaybookUpsertCallInput): PlaybookRecord;
  setPlaybookStatus(slug: string, status: PlaybookStatus): PlaybookRecord | null;
  addTasteExemplar(input: {
    projectId: string;
    domain: string;
    polarity: TastePolarity;
    excerpt: string;
    reason: string;
    sourceThreadId: string | null;
  }): TasteExemplarRecord;
  listTasteExemplars(filter?: {
    projectId?: string;
    domain?: string;
    polarity?: TastePolarity;
  }): TasteExemplarRecord[];
  /**
   * Stores a night with its suggestions as one step. At most `maxNew` of them, counted after those that are known
   * already, so a suggestion that did not fit comes the next night.
   */
  recordDream(run: NewDreamRun, drafts: readonly DreamSignalDraft[]): { run: DreamRunRecord; proposals: MorningDigestProposalRecord[] };
  getLatestDreamRun(): DreamRunRecord | null;
  getProposalById(proposalId: string): MorningDigestProposalRecord | null;
  listProposals(filter?: {
    projectId?: string;
    status?: MorningDigestProposalStatus;
    limit?: number;
  }): MorningDigestProposalRecord[];
  countPendingProposals(projectId?: string): number;
  markProposalDecision(
    proposalId: string,
    status: "accepted" | "rejected",
  ): MorningDigestProposalRecord | null;
}

interface PlaybookRow {
  playbook_id: string;
  slug: string;
  title: string;
  description: string;
  domain: string;
  route_kind: string;
  base_work_type: string;
  stages_json: string;
  trigger_keywords_json: string;
  version: number;
  source: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface TasteRow {
  exemplar_id: string;
  project_id: string;
  domain: string;
  polarity: string;
  excerpt: string;
  reason: string;
  source_thread_id: string | null;
  created_at: number;
}

interface DreamRunRow {
  dream_run_id: string;
  trigger_kind: string;
  scanned_thread_count: number;
  pushback_count: number;
  golden_count: number;
  proposals_created: number;
  taste_added: number;
  status: string;
  summary: string;
  started_at: number;
  completed_at: number;
}

interface ProposalRow {
  proposal_id: string;
  dream_run_id: string;
  project_id: string;
  kind: string;
  dedupe_key: string;
  title: string;
  summary: string;
  evidence_thread_ids_json: string;
  payload_json: string;
  status: string;
  created_at: number;
  decided_at: number | null;
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toPlaybookRecord(row: PlaybookRow): PlaybookRecord {
  return playbookRecordSchema.parse({
    playbookId: row.playbook_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    domain: row.domain,
    routeKind: row.route_kind,
    baseWorkType: row.base_work_type,
    stages: parseJsonSafe(row.stages_json, []),
    triggerKeywords: parseJsonSafe(row.trigger_keywords_json, []),
    version: row.version,
    source: row.source,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toTasteRecord(row: TasteRow): TasteExemplarRecord {
  return tasteExemplarSchema.parse({
    exemplarId: row.exemplar_id,
    projectId: row.project_id,
    domain: row.domain,
    polarity: row.polarity,
    excerpt: row.excerpt,
    reason: row.reason,
    sourceThreadId: row.source_thread_id,
    createdAt: row.created_at,
  });
}

function toDreamRunRecord(row: DreamRunRow): DreamRunRecord {
  return dreamRunRecordSchema.parse({
    dreamRunId: row.dream_run_id,
    trigger: row.trigger_kind,
    scannedThreadCount: row.scanned_thread_count,
    pushbackCount: row.pushback_count,
    goldenCount: row.golden_count,
    proposalsCreated: row.proposals_created,
    tasteAdded: row.taste_added,
    status: row.status,
    summary: row.summary,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  });
}

function toProposalRecord(row: ProposalRow): MorningDigestProposalRecord {
  return morningDigestProposalSchema.parse({
    proposalId: row.proposal_id,
    dreamRunId: row.dream_run_id,
    projectId: row.project_id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    title: row.title,
    summary: row.summary,
    evidenceThreadIds: parseJsonSafe(row.evidence_thread_ids_json, []),
    payload: parseJsonSafe(row.payload_json, {}),
    status: row.status,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  });
}

export function createPlaybookDreamerSqliteRepo(
  bb: BbPluginApi,
  options?: PlaybookDreamerSqliteRepoOptions,
): PlaybookDreamerSqliteRepo {
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;
  let seeded = false;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    return db;
  }

  function upsertPlaybook(rawInput: PlaybookUpsertCallInput): PlaybookRecord {
    const input = playbookUpsertInputSchema.parse(rawInput);
    const database = ensureDb();
    const now = nowFn();
    const existing = database
      .prepare("SELECT * FROM orchestrator_playbooks WHERE slug = ?")
      .get(input.slug) as PlaybookRow | undefined;

    if (existing === undefined) {
      const playbookId = "pb_" + randomUUID();
      database
        .prepare(
          "INSERT INTO orchestrator_playbooks (playbook_id, slug, title, description, domain, route_kind, base_work_type, " +
            "stages_json, trigger_keywords_json, version, source, status, created_at, updated_at) VALUES " +
            "(?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        )
        .run(
          playbookId,
          input.slug,
          input.title,
          input.description,
          input.domain,
          input.routeKind,
          input.baseWorkType,
          JSON.stringify(input.stages),
          JSON.stringify(input.triggerKeywords),
          input.source,
          input.status,
          now,
          now,
        );
    } else {
      database
        .prepare(
          "UPDATE orchestrator_playbooks SET title = ?, description = ?, domain = ?, route_kind = ?, base_work_type = ?, " +
            "stages_json = ?, trigger_keywords_json = ?, version = version + 1, source = ?, status = ?, updated_at = ? " +
            "WHERE slug = ?",
        )
        .run(
          input.title,
          input.description,
          input.domain,
          input.routeKind,
          input.baseWorkType,
          JSON.stringify(input.stages),
          JSON.stringify(input.triggerKeywords),
          input.source,
          input.status,
          now,
          input.slug,
        );
    }

    const row = database
      .prepare("SELECT * FROM orchestrator_playbooks WHERE slug = ?")
      .get(input.slug) as PlaybookRow;
    return toPlaybookRecord(row);
  }

  function ensureSeeded(): void {
    if (seeded) {
      return;
    }
    const database = ensureDb();
    for (const starter of BUILTIN_STARTER_PLAYBOOKS) {
      const existing = database
        .prepare("SELECT playbook_id FROM orchestrator_playbooks WHERE slug = ?")
        .get(starter.slug);
      if (existing === undefined) {
        upsertPlaybook(starter);
      }
    }
    seeded = true;
  }

  function listPlaybooks(filter?: { status?: PlaybookStatus; domain?: string }): PlaybookRecord[] {
    ensureSeeded();
    const database = ensureDb();
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.domain !== undefined) {
      where.push("domain = ?");
      params.push(filter.domain);
    }
    const sql = "SELECT * FROM orchestrator_playbooks" +
      (where.length > 0 ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY CASE source WHEN 'owner' THEN 0 WHEN 'workspace_yaml' THEN 1 WHEN 'dreamer_proposed' THEN 2 ELSE 3 END ASC, updated_at DESC";
    const rows = database.prepare(sql).all(...params) as PlaybookRow[];
    return rows.map(toPlaybookRecord);
  }

  function getPlaybookBySlug(slug: string): PlaybookRecord | null {
    ensureSeeded();
    const row = ensureDb()
      .prepare("SELECT * FROM orchestrator_playbooks WHERE slug = ?")
      .get(slug) as PlaybookRow | undefined;
    return row === undefined ? null : toPlaybookRecord(row);
  }

  function setPlaybookStatus(slug: string, status: PlaybookStatus): PlaybookRecord | null {
    ensureSeeded();
    const database = ensureDb();
    const now = nowFn();
    const info = database
      .prepare("UPDATE orchestrator_playbooks SET status = ?, updated_at = ? WHERE slug = ?")
      .run(status, now, slug);
    if (info.changes === 0) {
      return null;
    }
    return getPlaybookBySlug(slug);
  }

  function addTasteExemplar(input: {
    projectId: string;
    domain: string;
    polarity: TastePolarity;
    excerpt: string;
    reason: string;
    sourceThreadId: string | null;
  }): TasteExemplarRecord {
    const database = ensureDb();
    const existing = database
      .prepare("SELECT * FROM taste_exemplars WHERE project_id = ? AND domain = ? AND polarity = ? AND excerpt = ? LIMIT 1")
      .get(input.projectId, input.domain, input.polarity, input.excerpt) as TasteRow | undefined;
    if (existing !== undefined) {
      // One that was nobody's becomes the owner's, with what the owner said and not what an automation did.
      database.prepare("UPDATE taste_exemplars SET from_owner = 1, reason = ?, source_thread_id = ? WHERE exemplar_id = ? AND from_owner = 0")
        .run(input.reason, input.sourceThreadId, existing.exemplar_id);
      return toTasteRecord(database.prepare("SELECT * FROM taste_exemplars WHERE exemplar_id = ?").get(existing.exemplar_id) as TasteRow);
    }
    const now = nowFn();
    const exemplarId = "tx_" + randomUUID();
    const tx = database.transaction(() => {
      database
        .prepare(
          "INSERT INTO taste_exemplars (exemplar_id, project_id, domain, polarity, excerpt, reason, source_thread_id, created_at, from_owner) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)",
        )
        .run(
          exemplarId,
          input.projectId,
          input.domain,
          input.polarity,
          input.excerpt,
          input.reason,
          input.sourceThreadId,
          now,
        );

      const domainRows = database
        .prepare("SELECT * FROM taste_exemplars WHERE domain = ? AND from_owner = 1 ORDER BY created_at DESC")
        .all(input.domain) as TasteRow[];
      const { dropIds } = trimTasteWindow(domainRows.map(toTasteRecord), MAX_TASTE_EXEMPLARS_PER_POLARITY);
      if (dropIds.length > 0) {
        const placeholders = dropIds.map(() => "?").join(", ");
        database.prepare("DELETE FROM taste_exemplars WHERE exemplar_id IN (" + placeholders + ")").run(...dropIds);
      }
    });
    tx();
    const row = database
      .prepare("SELECT * FROM taste_exemplars WHERE exemplar_id = ?")
      .get(exemplarId) as TasteRow;
    return toTasteRecord(row);
  }

  function listTasteExemplars(filter?: {
    projectId?: string;
    domain?: string;
    polarity?: TastePolarity;
  }): TasteExemplarRecord[] {
    const database = ensureDb();
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId !== undefined) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.domain !== undefined) {
      where.push("domain = ?");
      params.push(filter.domain);
    }
    if (filter?.polarity !== undefined) {
      where.push("polarity = ?");
      params.push(filter.polarity);
    }
    const sql = "SELECT * FROM taste_exemplars WHERE " + ["from_owner = 1", ...where].join(" AND ") +
      " ORDER BY created_at DESC LIMIT 120";
    return (database.prepare(sql).all(...params) as TasteRow[]).map(toTasteRecord);
  }

  function recordDream(
    input: NewDreamRun,
    drafts: readonly DreamSignalDraft[],
  ): { run: DreamRunRecord; proposals: MorningDigestProposalRecord[] } {
    const database = ensureDb();
    const dreamRunId = "drm_" + randomUUID();
    return database
      .transaction(() => {
        const proposals: MorningDigestProposalRecord[] = [];
        for (const draft of drafts) {
          const inserted = insertProposalIfNew(database, dreamRunId, draft);
          if (inserted !== null) proposals.push(inserted);
        }
        database
          .prepare(
            "INSERT INTO dream_runs (dream_run_id, trigger_kind, scanned_thread_count, pushback_count, golden_count, " +
              "proposals_created, taste_added, status, summary, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            dreamRunId,
            input.trigger,
            input.scannedThreadCount,
            input.pushbackCount,
            input.goldenCount,
            proposals.length,
            input.tasteAdded,
            input.status,
            input.summary,
            input.startedAt,
            input.completedAt,
          );
        const row = database
          .prepare("SELECT * FROM dream_runs WHERE dream_run_id = ?")
          .get(dreamRunId) as DreamRunRow;
        return { run: toDreamRunRecord(row), proposals };
      })
      .immediate();
  }

  function getLatestDreamRun(): DreamRunRecord | null {
    const row = ensureDb()
      .prepare("SELECT * FROM dream_runs ORDER BY completed_at DESC, rowid DESC LIMIT 1")
      .get() as DreamRunRow | undefined;
    return row === undefined ? null : toDreamRunRecord(row);
  }

  function insertProposalIfNew(
    database: Database.Database,
    dreamRunId: string,
    draft: DreamSignalDraft,
  ): MorningDigestProposalRecord | null {
    // The column is unique over all projects, and a suggestion belongs to one. Rows from before v1.20 have the bare key.
    const dedupeKey = draft.projectId + ":" + draft.dedupeKey;
    const existing = database
      .prepare("SELECT proposal_id FROM morning_digest_proposals WHERE project_id = ? AND dedupe_key IN (?, ?)")
      .get(draft.projectId, dedupeKey, draft.dedupeKey);
    if (existing !== undefined) {
      database
        .prepare(
          "UPDATE morning_digest_proposals SET from_owner = 1, title = ?, summary = ?, evidence_thread_ids_json = ?, payload_json = ? " +
            "WHERE proposal_id = ? AND from_owner = 0",
        )
        .run(draft.title, draft.summary, JSON.stringify(draft.evidenceThreadIds), JSON.stringify(draft.payload), (existing as { proposal_id: string }).proposal_id);
      return null;
    }
    const proposalId = "mdp_" + randomUUID();
    const now = nowFn();
    database
      .prepare(
        "INSERT INTO morning_digest_proposals (proposal_id, dream_run_id, project_id, kind, dedupe_key, title, summary, " +
          "evidence_thread_ids_json, payload_json, status, created_at, decided_at, from_owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, 1)",
      )
      .run(
        proposalId,
        dreamRunId,
        draft.projectId,
        draft.kind,
        dedupeKey,
        draft.title,
        draft.summary,
        JSON.stringify(draft.evidenceThreadIds),
        JSON.stringify(draft.payload),
        now,
      );
    const row = database
      .prepare("SELECT * FROM morning_digest_proposals WHERE proposal_id = ?")
      .get(proposalId) as ProposalRow;
    return toProposalRecord(row);
  }

  function getProposalById(proposalId: string): MorningDigestProposalRecord | null {
    const row = ensureDb()
      .prepare("SELECT * FROM morning_digest_proposals WHERE proposal_id = ?")
      .get(proposalId) as ProposalRow | undefined;
    return row === undefined ? null : toProposalRecord(row);
  }

  function listProposals(filter?: {
    projectId?: string;
    status?: MorningDigestProposalStatus;
    limit?: number;
  }): MorningDigestProposalRecord[] {
    const database = ensureDb();
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.projectId !== undefined) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    const limit = Math.max(1, Math.min(100, filter?.limit ?? 20));
    const sql = "SELECT * FROM morning_digest_proposals WHERE " + ["from_owner = 1", ...where].join(" AND ") +
      " ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END ASC, created_at DESC LIMIT ?";
    return (database.prepare(sql).all(...params, limit) as ProposalRow[]).map(toProposalRecord);
  }

  function countPendingProposals(projectId?: string): number {
    const database = ensureDb();
    const row = (projectId === undefined
      ? database.prepare("SELECT COUNT(*) AS cnt FROM morning_digest_proposals WHERE from_owner = 1 AND status = 'pending'").get()
      : database.prepare("SELECT COUNT(*) AS cnt FROM morning_digest_proposals WHERE from_owner = 1 AND status = 'pending' AND project_id = ?").get(projectId)) as { cnt: number };
    return row?.cnt ?? 0;
  }

  function markProposalDecision(
    proposalId: string,
    status: "accepted" | "rejected",
  ): MorningDigestProposalRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const info = database
      .prepare("UPDATE morning_digest_proposals SET status = ?, decided_at = ? WHERE proposal_id = ?")
      .run(status, now, proposalId);
    if (info.changes === 0) {
      return null;
    }
    return getProposalById(proposalId);
  }

  return {
    ensureSeeded,
    listPlaybooks,
    getPlaybookBySlug,
    upsertPlaybook,
    setPlaybookStatus,
    addTasteExemplar,
    listTasteExemplars,
    recordDream,
    getLatestDreamRun,
    getProposalById,
    listProposals,
    countPendingProposals,
    markProposalDecision,
  };
}
