import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import {
  evaluateBitemporalInvalidation,
  evaluateNonRevivalAdmission,
  type BitemporalEdgeSnapshot,
  type EdgeEvidenceRelationType,
  type EdgeInvalidationReason,
  type NonRevivalDecision,
} from "@/src/modules/memory-hub";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { MEMORY_HUB_MIGRATION_STATEMENTS } from "./memory-sqlite-repo";

// Append-only M4 bitemporal memory hardening statements. Appended strictly AFTER
// core-bridge (0), dag-engine (1..13), memory-hub (14..20), and pm-room (21..24),
// occupying shared _bb_migrations indexes 25..40.
export const MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE memory_edges ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE memory_edges ADD COLUMN invalidated_at INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN expired_at INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN reference_time INTEGER",
  "ALTER TABLE memory_edges ADD COLUMN superseded_by_edge_id TEXT",
  "ALTER TABLE memory_edges ADD COLUMN invalidation_reason TEXT",
  "ALTER TABLE memory_edges ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0",
  "ALTER TABLE memory_edges ADD COLUMN episode_ids_json TEXT NOT NULL DEFAULT '[]'",
  "CREATE TABLE IF NOT EXISTS memory_edge_relations (id TEXT PRIMARY KEY, from_edge_id TEXT NOT NULL REFERENCES memory_edges(edge_id) ON DELETE CASCADE, to_edge_id TEXT NOT NULL REFERENCES memory_edges(edge_id) ON DELETE CASCADE, relation_type TEXT NOT NULL CHECK(relation_type IN ('SUPERSEDED_BY','CONTRADICTS','RESTATES','REFINES')), probability REAL NOT NULL, judge_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN valid_at INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN invalidated_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN expired_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN retracted_at INTEGER",
  "ALTER TABLE memory_wiki_nodes ADD COLUMN invalidation_version_stamp TEXT",
  "CREATE TABLE IF NOT EXISTS memory_dead_ends (dead_end_id TEXT PRIMARY KEY, episode_id TEXT NOT NULL, project_id TEXT NOT NULL, task_archetype TEXT NOT NULL, failure_signature TEXT, hypothesis TEXT NOT NULL, failure_evidence_ptr TEXT NOT NULL, version_stamp_json TEXT NOT NULL DEFAULT '{}', valid_at INTEGER NOT NULL, invalidated_at INTEGER, expired_at INTEGER, superseded_by_skill_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS memory_dead_ends_fts USING fts5(dead_end_id UNINDEXED, project_id, task_archetype, failure_signature, hypothesis)",
];

/** Read on use: pm-room and memory-hub import each other, so at load time one of them is still empty. */
function defaultBitemporalMigrationPrefix(): readonly string[] {
  return [
    ...CORE_BRIDGE_MIGRATION_STATEMENTS,
    ...DAG_SQLITE_MIGRATION_STATEMENTS,
    ...MEMORY_HUB_MIGRATION_STATEMENTS,
    ...PM_ROOM_MIGRATION_STATEMENTS,
  ];
}

interface BitemporalEdgeRow {
  edge_id: string;
  from_entity_id: string;
  to_entity_id: string;
  relation_kind: string;
  weight: number;
  source_run_id: string | null;
  created_at: number;
  valid_at: number;
  invalidated_at: number | null;
  expired_at: number | null;
  reference_time: number | null;
  superseded_by_edge_id: string | null;
  invalidation_reason: string | null;
  confidence: number;
  episode_ids_json: string;
}

interface DeadEndRow {
  dead_end_id: string;
  episode_id: string;
  project_id: string;
  task_archetype: string;
  failure_signature: string | null;
  hypothesis: string;
  failure_evidence_ptr: string;
  version_stamp_json: string;
  valid_at: number;
  invalidated_at: number | null;
  expired_at: number | null;
  superseded_by_skill_id: string | null;
  created_at: number;
}

export interface BitemporalEdgeRecord extends BitemporalEdgeSnapshot {
  weight: number;
  sourceRunId: string | null;
  referenceTime: number | null;
  episodeIds: string[];
}

export interface MemoryDeadEndRecord {
  deadEndId: string;
  episodeId: string;
  projectId: string;
  taskArchetype: string;
  failureSignature: string | null;
  hypothesis: string;
  failureEvidencePtr: string;
  versionStamp: Record<string, string>;
  validAt: number;
  invalidatedAt: number | null;
  expiredAt: number | null;
  supersededBySkillId: string | null;
  createdAt: number;
}

export interface RecordBitemporalEdgeInput {
  edgeId?: string;
  fromEntityId: string;
  toEntityId: string;
  relationKind: string;
  weight?: number;
  sourceRunId?: string | null;
  episodeId?: string;
  validAt?: number;
  invalidatedAt?: number | null;
  referenceTime?: number | null;
  confidence?: number;
  isProgressEpisode?: boolean;
  explicitSupersession?: boolean;
  contradictions?: readonly {
    candidateEdgeId: string;
    probability: number;
    relationType: EdgeEvidenceRelationType;
    judgeId: string;
    isStandingRule?: boolean;
  }[];
  nowMs?: number;
}

export interface RecordBitemporalEdgeResult {
  edge: BitemporalEdgeRecord;
  closedEdgeIds: string[];
  storedRelationCount: number;
}

export interface RetractMissingWikiNodesResult {
  retractedCount: number;
}

export interface CheckWikiNonRevivalResult {
  decision: NonRevivalDecision;
}

export interface BitemporalMemoryRepoOptions {
  logger?: StructuredLogger;
  migrationPrefix?: readonly string[];
}

export interface BitemporalMemoryRepo {
  migrate(): void;
  recordBitemporalEdge(input: RecordBitemporalEdgeInput): RecordBitemporalEdgeResult;
  listActiveEdges(params?: { fromEntityId?: string; relationKind?: string; limit?: number }): BitemporalEdgeRecord[];
  queryEdgesAsOf(params: { asOfValidMs: number; asOfTxMs: number; fromEntityId?: string; limit?: number }): BitemporalEdgeRecord[];
  retractMissingWikiNodes(params: { projectId: string; presentRelPaths: readonly string[]; nowMs?: number }): RetractMissingWikiNodesResult;
  checkWikiNonRevival(params: {
    projectId: string;
    canonicalId: string;
    incomingContentSha256: string;
    incomingVersion: number;
    operatorReadmit?: boolean;
  }): CheckWikiNonRevivalResult;
  recordDeadEnd(params: {
    episodeId: string;
    projectId: string;
    taskArchetype: string;
    failureSignature?: string | null;
    hypothesis: string;
    failureEvidencePtr: string;
    versionStamp?: Record<string, string>;
    validAt?: number;
    nowMs?: number;
  }): MemoryDeadEndRecord;
  resolveDeadEndWithSkill(params: {
    deadEndId: string;
    skillId: string;
    invalidateAtMs?: number | null;
    nowMs?: number;
  }): boolean;
  searchActiveDeadEndsFts(params: { query?: string; projectId?: string; limit?: number }): MemoryDeadEndRecord[];
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonRecord(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function toBitemporalEdgeRecord(row: BitemporalEdgeRow): BitemporalEdgeRecord {
  return {
    edgeId: row.edge_id,
    fromEntityId: row.from_entity_id,
    toEntityId: row.to_entity_id,
    relationKind: row.relation_kind,
    weight: row.weight,
    sourceRunId: row.source_run_id,
    createdAt: row.created_at,
    validAt: row.valid_at === 0 ? row.created_at : row.valid_at,
    invalidatedAt: row.invalidated_at,
    expiredAt: row.expired_at,
    referenceTime: row.reference_time,
    supersededByEdgeId: row.superseded_by_edge_id,
    invalidationReason: (row.invalidation_reason as EdgeInvalidationReason | null) ?? null,
    confidence: row.confidence,
    episodeIds: parseJsonArray(row.episode_ids_json),
  };
}

function toDeadEndRecord(row: DeadEndRow): MemoryDeadEndRecord {
  return {
    deadEndId: row.dead_end_id,
    episodeId: row.episode_id,
    projectId: row.project_id,
    taskArchetype: row.task_archetype,
    failureSignature: row.failure_signature,
    hypothesis: row.hypothesis,
    failureEvidencePtr: row.failure_evidence_ptr,
    versionStamp: parseJsonRecord(row.version_stamp_json),
    validAt: row.valid_at,
    invalidatedAt: row.invalidated_at,
    expiredAt: row.expired_at,
    supersededBySkillId: row.superseded_by_skill_id,
    createdAt: row.created_at,
  };
}

function sanitizeFtsQuery(raw: string): string {
  const terms = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-zA-Z0-9_-]/g, ""))
    .filter((t) => t.length > 0);
  if (terms.length === 0) {
    return "";
  }
  return terms.map((t) => '"' + t + '"').join(" AND ");
}

const EDGE_SELECT_COLUMNS =
  "edge_id, from_entity_id, to_entity_id, relation_kind, weight, source_run_id, created_at, " +
  "valid_at, invalidated_at, expired_at, reference_time, superseded_by_edge_id, invalidation_reason, confidence, episode_ids_json";

export function createBitemporalMemoryRepo(
  bb: BbPluginApi,
  options?: BitemporalMemoryRepoOptions,
): BitemporalMemoryRepo {
  const logger = options?.logger ?? createLogger("BitemporalMemoryRepo");
  const migrationPrefix = options?.migrationPrefix ?? defaultBitemporalMigrationPrefix();
  let db: Database.Database | null = null;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
      db.pragma("foreign_keys = ON");
    }
    return db;
  }

  function migrate(): void {
    const target = ensureDb();
    target.pragma("foreign_keys = ON");
    const statements = [...migrationPrefix, ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS];
    bb.storage.migrate(target, statements);
    logger.debug("migrate", "Bitemporal memory migrations applied", {
      statementCount: statements.length,
      bitemporalCount: MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS.length,
    });
  }

  function recordBitemporalEdge(input: RecordBitemporalEdgeInput): RecordBitemporalEdgeResult {
    const nowMs = input.nowMs ?? Date.now();
    const validAt = input.validAt ?? nowMs;
    const edgeId = input.edgeId ?? "bedge_" + randomUUID();
    const database = ensureDb();

    return database
      .transaction((): RecordBitemporalEdgeResult => {
        const candidates: {
          edge: BitemporalEdgeSnapshot;
          contradictionProbability: number;
          relationType: EdgeEvidenceRelationType;
          judgeId: string;
        }[] = [];

        for (const item of input.contradictions ?? []) {
          const row = database
            .prepare("SELECT " + EDGE_SELECT_COLUMNS + " FROM memory_edges WHERE edge_id = ?")
            .get(item.candidateEdgeId) as BitemporalEdgeRow | undefined;
          if (row !== undefined) {
            const parsed = toBitemporalEdgeRecord(row);
            candidates.push({
              edge: { ...parsed, isStandingRule: item.isStandingRule },
              contradictionProbability: item.probability,
              relationType: item.relationType,
              judgeId: item.judgeId,
            });
          }
        }

        const decision = evaluateBitemporalInvalidation({
          newEdge: {
            edgeId,
            validAt,
            invalidatedAt: input.invalidatedAt ?? null,
            expiredAt: null,
            isProgressEpisode: input.isProgressEpisode,
            explicitSupersession: input.explicitSupersession,
          },
          contradictingCandidates: candidates,
          nowMs,
        });

        const episodeIds = input.episodeId !== undefined ? [input.episodeId] : [];
        database
          .prepare(
            "INSERT INTO memory_edges (edge_id, from_entity_id, to_entity_id, relation_kind, weight, source_run_id, created_at, " +
              "valid_at, invalidated_at, expired_at, reference_time, superseded_by_edge_id, invalidation_reason, confidence, episode_ids_json) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
          )
          .run(
            edgeId,
            input.fromEntityId,
            input.toEntityId,
            input.relationKind,
            input.weight ?? 1.0,
            input.sourceRunId ?? null,
            nowMs,
            validAt,
            decision.newEdgeInvalidatedAt,
            decision.newEdgeExpiredAt,
            input.referenceTime ?? nowMs,
            decision.newEdgeReason,
            input.confidence ?? 1.0,
            JSON.stringify(episodeIds),
          );

        const closeStmt = database.prepare(
          "UPDATE memory_edges SET invalidated_at = ?, expired_at = ?, superseded_by_edge_id = ?, invalidation_reason = ? WHERE edge_id = ?",
        );
        for (const close of decision.candidatesToClose) {
          closeStmt.run(close.invalidatedAt, close.expiredAt, close.supersededByEdgeId, close.reason, close.edgeId);
        }

        const insertRel = database.prepare(
          "INSERT INTO memory_edge_relations (id, from_edge_id, to_edge_id, relation_type, probability, judge_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        );
        const judgeByEdge = new Map(candidates.map((c) => [c.edge.edgeId, c.judgeId]));
        for (const rel of decision.evidenceLinksToStore) {
          insertRel.run(
            "erel_" + randomUUID(),
            rel.fromEdgeId,
            rel.toEdgeId,
            rel.relationType,
            rel.probability,
            judgeByEdge.get(rel.fromEdgeId) ?? "unknown",
            nowMs,
          );
        }

        const saved = database
          .prepare("SELECT " + EDGE_SELECT_COLUMNS + " FROM memory_edges WHERE edge_id = ?")
          .get(edgeId) as BitemporalEdgeRow;

        return {
          edge: toBitemporalEdgeRecord(saved),
          closedEdgeIds: decision.candidatesToClose.map((c) => c.edgeId),
          storedRelationCount: decision.evidenceLinksToStore.length,
        };
      })
      .immediate();
  }

  function listActiveEdges(params?: {
    fromEntityId?: string;
    relationKind?: string;
    limit?: number;
  }): BitemporalEdgeRecord[] {
    const database = ensureDb();
    const conditions = ["expired_at IS NULL", "invalidated_at IS NULL"];
    const values: unknown[] = [];
    if (params?.fromEntityId !== undefined) {
      conditions.push("from_entity_id = ?");
      values.push(params.fromEntityId);
    }
    if (params?.relationKind !== undefined) {
      conditions.push("relation_kind = ?");
      values.push(params.relationKind);
    }
    const limit = Math.max(1, Math.min(200, params?.limit ?? 50));
    const rows = database
      .prepare(
        "SELECT " + EDGE_SELECT_COLUMNS + " FROM memory_edges WHERE " + conditions.join(" AND ") +
          " ORDER BY valid_at DESC, created_at DESC LIMIT ?",
      )
      .all(...values, limit) as BitemporalEdgeRow[];
    return rows.map(toBitemporalEdgeRecord);
  }

  function queryEdgesAsOf(params: {
    asOfValidMs: number;
    asOfTxMs: number;
    fromEntityId?: string;
    limit?: number;
  }): BitemporalEdgeRecord[] {
    const database = ensureDb();
    // Pushdown bitemporal SQL filter (arXiv:2607.26520) avoiding post-filter dilution.
    const conditions = [
      "(CASE WHEN valid_at = 0 THEN created_at ELSE valid_at END) <= ?",
      "(invalidated_at IS NULL OR invalidated_at > ?)",
      "created_at <= ?",
      "(expired_at IS NULL OR expired_at > ?)",
    ];
    const values: unknown[] = [params.asOfValidMs, params.asOfValidMs, params.asOfTxMs, params.asOfTxMs];
    if (params.fromEntityId !== undefined) {
      conditions.push("from_entity_id = ?");
      values.push(params.fromEntityId);
    }
    const limit = Math.max(1, Math.min(200, params.limit ?? 50));
    const rows = database
      .prepare(
        "SELECT " + EDGE_SELECT_COLUMNS + " FROM memory_edges WHERE " + conditions.join(" AND ") +
          " ORDER BY valid_at DESC, created_at DESC LIMIT ?",
      )
      .all(...values, limit) as BitemporalEdgeRow[];
    return rows.map(toBitemporalEdgeRecord);
  }

  function retractMissingWikiNodes(params: {
    projectId: string;
    presentRelPaths: readonly string[];
    nowMs?: number;
  }): RetractMissingWikiNodesResult {
    const nowMs = params.nowMs ?? Date.now();
    const database = ensureDb();
    const uniquePaths = [...new Set(params.presentRelPaths)];
    const retractedCount = database
      .transaction((): number => {
        if (uniquePaths.length === 0) {
          return Number(
            database
              .prepare(
                "UPDATE memory_wiki_nodes SET drift_status = 'superseded', needs_reverification = 1, " +
                  "invalidated_at = COALESCE(invalidated_at, ?), expired_at = COALESCE(expired_at, ?), " +
                  "retracted_at = COALESCE(retracted_at, ?) WHERE project_id = ? AND retracted_at IS NULL",
              )
              .run(nowMs, nowMs, nowMs, params.projectId).changes,
          );
        }
        const placeholders = uniquePaths.map(() => "?").join(", ");
        return Number(
          database
            .prepare(
              "UPDATE memory_wiki_nodes SET drift_status = 'superseded', needs_reverification = 1, " +
                "invalidated_at = COALESCE(invalidated_at, ?), expired_at = COALESCE(expired_at, ?), " +
                "retracted_at = COALESCE(retracted_at, ?) WHERE project_id = ? AND retracted_at IS NULL AND rel_path NOT IN (" +
                placeholders + ")",
            )
            .run(nowMs, nowMs, nowMs, params.projectId, ...uniquePaths).changes,
        );
      })
      .immediate();
    return { retractedCount };
  }

  function checkWikiNonRevival(params: {
    projectId: string;
    canonicalId: string;
    incomingContentSha256: string;
    incomingVersion: number;
    operatorReadmit?: boolean;
  }): CheckWikiNonRevivalResult {
    const database = ensureDb();
    const row = database
      .prepare(
        "SELECT retracted_at, content_sha256, provenance_json FROM memory_wiki_nodes WHERE project_id = ? AND canonical_id = ?",
      )
      .get(params.projectId, params.canonicalId) as
      | { retracted_at: number | null; content_sha256: string; provenance_json: string }
      | undefined;
    if (row === undefined) {
      return { decision: { admitted: true, reasonCode: "admitted_new" } };
    }
    let retractedVersion: number | null = null;
    try {
      const prov = JSON.parse(row.provenance_json) as { version?: unknown };
      if (typeof prov.version === "number") {
        retractedVersion = prov.version;
      }
    } catch {
      retractedVersion = null;
    }
    return {
      decision: evaluateNonRevivalAdmission({
        retractedAt: row.retracted_at,
        retractedContentSha256: row.content_sha256,
        retractedVersion,
        incomingContentSha256: params.incomingContentSha256,
        incomingVersion: params.incomingVersion,
        operatorReadmit: params.operatorReadmit,
      }),
    };
  }

  function recordDeadEnd(params: {
    episodeId: string;
    projectId: string;
    taskArchetype: string;
    failureSignature?: string | null;
    hypothesis: string;
    failureEvidencePtr: string;
    versionStamp?: Record<string, string>;
    validAt?: number;
    nowMs?: number;
  }): MemoryDeadEndRecord {
    const nowMs = params.nowMs ?? Date.now();
    const deadEndId = "dead_" + randomUUID();
    const database = ensureDb();
    return database
      .transaction((): MemoryDeadEndRecord => {
        database
          .prepare(
            "INSERT INTO memory_dead_ends (dead_end_id, episode_id, project_id, task_archetype, failure_signature, " +
              "hypothesis, failure_evidence_ptr, version_stamp_json, valid_at, invalidated_at, expired_at, superseded_by_skill_id, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
          )
          .run(
            deadEndId,
            params.episodeId,
            params.projectId,
            params.taskArchetype,
            params.failureSignature ?? null,
            params.hypothesis,
            params.failureEvidencePtr,
            JSON.stringify(params.versionStamp ?? {}),
            params.validAt ?? nowMs,
            nowMs,
          );
        database
          .prepare(
            "INSERT INTO memory_dead_ends_fts (dead_end_id, project_id, task_archetype, failure_signature, hypothesis) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            deadEndId,
            params.projectId,
            params.taskArchetype,
            params.failureSignature ?? "",
            params.hypothesis,
          );
        const row = database
          .prepare("SELECT * FROM memory_dead_ends WHERE dead_end_id = ?")
          .get(deadEndId) as DeadEndRow;
        return toDeadEndRecord(row);
      })
      .immediate();
  }

  function resolveDeadEndWithSkill(params: {
    deadEndId: string;
    skillId: string;
    invalidateAtMs?: number | null;
    nowMs?: number;
  }): boolean {
    const nowMs = params.nowMs ?? Date.now();
    const database = ensureDb();
    const changes = database
      .transaction((): number => {
        if (params.invalidateAtMs !== undefined && params.invalidateAtMs !== null) {
          return Number(
            database
              .prepare(
                "UPDATE memory_dead_ends SET superseded_by_skill_id = ?, invalidated_at = ?, expired_at = ? WHERE dead_end_id = ?",
              )
              .run(params.skillId, params.invalidateAtMs, nowMs, params.deadEndId).changes,
          );
        }
        return Number(
          database
            .prepare("UPDATE memory_dead_ends SET superseded_by_skill_id = ? WHERE dead_end_id = ?")
            .run(params.skillId, params.deadEndId).changes,
        );
      })
      .immediate();
    return changes > 0;
  }

  function searchActiveDeadEndsFts(params: {
    query?: string;
    projectId?: string;
    limit?: number;
  }): MemoryDeadEndRecord[] {
    const database = ensureDb();
    const limit = Math.max(1, Math.min(100, params.limit ?? 20));
    const ftsQuery = params.query !== undefined ? sanitizeFtsQuery(params.query) : "";
    const conditions = ["d.expired_at IS NULL", "d.invalidated_at IS NULL"];
    const values: unknown[] = [];
    if (params.projectId !== undefined) {
      conditions.push("d.project_id = ?");
      values.push(params.projectId);
    }

    if (ftsQuery.length > 0) {
      const rows = database
        .prepare(
          "SELECT d.* FROM memory_dead_ends d INNER JOIN memory_dead_ends_fts f ON f.dead_end_id = d.dead_end_id " +
            "WHERE memory_dead_ends_fts MATCH ? AND " + conditions.join(" AND ") +
            " ORDER BY bm25(memory_dead_ends_fts), d.created_at DESC LIMIT ?",
        )
        .all(ftsQuery, ...values, limit) as DeadEndRow[];
      return rows.map(toDeadEndRecord);
    }

    const rows = database
      .prepare(
        "SELECT d.* FROM memory_dead_ends d WHERE " + conditions.join(" AND ") +
          " ORDER BY d.created_at DESC LIMIT ?",
      )
      .all(...values, limit) as DeadEndRow[];
    return rows.map(toDeadEndRecord);
  }

  return {
    migrate,
    recordBitemporalEdge,
    listActiveEdges,
    queryEdgesAsOf,
    retractMissingWikiNodes,
    checkWikiNonRevival,
    recordDeadEnd,
    resolveDeadEndWithSkill,
    searchActiveDeadEndsFts,
  };
}
