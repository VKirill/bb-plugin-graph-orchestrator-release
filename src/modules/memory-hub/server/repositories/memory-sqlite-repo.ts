import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import type {
  MemoryDeadEndItem,
  MemoryEntityKind,
  MemoryEntityRecord,
  MemoryEpisodeInput,
  MemoryEpisodeOutcome,
  MemoryEpisodeRecord,
  WikiDriftStatus,
  WikiNodeRecord,
} from "@/src/contracts/memory-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import {
  evaluateNonRevivalAdmission,
  isWikiPageTooOld,
  normalizeEntityAlias,
  resolveCanonicalEntity,
  type CanonicalEntityRecord,
  type EntityResolutionDecision,
} from "@/src/modules/memory-hub";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { redactForOutside } from "@/src/shared/redaction";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

// Append-only SQLite DDL for the federated memory hub. Concatenated after the
// core-bridge registry (index 0) and M1 DAG statements (indexes 1..13), these
// seven statements occupy shared _bb_migrations indexes 14..20. Never reorder
// or edit shipped statements: the host records each statement hash and rejects
// changed or reused indexes.
export const MEMORY_HUB_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS memory_entities (entity_id TEXT PRIMARY KEY, entity_kind TEXT NOT NULL, canonical_name TEXT NOT NULL, project_id TEXT, metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memory_entity_aliases (alias_norm TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, raw_alias TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (entity_kind, alias_norm))",
  "CREATE TABLE IF NOT EXISTS memory_edges (edge_id TEXT PRIMARY KEY, from_entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, to_entity_id TEXT NOT NULL REFERENCES memory_entities(entity_id) ON DELETE CASCADE, relation_kind TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0, source_run_id TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memory_episodes (episode_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, route_kind TEXT NOT NULL, outcome TEXT NOT NULL, task_archetype TEXT NOT NULL, stack_tags_json TEXT NOT NULL, failure_signature TEXT, summary TEXT NOT NULL, dead_ends_json TEXT NOT NULL, raw_trace_ptr TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS memory_episodes_fts USING fts5(episode_id UNINDEXED, project_id, task_archetype, stack_tags, failure_signature, summary, dead_ends)",
  "CREATE TABLE IF NOT EXISTS memory_wiki_nodes (project_id TEXT NOT NULL, canonical_id TEXT NOT NULL, rel_path TEXT NOT NULL, title TEXT NOT NULL, entity_type TEXT NOT NULL, scope_paths_json TEXT NOT NULL, supersedes TEXT, provenance_json TEXT NOT NULL, drift_status TEXT NOT NULL, needs_reverification INTEGER NOT NULL, body_markdown TEXT NOT NULL, content_sha256 TEXT NOT NULL, synced_at INTEGER NOT NULL, PRIMARY KEY (project_id, canonical_id))",
  "CREATE INDEX IF NOT EXISTS idx_memory_episodes_project_created ON memory_episodes (project_id, created_at DESC)",
];

const PROJECT_USES_TECH_STACK_RELATION = "project_uses_tech_stack";
const PROJECT_HAS_TASK_ARCHETYPE_RELATION = "project_has_task_archetype";
const TASK_ARCHETYPE_HAS_FAILURE_SIGNATURE_RELATION = "task_archetype_has_failure_signature";
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_ENTITY_LIMIT = 100;
export const WIKI_HIST_MARKER = "\u001fhist:";
const WIKI_HIST_LIKE_PATTERN = "%" + WIKI_HIST_MARKER + "%";
const ASCII_CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f]/;

export interface MemorySqliteRepoOptions {
  logger?: StructuredLogger;
  nowFn?: () => number;
}

export interface UpsertEntityWithAliasesInput {
  kind: MemoryEntityKind;
  rawName: string;
  aliases?: readonly string[];
  projectId?: string | null;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export type RecordEpisodeAndGraphEdgesInput = MemoryEpisodeInput;

export interface RecordEpisodeAndGraphEdgesResult {
  episode: MemoryEpisodeRecord;
  edgeCount: number;
}

export interface SearchEpisodesFtsParams {
  query?: string;
  projectId?: string;
  /** Runs of other sections of the project. */
  notFromRuns?: readonly string[];
  outcome?: MemoryEpisodeOutcome;
  /** An episode with any of them. */
  stackTags?: readonly string[];
  asOfValidMs?: number;
  asOfTxMs?: number;
  includeExpired?: boolean;
  /** Counts episodes that fit every condition here, so nobody has to sort out afterwards. */
  limit?: number;
}

export interface SearchEpisodesFtsResult {
  episodes: MemoryEpisodeRecord[];
  ftsRanks: Map<string, number>;
}

export interface ListEntitiesParams {
  kind?: MemoryEntityKind;
  projectId?: string;
  query?: string;
  asOfValidMs?: number;
  asOfTxMs?: number;
  includeExpired?: boolean;
  limit?: number;
}

export interface UpsertWikiNodesSnapshotParams {
  projectId: string;
  pages: readonly WikiNodeRecord[];
  removeMissingPaths: boolean;
  syncedAt?: number;
}

export interface UpsertWikiNodesSnapshotResult {
  upsertedCount: number;
  removedCount: number;
  supersededCount: number;
  admittedPages: WikiNodeRecord[];
  blockedRevivalCount: number;
}

export interface ListWikiNodesParams {
  projectId?: string;
  freshOnly?: boolean;
  includeStale?: boolean;
  includeExpired?: boolean;
  asOfValidMs?: number;
  asOfTxMs?: number;
  nowMs?: number;
}

export interface ListExpiredOrRetractedWikiNodeIdsParams {
  projectId?: string;
}

export interface ListActiveDeadEndsParams {
  projectId?: string;
  /** Runs of other sections of the project. A dead end that leads to no run stays readable. */
  notFromRuns?: readonly string[];
  query?: string;
  asOfValidMs?: number;
  asOfTxMs?: number;
  includeExpired?: boolean;
  limit?: number;
}

export interface MemorySqliteRepo {
  migrate(): void;
  upsertEntityWithAliases(input: UpsertEntityWithAliasesInput): MemoryEntityRecord;
  recordEpisodeAndGraphEdges(input: RecordEpisodeAndGraphEdgesInput): RecordEpisodeAndGraphEdgesResult;
  searchEpisodesFts(params?: SearchEpisodesFtsParams): SearchEpisodesFtsResult;
  listEntities(params?: ListEntitiesParams): MemoryEntityRecord[];
  upsertWikiNodesSnapshot(params: UpsertWikiNodesSnapshotParams): UpsertWikiNodesSnapshotResult;
  listWikiNodes(params: ListWikiNodesParams): WikiNodeRecord[];
  listExpiredOrRetractedWikiNodeIds(params?: ListExpiredOrRetractedWikiNodeIdsParams): string[];
  listActiveDeadEnds(params?: ListActiveDeadEndsParams): MemoryDeadEndItem[];
}

interface MemoryEntityRow {
  entity_id: string;
  entity_kind: string;
  canonical_name: string;
  project_id: string | null;
  metadata_json: string;
  created_at: number;
  updated_at: number;
}

interface MemoryEntityAliasJoinRow extends MemoryEntityRow {
  alias_norm: string;
  raw_alias: string;
}

interface MemoryEpisodeRow {
  episode_id: string;
  project_id: string;
  run_id: string;
  route_kind: string;
  outcome: string;
  task_archetype: string;
  stack_tags_json: string;
  failure_signature: string | null;
  summary: string;
  dead_ends_json: string;
  raw_trace_ptr: string;
  created_at: number;
}

interface MemoryEpisodeFtsRow extends MemoryEpisodeRow {
  fts_rank: number;
}

interface MemoryWikiNodeRow {
  project_id: string;
  canonical_id: string;
  rel_path: string;
  title: string;
  entity_type: string;
  scope_paths_json: string;
  supersedes: string | null;
  provenance_json: string;
  drift_status: string;
  needs_reverification: number;
  body_markdown: string;
  content_sha256: string;
  synced_at: number;
}

interface MemoryWikiNodeStoredRow extends MemoryWikiNodeRow {
  valid_at: number;
  invalidated_at: number | null;
  expired_at: number | null;
  retracted_at: number | null;
  invalidation_version_stamp: string | null;
}

interface MemoryDeadEndRow {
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

interface WikiNodeBitemporalCapabilities {
  validAt: boolean;
  invalidatedAt: boolean;
  expiredAt: boolean;
  retractedAt: boolean;
  invalidationVersionStamp: boolean;
}

interface AliasInput {
  aliasNorm: string;
  rawAlias: string;
}

interface EntityUpsertInTransactionResult {
  record: MemoryEntityRecord;
  decision: EntityResolutionDecision;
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

function parseStringArray(value: string | null): string[] {
  if (value === null) {
    return [];
  }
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

function parseMetadata(value: string | null): Record<string, unknown> {
  if (value === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function parseStringRecord(value: string | null): Record<string, string> {
  if (value === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const output: Record<string, string> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (typeof entry === "string") {
        output[key] = entry;
      }
    }
    return output;
  } catch {
    return {};
  }
}

function toEntityRecord(row: MemoryEntityRow): MemoryEntityRecord {
  return {
    entityId: row.entity_id,
    entityKind: row.entity_kind as MemoryEntityKind,
    canonicalName: row.canonical_name,
    projectId: row.project_id,
    metadata: parseMetadata(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toEpisodeRecord(row: MemoryEpisodeRow): MemoryEpisodeRecord {
  return {
    episodeId: row.episode_id,
    projectId: row.project_id,
    runId: row.run_id,
    routeKind: row.route_kind as MemoryEpisodeRecord["routeKind"],
    outcome: row.outcome as MemoryEpisodeOutcome,
    stackTags: parseStringArray(row.stack_tags_json),
    taskArchetype: row.task_archetype,
    failureSignature: row.failure_signature,
    summary: row.summary,
    deadEnds: parseStringArray(row.dead_ends_json),
    rawTracePtr: row.raw_trace_ptr,
    createdAt: row.created_at,
  };
}

function toWikiNodeRecord(row: MemoryWikiNodeRow & { expired_at?: number | null }): WikiNodeRecord {
  return {
    projectId: row.project_id,
    canonicalId: stripWikiHistoryMarker(row.canonical_id),
    relPath: row.rel_path,
    title: row.title,
    entityType: row.entity_type as WikiNodeRecord["entityType"],
    scopePaths: parseStringArray(row.scope_paths_json),
    supersedes: row.supersedes,
    provenance: JSON.parse(row.provenance_json) as WikiNodeRecord["provenance"],
    driftStatus: row.drift_status as WikiDriftStatus,
    needsReverification: row.needs_reverification === 1,
    bodyMarkdown: row.body_markdown,
    contentSha256: row.content_sha256,
    syncedAt: row.synced_at,
  };
}

function toDeadEndItem(row: MemoryDeadEndRow): MemoryDeadEndItem {
  return {
    deadEndId: row.dead_end_id,
    episodeId: row.episode_id,
    projectId: row.project_id,
    taskArchetype: row.task_archetype,
    failureSignature: row.failure_signature,
    hypothesis: row.hypothesis,
    failureEvidencePtr: row.failure_evidence_ptr,
    versionStamp: parseStringRecord(row.version_stamp_json),
    validAt: row.valid_at,
    invalidatedAt: row.invalidated_at,
    expiredAt: row.expired_at,
    supersededBySkillId: row.superseded_by_skill_id,
    createdAt: row.created_at,
  };
}

interface TableBitemporalCapabilities {
  validAt: boolean;
  invalidatedAt: boolean;
  expiredAt: boolean;
}

interface SqliteSchemaCacheEntry {
  schemaVersion: number;
  tableExists: Map<string, boolean>;
  tableColumns: Map<string, ReadonlySet<string>>;
  wikiCapabilities?: WikiNodeBitemporalCapabilities;
  tableBitemporalCapabilities: Map<string, TableBitemporalCapabilities>;
}

const SQLITE_SCHEMA_CACHE = new WeakMap<Database.Database, SqliteSchemaCacheEntry>();

function sqliteSchemaVersion(database: Database.Database): number {
  const row = database.prepare("PRAGMA schema_version").get() as { schema_version?: number } | undefined;
  return typeof row?.schema_version === "number" ? row.schema_version : 0;
}

function sqliteSchemaCacheEntry(database: Database.Database): SqliteSchemaCacheEntry {
  const schemaVersion = sqliteSchemaVersion(database);
  const existing = SQLITE_SCHEMA_CACHE.get(database);
  if (existing !== undefined && existing.schemaVersion === schemaVersion) {
    return existing;
  }
  const created: SqliteSchemaCacheEntry = {
    schemaVersion,
    tableExists: new Map(),
    tableColumns: new Map(),
    tableBitemporalCapabilities: new Map(),
  };
  SQLITE_SCHEMA_CACHE.set(database, created);
  return created;
}

function invalidateSqliteSchemaCache(database: Database.Database): void {
  SQLITE_SCHEMA_CACHE.delete(database);
}

function sqliteTableExists(database: Database.Database, tableName: string): boolean {
  const cache = sqliteSchemaCacheEntry(database);
  const cached = cache.tableExists.get(tableName);
  if (cached !== undefined) {
    return cached;
  }
  const exists = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) !== undefined;
  cache.tableExists.set(tableName, exists);
  return exists;
}

function sqliteTableColumns(database: Database.Database, tableName: string): ReadonlySet<string> {
  const cache = sqliteSchemaCacheEntry(database);
  const cached = cache.tableColumns.get(tableName);
  if (cached !== undefined) {
    return cached;
  }
  const rows = database.prepare("PRAGMA table_info(" + tableName + ")").all() as Array<{ name: string }>;
  const columns = new Set(rows.map((row) => row.name));
  cache.tableColumns.set(tableName, columns);
  return columns;
}

function inspectWikiNodeBitemporalCapabilities(database: Database.Database): WikiNodeBitemporalCapabilities {
  const cache = sqliteSchemaCacheEntry(database);
  if (cache.wikiCapabilities !== undefined) {
    return cache.wikiCapabilities;
  }
  const names = sqliteTableColumns(database, "memory_wiki_nodes");
  const capabilities = {
    validAt: names.has("valid_at"),
    invalidatedAt: names.has("invalidated_at"),
    expiredAt: names.has("expired_at"),
    retractedAt: names.has("retracted_at"),
    invalidationVersionStamp: names.has("invalidation_version_stamp"),
  };
  cache.wikiCapabilities = capabilities;
  return capabilities;
}

function inspectTableBitemporalCapabilities(
  database: Database.Database,
  tableName: string,
): TableBitemporalCapabilities {
  const cache = sqliteSchemaCacheEntry(database);
  const cached = cache.tableBitemporalCapabilities.get(tableName);
  if (cached !== undefined) {
    return cached;
  }
  if (!sqliteTableExists(database, tableName)) {
    const missing = { validAt: false, invalidatedAt: false, expiredAt: false };
    cache.tableBitemporalCapabilities.set(tableName, missing);
    return missing;
  }
  const names = sqliteTableColumns(database, tableName);
  const capabilities = {
    validAt: names.has("valid_at"),
    invalidatedAt: names.has("invalidated_at"),
    expiredAt: names.has("expired_at"),
  };
  cache.tableBitemporalCapabilities.set(tableName, capabilities);
  return capabilities;
}

function appendTableBitemporalFilters(
  conditions: string[],
  queryParams: unknown[],
  input: { asOfValidMs?: number; asOfTxMs?: number; includeExpired?: boolean },
  capabilities: TableBitemporalCapabilities,
  alias: string,
): void {
  const explicitValid = input.asOfValidMs !== undefined;
  const explicitTx = input.asOfTxMs !== undefined;
  const explicitTemporal = explicitValid || explicitTx;
  const applyActiveFilters = !explicitTemporal && input.includeExpired !== true;

  if (explicitValid) {
    if (capabilities.validAt) {
      conditions.push(
        "(CASE WHEN " + alias + ".valid_at = 0 THEN " + alias + ".created_at ELSE " + alias + ".valid_at END) <= ?",
      );
      queryParams.push(input.asOfValidMs);
    }
    if (capabilities.invalidatedAt) {
      conditions.push("(" + alias + ".invalidated_at IS NULL OR " + alias + ".invalidated_at > ?)");
      queryParams.push(input.asOfValidMs);
    }
  } else if (applyActiveFilters && capabilities.invalidatedAt) {
    conditions.push(alias + ".invalidated_at IS NULL");
  }

  if (explicitTx) {
    conditions.push(alias + ".created_at <= ?");
    queryParams.push(input.asOfTxMs);
    if (capabilities.expiredAt) {
      conditions.push("(" + alias + ".expired_at IS NULL OR " + alias + ".expired_at > ?)");
      queryParams.push(input.asOfTxMs);
    }
  } else if (applyActiveFilters && capabilities.expiredAt) {
    conditions.push(alias + ".expired_at IS NULL");
  }
}

function hasWikiNodeTombstones(capabilities: WikiNodeBitemporalCapabilities): boolean {
  return capabilities.expiredAt && capabilities.retractedAt;
}

function stripWikiHistoryMarker(canonicalId: string): string {
  const markerIndex = canonicalId.indexOf(WIKI_HIST_MARKER);
  if (markerIndex !== -1) {
    return canonicalId.slice(0, markerIndex);
  }
  return canonicalId;
}

function appendWikiInternalHistoryExclusion(
  conditions: string[],
  queryParams: unknown[],
): void {
  conditions.push("canonical_id NOT LIKE ?");
  queryParams.push(WIKI_HIST_LIKE_PATTERN);
}

function isSameWikiPageVersion(existing: MemoryWikiNodeStoredRow, page: WikiNodeRecord): boolean {
  return existing.content_sha256 === page.contentSha256 &&
    existing.rel_path === page.relPath &&
    existing.title === page.title &&
    existing.drift_status === page.driftStatus &&
    existing.body_markdown === page.bodyMarkdown &&
    existing.supersedes === page.supersedes &&
    existing.provenance_json === JSON.stringify(page.provenance);
}

function wikiNodeTemporalSelectSql(capabilities: WikiNodeBitemporalCapabilities): string {
  return [
    capabilities.validAt ? "valid_at" : "0 AS valid_at",
    capabilities.invalidatedAt ? "invalidated_at" : "NULL AS invalidated_at",
    capabilities.expiredAt ? "expired_at" : "NULL AS expired_at",
    capabilities.retractedAt ? "retracted_at" : "NULL AS retracted_at",
    capabilities.invalidationVersionStamp ? "invalidation_version_stamp" : "NULL AS invalidation_version_stamp",
  ].join(", ");
}

function wikiNodeTemporalColumns(capabilities: WikiNodeBitemporalCapabilities): string[] {
  const columns: string[] = [];
  if (capabilities.validAt) {
    columns.push("valid_at");
  }
  if (capabilities.invalidatedAt) {
    columns.push("invalidated_at");
  }
  if (capabilities.expiredAt) {
    columns.push("expired_at");
  }
  if (capabilities.retractedAt) {
    columns.push("retracted_at");
  }
  if (capabilities.invalidationVersionStamp) {
    columns.push("invalidation_version_stamp");
  }
  return columns;
}

function wikiNodeTemporalValues(
  capabilities: WikiNodeBitemporalCapabilities,
  temporal: {
    validAt: number;
    invalidatedAt: number | null;
    expiredAt: number | null;
    retractedAt: number | null;
    invalidationVersionStamp: string | null;
  },
): unknown[] {
  const values: unknown[] = [];
  if (capabilities.validAt) {
    values.push(temporal.validAt);
  }
  if (capabilities.invalidatedAt) {
    values.push(temporal.invalidatedAt);
  }
  if (capabilities.expiredAt) {
    values.push(temporal.expiredAt);
  }
  if (capabilities.retractedAt) {
    values.push(temporal.retractedAt);
  }
  if (capabilities.invalidationVersionStamp) {
    values.push(temporal.invalidationVersionStamp);
  }
  return values;
}

function wikiPathIdPairKey(relPath: string, canonicalId: string): string {
  return relPath + "\u0000" + canonicalId;
}

function readWikiNodeProvenanceVersion(provenanceJson: string): number | null {
  try {
    const parsed: unknown = JSON.parse(provenanceJson);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const version = (parsed as { version?: unknown }).version;
      return typeof version === "number" && Number.isFinite(version) ? version : null;
    }
  } catch {
    return null;
  }
  return null;
}

function deterministicDeadEndId(episodeId: string, index: number): string {
  return episodeId + ":" + String(index);
}

function normalizedAliasInputs(rawName: string, aliases: readonly string[] | undefined): AliasInput[] {
  const seen = new Set<string>();
  const output: AliasInput[] = [];
  const add = (rawAlias: string): void => {
    const aliasNorm = normalizeEntityAlias(rawAlias);
    if (aliasNorm !== "" && !seen.has(aliasNorm)) {
      seen.add(aliasNorm);
      output.push({ aliasNorm, rawAlias });
    }
  };
  add(rawName);
  for (const alias of aliases ?? []) {
    add(alias);
  }
  return output;
}

function normalizeLimit(rawLimit: number | undefined, defaultLimit: number): number {
  const limit = rawLimit ?? defaultLimit;
  if (!Number.isFinite(limit) || limit <= 0) {
    return 0;
  }
  return Math.floor(limit);
}

export function sanitizeFts5Query(raw: string): string | null {
  const tokens = raw.match(/[A-Za-z0-9_\u0400-\u04FF-]+/g) ?? [];
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => "\"" + token + "\"*").join(" OR ");
}

function loadExistingEntitiesByAliasNorm(
  database: Database.Database,
  kind: MemoryEntityKind,
): Map<string, CanonicalEntityRecord> {
  const rows = database
    .prepare(
      "SELECT a.alias_norm, a.raw_alias, e.entity_id, e.entity_kind, e.canonical_name, e.project_id, " +
        "e.metadata_json, e.created_at, e.updated_at " +
        "FROM memory_entity_aliases a " +
        "JOIN memory_entities e ON e.entity_id = a.entity_id " +
        "WHERE a.entity_kind = ? AND e.entity_kind = ?",
    )
    .all(kind, kind) as MemoryEntityAliasJoinRow[];
  const output = new Map<string, CanonicalEntityRecord>();
  for (const row of rows) {
    output.set(row.alias_norm, toEntityRecord(row));
  }
  return output;
}

function readEntityById(database: Database.Database, entityId: string): MemoryEntityRecord | null {
  const row = database
    .prepare(
      "SELECT entity_id, entity_kind, canonical_name, project_id, metadata_json, created_at, updated_at " +
        "FROM memory_entities WHERE entity_id = ?",
    )
    .get(entityId) as MemoryEntityRow | undefined;
  return row === undefined ? null : toEntityRecord(row);
}

function upsertEntityInTransaction(
  database: Database.Database,
  input: UpsertEntityWithAliasesInput,
  nowMs: number,
): EntityUpsertInTransactionResult {
  const existingByAliasNorm = loadExistingEntitiesByAliasNorm(database, input.kind);
  const decision = resolveCanonicalEntity({
    kind: input.kind,
    rawName: input.rawName,
    aliases: input.aliases,
    existingByAliasNorm,
  });
  const aliasInputs = normalizedAliasInputs(input.rawName, input.aliases);
  const rawAliasByNorm = new Map(aliasInputs.map((entry) => [entry.aliasNorm, entry.rawAlias]));

  if (decision.action === "create_new") {
    database
      .prepare(
        "INSERT INTO memory_entities (entity_id, entity_kind, canonical_name, project_id, metadata_json, " +
          "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        decision.entityId,
        input.kind,
        decision.canonicalName,
        input.projectId ?? null,
        JSON.stringify(input.metadata ?? {}),
        nowMs,
        nowMs,
      );
  } else {
    const existing = readEntityById(database, decision.entityId);
    if (existing === null) {
      throw new Error("Memory entity alias points at missing entity: " + decision.entityId);
    }
    const nextProjectId = input.projectId === undefined ? existing.projectId : input.projectId;
    const nextMetadata = input.metadata === undefined ? existing.metadata : input.metadata;
    database
      .prepare(
        "UPDATE memory_entities SET project_id = ?, metadata_json = ?, updated_at = ? WHERE entity_id = ?",
      )
      .run(nextProjectId, JSON.stringify(nextMetadata), nowMs, decision.entityId);
  }

  const insertAlias = database.prepare(
    "INSERT INTO memory_entity_aliases (alias_norm, entity_kind, entity_id, raw_alias, created_at) " +
      "VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(entity_kind, alias_norm) DO UPDATE SET " +
      "entity_id = excluded.entity_id, raw_alias = excluded.raw_alias",
  );
  for (const aliasNorm of decision.newAliasNorms) {
    insertAlias.run(aliasNorm, input.kind, decision.entityId, rawAliasByNorm.get(aliasNorm) ?? aliasNorm, nowMs);
  }

  const record = readEntityById(database, decision.entityId);
  if (record === null) {
    throw new Error("Memory entity disappeared inside transaction: " + decision.entityId);
  }
  return { record, decision };
}

function deterministicEdgeId(fromEntityId: string, toEntityId: string, relationKind: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([fromEntityId, toEntityId, relationKind]))
    .digest("hex");
  return "edge_" + digest.slice(0, 24);
}

function ensureGraphEdgeInTransaction(
  database: Database.Database,
  input: {
    fromEntityId: string;
    toEntityId: string;
    relationKind: string;
    sourceRunId: string;
    nowMs: number;
  },
): void {
  const edgeId = deterministicEdgeId(input.fromEntityId, input.toEntityId, input.relationKind);
  database
    .prepare(
      "INSERT INTO memory_edges (edge_id, from_entity_id, to_entity_id, relation_kind, weight, source_run_id, created_at) " +
        "VALUES (?, ?, ?, ?, 1.0, ?, ?) " +
        "ON CONFLICT(edge_id) DO UPDATE SET source_run_id = excluded.source_run_id",
    )
    .run(edgeId, input.fromEntityId, input.toEntityId, input.relationKind, input.sourceRunId, input.nowMs);
}

function addGraphEdgeKey(
  edgeKeys: Set<string>,
  fromEntityId: string,
  toEntityId: string,
  relationKind: string,
): boolean {
  const key = fromEntityId + "\u0000" + toEntityId + "\u0000" + relationKind;
  if (edgeKeys.has(key)) {
    return false;
  }
  edgeKeys.add(key);
  return true;
}

function normalizedTags(tags: readonly string[]): string[] {
  return tags.map(normalizeEntityAlias).filter((tag) => tag !== "");
}

/** Takes the first rows that carry one of the tags. Tags are compared in their normal form, which SQL does not know. */
function takeEpisodes<Row extends MemoryEpisodeRow>(
  rows: Iterable<Row>,
  stackTags: readonly string[],
  limit: number,
): Array<{ row: Row; episode: MemoryEpisodeRecord }> {
  const wanted = new Set(normalizedTags(stackTags));
  const taken: Array<{ row: Row; episode: MemoryEpisodeRecord }> = [];
  for (const row of rows) {
    const episode = toEpisodeRecord(row);
    if (wanted.size > 0 && !normalizedTags(episode.stackTags).some((tag) => wanted.has(tag))) continue;
    taken.push({ row, episode });
    if (taken.length >= limit) break;
  }
  return taken;
}

function appendEpisodeSearchFilters(
  conditions: string[],
  params: unknown[],
  input: Pick<SearchEpisodesFtsParams, "projectId" | "notFromRuns" | "outcome">,
): void {
  if (input.projectId !== undefined) {
    conditions.push("e.project_id = ?");
    params.push(input.projectId);
  }
  if (input.notFromRuns !== undefined) {
    conditions.push("e.run_id NOT IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(input.notFromRuns));
  }
  if (input.outcome !== undefined) {
    conditions.push("e.outcome = ?");
    params.push(input.outcome);
  }
}

const EPISODE_SELECT_COLUMNS =
  "e.episode_id, e.project_id, e.run_id, e.route_kind, e.outcome, e.task_archetype, " +
  "e.stack_tags_json, e.failure_signature, e.summary, e.dead_ends_json, e.raw_trace_ptr, e.created_at";

// Authoritative server SQLite memory repository. Entity resolution, episode
// graph writes, and wiki snapshots run inside synchronous IMMEDIATE
// transactions with zero host or network I/O in the transaction body.
export function createMemorySqliteRepo(bb: BbPluginApi, options?: MemorySqliteRepoOptions): MemorySqliteRepo {
  const logger = options?.logger ?? createLogger("MemorySqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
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
      ];
      invalidateSqliteSchemaCache(target);
      bb.storage.migrate(target, statements);
      invalidateSqliteSchemaCache(target);
      logger.info("migrate", "Memory hub SQLite migrations applied", {
        statementCount: statements.length,
        memoryStatementCount: MEMORY_HUB_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logger.error("error", "Failed to migrate memory hub SQLite schema", sqliteErrorContext(error));
      throw error;
    }
  }

  function upsertEntityWithAliases(input: UpsertEntityWithAliasesInput): MemoryEntityRecord {
    try {
      const database = ensureDb();
      const nowMs = input.nowMs ?? Date.now();
      const result = database
        .transaction((): EntityUpsertInTransactionResult => upsertEntityInTransaction(database, input, nowMs))
        .immediate();
      logger.debug("upsertEntityWithAliases", "Memory entity upserted", {
        entityKind: input.kind,
        entityKey: input.kind + ":" + normalizeEntityAlias(input.rawName),
        action: result.decision.action,
        entityId: result.record.entityId,
      });
      return result.record;
    } catch (error) {
      logger.error("error", "Failed to upsert memory entity", {
        ...sqliteErrorContext(error),
        entityKind: input.kind,
      });
      throw error;
    }
  }

  function recordEpisodeAndGraphEdges(input: RecordEpisodeAndGraphEdgesInput): RecordEpisodeAndGraphEdgesResult {
    try {
      const database = ensureDb();
      const episodeId = input.episodeId ?? "ep_" + randomUUID();
      const createdAt = input.createdAt ?? Date.now();
      const result = database
        .transaction((): RecordEpisodeAndGraphEdgesResult => {
          // Warnings and the search index are made from an episode once. One that could change would leave them behind.
          if (database.prepare("SELECT 1 FROM memory_episodes WHERE episode_id = ?").get(episodeId) !== undefined) {
            throw new Error("Memory episode is already recorded and is not changed afterwards: " + episodeId);
          }
          database
            .prepare(
              "INSERT INTO memory_episodes (episode_id, project_id, run_id, route_kind, outcome, task_archetype, " +
                "stack_tags_json, failure_signature, summary, dead_ends_json, raw_trace_ptr, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              episodeId,
              input.projectId,
              input.runId,
              input.routeKind,
              input.outcome,
              input.taskArchetype,
              JSON.stringify([...input.stackTags]),
              input.failureSignature,
              input.summary,
              JSON.stringify([...input.deadEnds]),
              input.rawTracePtr,
              createdAt,
            );
          database
            .prepare(
              "INSERT INTO memory_episodes_fts (episode_id, project_id, task_archetype, stack_tags, " +
                "failure_signature, summary, dead_ends) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              episodeId,
              input.projectId,
              input.taskArchetype,
              input.stackTags.join(" "),
              input.failureSignature ?? "",
              input.summary,
              input.deadEnds.join(" "),
            );

          if (input.deadEnds.length > 0 && sqliteTableExists(database, "memory_dead_ends")) {
            const deadEndsFtsExists = sqliteTableExists(database, "memory_dead_ends_fts");
            const insertDeadEnd = database.prepare(
              "INSERT OR IGNORE INTO memory_dead_ends (dead_end_id, episode_id, project_id, task_archetype, " +
                "failure_signature, hypothesis, failure_evidence_ptr, version_stamp_json, valid_at, " +
                "invalidated_at, expired_at, superseded_by_skill_id, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
            );
            const insertDeadEndFts = deadEndsFtsExists
              ? database.prepare(
                "INSERT INTO memory_dead_ends_fts (dead_end_id, project_id, task_archetype, failure_signature, hypothesis) " +
                  "VALUES (?, ?, ?, ?, ?)",
              )
              : null;
            const readDeadEndFts = deadEndsFtsExists
              ? database.prepare(
                "SELECT rowid FROM memory_dead_ends_fts WHERE dead_end_id = ? LIMIT 1",
              )
              : null;
            input.deadEnds.forEach((hypothesis, index) => {
              const deadEndId = deterministicDeadEndId(episodeId, index);
              const inserted = insertDeadEnd.run(
                deadEndId,
                episodeId,
                input.projectId,
                input.taskArchetype,
                input.failureSignature,
                hypothesis,
                input.sourceRunId ?? episodeId,
                JSON.stringify({
                  projectId: input.projectId,
                  stackTags: input.stackTags.join(","),
                }),
                createdAt,
                createdAt,
              ).changes > 0;
              if (inserted && insertDeadEndFts !== null && readDeadEndFts?.get(deadEndId) === undefined) {
                insertDeadEndFts.run(
                  deadEndId,
                  input.projectId,
                  input.taskArchetype,
                  input.failureSignature ?? "",
                  hypothesis,
                );
              }
            });
          }

          const projectEntity = upsertEntityInTransaction(database, {
            kind: "project",
            rawName: input.projectId,
            projectId: input.projectId,
            nowMs: createdAt,
          }, createdAt).record;
          const taskArchetypeEntity = upsertEntityInTransaction(database, {
            kind: "task_archetype",
            rawName: input.taskArchetype,
            nowMs: createdAt,
          }, createdAt).record;
          const edgeKeys = new Set<string>();
          let edgeCount = 0;
          const ensureEdge = (fromEntityId: string, toEntityId: string, relationKind: string): void => {
            if (!addGraphEdgeKey(edgeKeys, fromEntityId, toEntityId, relationKind)) {
              return;
            }
            ensureGraphEdgeInTransaction(database, {
              fromEntityId,
              toEntityId,
              relationKind,
              sourceRunId: input.runId,
              nowMs: createdAt,
            });
            edgeCount += 1;
          };

          const seenTechEntityIds = new Set<string>();
          for (const stackTag of input.stackTags) {
            const techEntity = upsertEntityInTransaction(database, {
              kind: "tech_stack",
              rawName: stackTag,
              nowMs: createdAt,
            }, createdAt).record;
            if (seenTechEntityIds.has(techEntity.entityId)) {
              continue;
            }
            seenTechEntityIds.add(techEntity.entityId);
            ensureEdge(projectEntity.entityId, techEntity.entityId, PROJECT_USES_TECH_STACK_RELATION);
          }
          ensureEdge(projectEntity.entityId, taskArchetypeEntity.entityId, PROJECT_HAS_TASK_ARCHETYPE_RELATION);

          if (input.failureSignature !== null) {
            const failureEntity = upsertEntityInTransaction(database, {
              kind: "failure_signature",
              rawName: input.failureSignature,
              nowMs: createdAt,
            }, createdAt).record;
            ensureEdge(
              taskArchetypeEntity.entityId,
              failureEntity.entityId,
              TASK_ARCHETYPE_HAS_FAILURE_SIGNATURE_RELATION,
            );
          }

          return {
            episode: {
              episodeId,
              projectId: input.projectId,
              runId: input.runId,
              routeKind: input.routeKind,
              outcome: input.outcome,
              stackTags: [...input.stackTags],
              taskArchetype: input.taskArchetype,
              failureSignature: input.failureSignature,
              summary: input.summary,
              deadEnds: [...input.deadEnds],
              rawTracePtr: input.rawTracePtr,
              createdAt,
            },
            edgeCount,
          };
        })
        .immediate();
      logger.debug("recordEpisodeAndGraphEdges", "Memory episode and graph edges recorded", {
        episodeId: result.episode.episodeId,
        projectId: result.episode.projectId,
        edgeCount: result.edgeCount,
      });
      return result;
    } catch (error) {
      logger.error("error", "Failed to record memory episode", {
        ...sqliteErrorContext(error),
        projectId: input.projectId,
        runId: input.runId,
      });
      throw error;
    }
  }

  function searchEpisodesFts(params: SearchEpisodesFtsParams = {}): SearchEpisodesFtsResult {
    try {
      const database = ensureDb();
      const limit = normalizeLimit(params.limit, DEFAULT_SEARCH_LIMIT);
      if (limit === 0) {
        return { episodes: [], ftsRanks: new Map() };
      }
      const ftsQuery = sanitizeFts5Query(params.query ?? "");
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      appendEpisodeSearchFilters(conditions, queryParams, params);
      appendTableBitemporalFilters(
        conditions,
        queryParams,
        params,
        inspectTableBitemporalCapabilities(database, "memory_episodes"),
        "e",
      );
      const whereSuffix = conditions.length > 0 ? " AND " + conditions.join(" AND ") : "";

      if (ftsQuery !== null) {
        const rows = database
          .prepare(
            "SELECT " + EPISODE_SELECT_COLUMNS + ", bm25(memory_episodes_fts) AS fts_rank " +
              "FROM memory_episodes_fts " +
              "JOIN memory_episodes e ON e.episode_id = memory_episodes_fts.episode_id " +
              "WHERE memory_episodes_fts MATCH ?" + whereSuffix + " " +
              "ORDER BY bm25(memory_episodes_fts), e.created_at DESC, e.episode_id ASC",
          )
          .iterate(ftsQuery, ...queryParams) as Iterable<MemoryEpisodeFtsRow>;
        const taken = takeEpisodes(rows, params.stackTags ?? [], limit);
        const ftsRanks = new Map(taken.map(({ row }) => [row.episode_id, row.fts_rank]));
        const episodes = taken.map(({ episode }) => episode);
        logger.debug("searchEpisodesFts", "Memory episode FTS search completed", {
          projectId: params.projectId,
          hitCount: episodes.length,
        });
        return { episodes, ftsRanks };
      }

      const rows = database
        .prepare(
          "SELECT " + EPISODE_SELECT_COLUMNS + " FROM memory_episodes e " +
            (conditions.length > 0 ? "WHERE " + conditions.join(" AND ") + " " : "") +
            "ORDER BY e.created_at DESC, e.episode_id ASC",
        )
        .iterate(...queryParams) as Iterable<MemoryEpisodeRow>;
      const episodes = takeEpisodes(rows, params.stackTags ?? [], limit).map(({ episode }) => episode);
      logger.debug("searchEpisodesFts", "Memory episode fallback search completed", {
        projectId: params.projectId,
        hitCount: episodes.length,
      });
      return { episodes, ftsRanks: new Map() };
    } catch (error) {
      logger.error("error", "Failed to search memory episodes", {
        ...sqliteErrorContext(error),
        projectId: params.projectId,
      });
      throw error;
    }
  }

  function listEntities(params: ListEntitiesParams = {}): MemoryEntityRecord[] {
    try {
      const database = ensureDb();
      const limit = normalizeLimit(params.limit, DEFAULT_ENTITY_LIMIT);
      if (limit === 0) {
        return [];
      }
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (params.kind !== undefined) {
        conditions.push("e.entity_kind = ?");
        queryParams.push(params.kind);
      }
      if (params.projectId !== undefined) {
        conditions.push("e.project_id = ?");
        queryParams.push(params.projectId);
      }
      appendTableBitemporalFilters(
        conditions,
        queryParams,
        params,
        inspectTableBitemporalCapabilities(database, "memory_entities"),
        "e",
      );
      const query = params.query?.trim();
      if (query !== undefined && query !== "") {
        const queryTokens = [...new Set(query.match(/[A-Za-z0-9_\u0400-\u04FF-]+/g) ?? [])];
        if (queryTokens.length > 0) {
          const tokenConditions: string[] = [];
          for (const token of queryTokens) {
            const normalizedToken = normalizeEntityAlias(token);
            const aliasNormCondition = normalizedToken === "" ? "0" : "instr(a.alias_norm, ?) > 0";
            tokenConditions.push(
              "(instr(lower(e.canonical_name), lower(?)) > 0 OR EXISTS (" +
                "SELECT 1 FROM memory_entity_aliases a WHERE a.entity_id = e.entity_id " +
                "AND (instr(lower(a.raw_alias), lower(?)) > 0 OR " + aliasNormCondition + ")" +
                "))",
            );
            queryParams.push(token, token);
            if (normalizedToken !== "") {
              queryParams.push(normalizedToken);
            }
          }
          conditions.push("(" + tokenConditions.join(" OR ") + ")");
        }
      }
      const rows = database
        .prepare(
          "SELECT e.entity_id, e.entity_kind, e.canonical_name, e.project_id, e.metadata_json, " +
            "e.created_at, e.updated_at FROM memory_entities e " +
            (conditions.length > 0 ? "WHERE " + conditions.join(" AND ") + " " : "") +
            "ORDER BY e.canonical_name ASC, e.entity_id ASC LIMIT ?",
        )
        .all(...queryParams, limit) as MemoryEntityRow[];
      return rows.map(toEntityRecord);
    } catch (error) {
      logger.error("error", "Failed to list memory entities", {
        ...sqliteErrorContext(error),
        entityKind: params.kind,
        projectId: params.projectId,
      });
      throw error;
    }
  }

  function upsertWikiNodesSnapshot(params: UpsertWikiNodesSnapshotParams): UpsertWikiNodesSnapshotResult {
    try {
      const seenIds = new Set<string>();
      for (const page of params.pages) {
        // Two pages would take turns as the active one and leave a copy in the history at every synchronization.
        if (seenIds.has(page.canonicalId)) {
          throw new Error("Wiki snapshot holds two pages with the canonical_id " + JSON.stringify(page.canonicalId));
        }
        seenIds.add(page.canonicalId);
        if (page.projectId !== params.projectId) {
          throw new Error(
            "Wiki snapshot project mismatch: expected " + params.projectId + ", got " + page.projectId +
              " for " + page.canonicalId,
          );
        }
        if (ASCII_CONTROL_CHARACTER_PATTERN.test(page.canonicalId)) {
          throw new Error("Wiki canonical_id must not contain ASCII control characters: " + JSON.stringify(page.canonicalId));
        }
        if (page.supersedes !== null && ASCII_CONTROL_CHARACTER_PATTERN.test(page.supersedes)) {
          throw new Error("Wiki supersedes must not contain ASCII control characters: " + JSON.stringify(page.supersedes));
        }
      }
      const database = ensureDb();
      const result = database
        .transaction((): UpsertWikiNodesSnapshotResult => {
          const wikiCapabilities = inspectWikiNodeBitemporalCapabilities(database);
          const wikiTombstones = hasWikiNodeTombstones(wikiCapabilities);
          const baseUpsertSql =
            "INSERT INTO memory_wiki_nodes (project_id, canonical_id, rel_path, title, entity_type, " +
            "scope_paths_json, supersedes, provenance_json, drift_status, needs_reverification, " +
            "body_markdown, content_sha256, synced_at";
          const baseConflictSql =
            "ON CONFLICT(project_id, canonical_id) DO UPDATE SET " +
            "rel_path = excluded.rel_path, title = excluded.title, entity_type = excluded.entity_type, " +
            "scope_paths_json = excluded.scope_paths_json, supersedes = excluded.supersedes, " +
            "provenance_json = excluded.provenance_json, drift_status = excluded.drift_status, " +
            "needs_reverification = excluded.needs_reverification, body_markdown = excluded.body_markdown, " +
            "content_sha256 = excluded.content_sha256, synced_at = excluded.synced_at";
          const upsertPage = wikiCapabilities.validAt
            ? database.prepare(
              baseUpsertSql + ", valid_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                baseConflictSql + ", valid_at = CASE " +
                (wikiCapabilities.retractedAt
                  ? "WHEN memory_wiki_nodes.retracted_at IS NOT NULL THEN excluded.valid_at "
                  : "") +
                "WHEN memory_wiki_nodes.valid_at > 0 THEN memory_wiki_nodes.valid_at " +
                "ELSE excluded.valid_at END",
            )
            : database.prepare(
              baseUpsertSql + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " + baseConflictSql,
            );
          const readExistingBitemporal = wikiTombstones
            ? database.prepare(
              "SELECT project_id, canonical_id, rel_path, title, entity_type, scope_paths_json, supersedes, " +
                "provenance_json, drift_status, needs_reverification, body_markdown, content_sha256, synced_at, " +
                wikiNodeTemporalSelectSql(wikiCapabilities) +
                " FROM memory_wiki_nodes WHERE project_id = ? AND canonical_id = ?",
            )
            : null;
          const clearTombstone = wikiTombstones
            ? database.prepare(
              "UPDATE memory_wiki_nodes SET retracted_at = NULL, expired_at = NULL" +
                (wikiCapabilities.invalidatedAt ? ", invalidated_at = NULL" : "") +
                " WHERE project_id = ? AND canonical_id = ?",
            )
            : null;
          const wikiNodeIdExists = wikiTombstones
            ? database.prepare(
              "SELECT 1 AS found FROM memory_wiki_nodes WHERE project_id = ? AND canonical_id = ? LIMIT 1",
            )
            : null;
          const readWikiHistorySnapshots = wikiTombstones
            ? database.prepare(
              "SELECT drift_status, retracted_at FROM memory_wiki_nodes " +
                "WHERE project_id = ? AND instr(canonical_id, ?) = 1",
            )
            : null;
          const baseInsertColumns = [
            "project_id",
            "canonical_id",
            "rel_path",
            "title",
            "entity_type",
            "scope_paths_json",
            "supersedes",
            "provenance_json",
            "drift_status",
            "needs_reverification",
            "body_markdown",
            "content_sha256",
            "synced_at",
          ];
          const temporalColumns = wikiNodeTemporalColumns(wikiCapabilities);
          const insertColumns = [...baseInsertColumns, ...temporalColumns];
          const insertWikiNode = wikiTombstones
            ? database.prepare(
              "INSERT INTO memory_wiki_nodes (" + insertColumns.join(", ") + ") VALUES (" +
                insertColumns.map(() => "?").join(", ") + ")",
            )
            : null;
          const updateActiveSetParts = [
            "rel_path = ?",
            "title = ?",
            "entity_type = ?",
            "scope_paths_json = ?",
            "supersedes = ?",
            "provenance_json = ?",
            "drift_status = ?",
            "needs_reverification = ?",
            "body_markdown = ?",
            "content_sha256 = ?",
            "synced_at = ?",
          ];
          if (wikiCapabilities.validAt) {
            updateActiveSetParts.push("valid_at = ?");
          }
          if (wikiCapabilities.invalidatedAt) {
            updateActiveSetParts.push("invalidated_at = NULL");
          }
          updateActiveSetParts.push("expired_at = NULL", "retracted_at = NULL");
          if (wikiCapabilities.invalidationVersionStamp) {
            updateActiveSetParts.push("invalidation_version_stamp = NULL");
          }
          const updateActiveWikiPage = wikiTombstones
            ? database.prepare(
              "UPDATE memory_wiki_nodes SET " + updateActiveSetParts.join(", ") +
                " WHERE project_id = ? AND canonical_id = ?",
            )
            : null;

          const insertArchivedWikiNode = (
            existing: MemoryWikiNodeStoredRow,
            ownerCanonicalId: string,
            archiveEndAt: number,
            temporal: {
              validAt: number;
              invalidatedAt: number | null;
              expiredAt: number | null;
              retractedAt: number | null;
            },
          ): void => {
            if (insertWikiNode === null || wikiNodeIdExists === null) {
              return;
            }
            const baseHistoricalCanonicalId = ownerCanonicalId + WIKI_HIST_MARKER +
              String(temporal.validAt) + ":" + String(existing.synced_at) + ":" + String(archiveEndAt);
            let historicalCanonicalId = baseHistoricalCanonicalId;
            let collisionCounter = 2;
            while (wikiNodeIdExists.get(existing.project_id, historicalCanonicalId) !== undefined) {
              historicalCanonicalId = baseHistoricalCanonicalId + ":" + String(collisionCounter);
              collisionCounter += 1;
            }
            insertWikiNode.run(
              existing.project_id,
              historicalCanonicalId,
              existing.rel_path,
              // Up to v1.17.0 a page was stored with the passwords in it.
              redactForOutside(existing.title),
              existing.entity_type,
              existing.scope_paths_json,
              existing.supersedes,
              existing.provenance_json,
              existing.drift_status,
              existing.needs_reverification,
              redactForOutside(existing.body_markdown),
              existing.content_sha256,
              existing.synced_at,
              ...wikiNodeTemporalValues(wikiCapabilities, {
                validAt: temporal.validAt,
                invalidatedAt: temporal.invalidatedAt,
                expiredAt: temporal.expiredAt,
                retractedAt: temporal.retractedAt,
                invalidationVersionStamp: existing.invalidation_version_stamp,
              }),
            );
          };

          const archiveExistingWikiVersion = (
            existing: MemoryWikiNodeStoredRow,
            page: WikiNodeRecord,
          ): void => {
            const existingEffectiveValidAt = existing.valid_at > 0 ? existing.valid_at : existing.synced_at;
            insertArchivedWikiNode(existing, page.canonicalId, page.syncedAt, {
              validAt: existingEffectiveValidAt,
              invalidatedAt: page.syncedAt,
              expiredAt: page.syncedAt,
              retractedAt: null,
            });
          };

          const archiveRetractedWikiVersion = (
            existing: MemoryWikiNodeStoredRow,
            page: WikiNodeRecord,
          ): void => {
            if (readWikiHistorySnapshots !== null && existing.retracted_at !== null) {
              const snapshots = readWikiHistorySnapshots.all(
                existing.project_id,
                page.canonicalId + WIKI_HIST_MARKER,
              ) as Array<{ drift_status: string; retracted_at: number | null }>;
              const hasPreRetractionSnapshot = snapshots.some(snapshot =>
                snapshot.retracted_at === existing.retracted_at && snapshot.drift_status !== "retracted"
              );
              if (hasPreRetractionSnapshot) {
                return;
              }
            }
            insertArchivedWikiNode(existing, page.canonicalId, page.syncedAt, {
              validAt: existing.valid_at,
              invalidatedAt: existing.invalidated_at,
              expiredAt: existing.expired_at,
              retractedAt: existing.retracted_at,
            });
          };

          const archivePreRetractionWikiVersion = (
            existing: MemoryWikiNodeStoredRow,
            tombstoneAt: number,
          ): void => {
            const existingEffectiveValidAt = existing.valid_at > 0 ? existing.valid_at : existing.synced_at;
            insertArchivedWikiNode(existing, existing.canonical_id, tombstoneAt, {
              validAt: existingEffectiveValidAt,
              invalidatedAt: tombstoneAt,
              expiredAt: tombstoneAt,
              retractedAt: tombstoneAt,
            });
          };

          const updateActiveWikiPageRow = (page: WikiNodeRecord): void => {
            if (updateActiveWikiPage === null) {
              return;
            }
            const values: unknown[] = [
              page.relPath,
              page.title,
              page.entityType,
              JSON.stringify([...page.scopePaths]),
              page.supersedes,
              JSON.stringify(page.provenance),
              page.driftStatus,
              page.needsReverification ? 1 : 0,
              page.bodyMarkdown,
              page.contentSha256,
              page.syncedAt,
            ];
            if (wikiCapabilities.validAt) {
              values.push(page.syncedAt);
            }
            values.push(page.projectId, page.canonicalId);
            updateActiveWikiPage.run(...values);
          };

          const insertActiveWikiPageRow = (page: WikiNodeRecord): void => {
            if (insertWikiNode === null) {
              return;
            }
            insertWikiNode.run(
              page.projectId,
              page.canonicalId,
              page.relPath,
              page.title,
              page.entityType,
              JSON.stringify([...page.scopePaths]),
              page.supersedes,
              JSON.stringify(page.provenance),
              page.driftStatus,
              page.needsReverification ? 1 : 0,
              page.bodyMarkdown,
              page.contentSha256,
              page.syncedAt,
              ...wikiNodeTemporalValues(wikiCapabilities, {
                validAt: page.syncedAt,
                invalidatedAt: null,
                expiredAt: null,
                retractedAt: null,
                invalidationVersionStamp: null,
              }),
            );
          };

          const admittedCandidates: Array<{
            page: WikiNodeRecord;
            clearTombstoneAfterUpsert: boolean;
            retractedExisting: MemoryWikiNodeStoredRow | null;
          }> = [];
          let blockedRevivalCount = 0;
          for (const page of params.pages) {
            let clearTombstoneAfterUpsert = false;
            let retractedExisting: MemoryWikiNodeStoredRow | null = null;
            if (readExistingBitemporal !== null) {
              const existing = readExistingBitemporal.get(page.projectId, page.canonicalId) as
                | MemoryWikiNodeStoredRow
                | undefined;
              if (existing !== undefined && existing.retracted_at !== null) {
                const admission = evaluateNonRevivalAdmission({
                  retractedAt: existing.retracted_at,
                  retractedContentSha256: existing.content_sha256,
                  retractedVersion: readWikiNodeProvenanceVersion(existing.provenance_json),
                  incomingContentSha256: page.contentSha256,
                  incomingVersion: page.provenance.version,
                });
                if (!admission.admitted) {
                  blockedRevivalCount += 1;
                  continue;
                }
                clearTombstoneAfterUpsert = true;
                retractedExisting = existing;
              }
            }
            admittedCandidates.push({ page, clearTombstoneAfterUpsert, retractedExisting });
          }

          const admittedCanonicalIds = new Set(admittedCandidates.map((candidate) => candidate.page.canonicalId));
          const currentSnapshotPairSet = new Set(
            params.pages.map((page) => wikiPathIdPairKey(page.relPath, page.canonicalId)),
          );
          const supersedeAtByTarget = new Map<string, number>();
          const rememberSupersededTarget = (canonicalId: string | null, supersedeAt: number): void => {
            if (canonicalId === null || canonicalId === "") {
              return;
            }
            const previous = supersedeAtByTarget.get(canonicalId);
            if (previous === undefined || supersedeAt > previous) {
              supersedeAtByTarget.set(canonicalId, supersedeAt);
            }
          };
          for (const candidate of admittedCandidates) {
            rememberSupersededTarget(candidate.page.supersedes, candidate.page.syncedAt);
          }

          const activeSupersedeConditions = ["project_id = ?", "supersedes IS NOT NULL"];
          const activeSupersedeParams: unknown[] = [params.projectId];
          appendWikiInternalHistoryExclusion(activeSupersedeConditions, activeSupersedeParams);
          if (wikiTombstones) {
            activeSupersedeConditions.push("retracted_at IS NULL", "expired_at IS NULL");
            if (wikiCapabilities.invalidatedAt) {
              activeSupersedeConditions.push("invalidated_at IS NULL");
            }
          }
          const activeSupersedingRows = database
            .prepare(
              "SELECT canonical_id, rel_path, supersedes, synced_at, " +
                (wikiCapabilities.validAt ? "valid_at" : "0 AS valid_at") +
                " FROM memory_wiki_nodes WHERE " + activeSupersedeConditions.join(" AND "),
            )
            .all(...activeSupersedeParams) as Array<{
              canonical_id: string;
              rel_path: string;
              supersedes: string | null;
              synced_at: number;
              valid_at: number;
            }>;
          for (const row of activeSupersedingRows) {
            if (admittedCanonicalIds.has(row.canonical_id)) {
              continue;
            }
            if (
              params.removeMissingPaths &&
              !currentSnapshotPairSet.has(wikiPathIdPairKey(row.rel_path, row.canonical_id))
            ) {
              continue;
            }
            rememberSupersededTarget(
              row.supersedes,
              row.valid_at > 0 ? row.valid_at : row.synced_at,
            );
          }

          const supersededTargets = [...supersedeAtByTarget.keys()].sort();
          const supersededTargetSet = new Set(supersededTargets);
          const admittedPages: WikiNodeRecord[] = [];
          let upsertedCount = 0;
          for (const candidate of admittedCandidates) {
            const page = supersededTargetSet.has(candidate.page.canonicalId)
              ? {
                ...candidate.page,
                driftStatus: "superseded" as const,
                needsReverification: true,
              }
              : candidate.page;
            let wroteBitemporalVersion = false;
            if (wikiTombstones && readExistingBitemporal !== null) {
              const existing = readExistingBitemporal.get(page.projectId, page.canonicalId) as
                | MemoryWikiNodeStoredRow
                | undefined;
              if (existing !== undefined && existing.retracted_at === null) {
                if (!isSameWikiPageVersion(existing, page)) {
                  archiveExistingWikiVersion(existing, page);
                  updateActiveWikiPageRow(page);
                }
                wroteBitemporalVersion = true;
              } else if (existing === undefined) {
                insertActiveWikiPageRow(page);
                wroteBitemporalVersion = true;
              }
            }
            if (!wroteBitemporalVersion) {
              if (candidate.retractedExisting !== null) {
                archiveRetractedWikiVersion(candidate.retractedExisting, page);
              }
              if (wikiCapabilities.validAt) {
                upsertPage.run(
                  page.projectId,
                  page.canonicalId,
                  page.relPath,
                  page.title,
                  page.entityType,
                  JSON.stringify([...page.scopePaths]),
                  page.supersedes,
                  JSON.stringify(page.provenance),
                  page.driftStatus,
                  page.needsReverification ? 1 : 0,
                  page.bodyMarkdown,
                  page.contentSha256,
                  page.syncedAt,
                  page.syncedAt,
                );
              } else {
                upsertPage.run(
                  page.projectId,
                  page.canonicalId,
                  page.relPath,
                  page.title,
                  page.entityType,
                  JSON.stringify([...page.scopePaths]),
                  page.supersedes,
                  JSON.stringify(page.provenance),
                  page.driftStatus,
                  page.needsReverification ? 1 : 0,
                  page.bodyMarkdown,
                  page.contentSha256,
                  page.syncedAt,
                );
              }
              if (candidate.clearTombstoneAfterUpsert) {
                clearTombstone?.run(page.projectId, page.canonicalId);
              }
            }
            upsertedCount += 1;
            admittedPages.push(page);
          }

          let removedCount = 0;
          if (params.removeMissingPaths) {
            const currentPairSet = new Set(
              params.pages.map((page) => wikiPathIdPairKey(page.relPath, page.canonicalId)),
            );
            if (wikiTombstones) {
              const latestSyncedAt = params.pages.reduce((latest, page) => Math.max(latest, page.syncedAt), 0);
              const tombstoneAt = latestSyncedAt > 0 ? latestSyncedAt : nowFn();
              const tombstoneSetParts = [
                "drift_status = 'retracted'",
                "needs_reverification = 1",
                "synced_at = ?",
              ];
              const tombstoneTemporalParams: unknown[] = [tombstoneAt];
              if (wikiCapabilities.validAt) {
                tombstoneSetParts.push("valid_at = ?");
                tombstoneTemporalParams.push(tombstoneAt);
              }
              if (wikiCapabilities.invalidatedAt) {
                tombstoneSetParts.push("invalidated_at = COALESCE(invalidated_at, ?)");
                tombstoneTemporalParams.push(tombstoneAt);
              }
              tombstoneSetParts.push(
                "expired_at = COALESCE(expired_at, ?)",
                "retracted_at = COALESCE(retracted_at, ?)",
              );
              tombstoneTemporalParams.push(tombstoneAt, tombstoneAt);
              const tombstoneSetSql =
                "UPDATE memory_wiki_nodes SET " + tombstoneSetParts.join(", ") + " ";
              const activeRowConditions = ["project_id = ?", "retracted_at IS NULL"];
              const activeRowParams: unknown[] = [params.projectId];
              appendWikiInternalHistoryExclusion(activeRowConditions, activeRowParams);
              const activeRows = database
                .prepare(
                  "SELECT project_id, canonical_id, rel_path, title, entity_type, scope_paths_json, supersedes, " +
                    "provenance_json, drift_status, needs_reverification, body_markdown, content_sha256, synced_at, " +
                    wikiNodeTemporalSelectSql(wikiCapabilities) +
                    " FROM memory_wiki_nodes WHERE " + activeRowConditions.join(" AND "),
                )
                .all(...activeRowParams) as MemoryWikiNodeStoredRow[];
              const retractRow = database.prepare(
                tombstoneSetSql + "WHERE project_id = ? AND canonical_id = ?",
              );
              for (const row of activeRows) {
                if (!currentPairSet.has(wikiPathIdPairKey(row.rel_path, row.canonical_id))) {
                  archivePreRetractionWikiVersion(row, tombstoneAt);
                  removedCount += Number(
                    retractRow.run(...tombstoneTemporalParams, params.projectId, row.canonical_id).changes,
                  );
                }
              }
            } else {
              const storedRows = database
                .prepare("SELECT canonical_id, rel_path FROM memory_wiki_nodes WHERE project_id = ?")
                .all(params.projectId) as Array<{ canonical_id: string; rel_path: string }>;
              const deleteRow = database.prepare(
                "DELETE FROM memory_wiki_nodes WHERE project_id = ? AND canonical_id = ?",
              );
              for (const row of storedRows) {
                if (!currentPairSet.has(wikiPathIdPairKey(row.rel_path, row.canonical_id))) {
                  removedCount += Number(deleteRow.run(params.projectId, row.canonical_id).changes);
                }
              }
            }
          }

          let supersededCount = 0;
          if (supersededTargets.length > 0) {
            const placeholders = supersededTargets.map(() => "?").join(", ");
            if (wikiTombstones && readExistingBitemporal !== null) {
              const maxCandidateSyncedAt = admittedCandidates.reduce(
                (latest, candidate) => Math.max(latest, candidate.page.syncedAt),
                0,
              );
              const fallbackSupersedeAt = params.syncedAt ??
                (maxCandidateSyncedAt > 0 ? maxCandidateSyncedAt : nowFn());
              const updateSupersededWikiNode = database.prepare(
                "UPDATE memory_wiki_nodes SET drift_status = 'superseded', needs_reverification = 1, " +
                  (wikiCapabilities.validAt ? "valid_at = ?, " : "") +
                  "synced_at = ? WHERE project_id = ? AND canonical_id = ?",
              );
              for (const targetCanonicalId of supersededTargets) {
                const existing = readExistingBitemporal.get(params.projectId, targetCanonicalId) as
                  | MemoryWikiNodeStoredRow
                  | undefined;
                if (
                  existing === undefined ||
                  existing.retracted_at !== null ||
                  existing.expired_at !== null ||
                  (wikiCapabilities.invalidatedAt && existing.invalidated_at !== null) ||
                  (existing.drift_status === "superseded" && existing.needs_reverification === 1)
                ) {
                  continue;
                }
                const supersedeAt = supersedeAtByTarget.get(targetCanonicalId) ?? fallbackSupersedeAt;
                const existingEffectiveValidAt = existing.valid_at > 0 ? existing.valid_at : existing.synced_at;
                insertArchivedWikiNode(existing, targetCanonicalId, supersedeAt, {
                  validAt: existingEffectiveValidAt,
                  invalidatedAt: supersedeAt,
                  expiredAt: supersedeAt,
                  retractedAt: null,
                });
                const updateValues: unknown[] = [];
                if (wikiCapabilities.validAt) {
                  updateValues.push(supersedeAt);
                }
                updateValues.push(supersedeAt, params.projectId, targetCanonicalId);
                supersededCount += Number(updateSupersededWikiNode.run(...updateValues).changes);
              }
            } else {
              supersededCount = Number(
                database
                  .prepare(
                    "UPDATE memory_wiki_nodes SET drift_status = 'superseded', needs_reverification = 1 " +
                      "WHERE project_id = ? AND canonical_id IN (" + placeholders + ")" +
                      (wikiTombstones
                        ? " AND retracted_at IS NULL AND expired_at IS NULL" +
                          (wikiCapabilities.invalidatedAt ? " AND invalidated_at IS NULL" : "")
                        : ""),
                  )
                  .run(params.projectId, ...supersededTargets).changes,
              );
            }
          }
          return {
            upsertedCount,
            removedCount,
            supersededCount,
            admittedPages,
            blockedRevivalCount,
          };
        })
        .immediate();
      logger.debug("upsertWikiNodesSnapshot", "Memory wiki snapshot upserted", {
        projectId: params.projectId,
        pageCount: params.pages.length,
        supersededCount: result.supersededCount,
      });
      return result;
    } catch (error) {
      logger.error("error", "Failed to upsert memory wiki snapshot", {
        ...sqliteErrorContext(error),
        projectId: params.projectId,
      });
      throw error;
    }
  }

  function listWikiNodes(params: ListWikiNodesParams): WikiNodeRecord[] {
    try {
      const database = ensureDb();
      const freshOnly = params.freshOnly === true;
      const wikiCapabilities = inspectWikiNodeBitemporalCapabilities(database);
      const wikiTombstones = hasWikiNodeTombstones(wikiCapabilities);
      const explicitValid = params.asOfValidMs !== undefined;
      const explicitTx = params.asOfTxMs !== undefined;
      const explicitTemporal = explicitValid || explicitTx;
      const applyActiveFilters = !explicitTemporal && params.includeExpired !== true;
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (params.projectId !== undefined) {
        conditions.push("project_id = ?");
        queryParams.push(params.projectId);
      }
      if (freshOnly) {
        conditions.push("drift_status = 'fresh'", "needs_reverification = 0");
      }
      if (wikiTombstones) {
        if (!explicitTemporal) {
          appendWikiInternalHistoryExclusion(conditions, queryParams);
        }
        if (explicitValid) {
          if (wikiCapabilities.validAt) {
            conditions.push("(CASE WHEN valid_at = 0 THEN synced_at ELSE valid_at END) <= ?");
            queryParams.push(params.asOfValidMs);
          }
          if (wikiCapabilities.invalidatedAt) {
            conditions.push("(invalidated_at IS NULL OR invalidated_at > ?)");
            queryParams.push(params.asOfValidMs);
          }
          conditions.push("(retracted_at IS NULL OR retracted_at > ?)");
          queryParams.push(params.asOfValidMs);
        } else if (applyActiveFilters) {
          conditions.push("retracted_at IS NULL");
          if (wikiCapabilities.invalidatedAt) {
            conditions.push("invalidated_at IS NULL");
          }
        }
        if (explicitTx) {
          conditions.push("synced_at <= ?");
          queryParams.push(params.asOfTxMs);
          conditions.push("(expired_at IS NULL OR expired_at > ?)");
          queryParams.push(params.asOfTxMs);
        } else if (applyActiveFilters) {
          conditions.push("expired_at IS NULL");
        }
      }
      const rows = database
        .prepare(
          "SELECT project_id, canonical_id, rel_path, title, entity_type, scope_paths_json, supersedes, " +
            "provenance_json, drift_status, needs_reverification, body_markdown, content_sha256, synced_at, " +
            wikiNodeTemporalSelectSql(wikiCapabilities) +
            " FROM memory_wiki_nodes" +
            (conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "") +
            " ORDER BY project_id ASC, canonical_id ASC",
        )
        .all(...queryParams) as MemoryWikiNodeStoredRow[];
      const atMs = params.asOfValidMs ?? params.asOfTxMs ?? params.nowMs ?? nowFn();
      const nodes = rows.map(toWikiNodeRecord).map((node) =>
        node.driftStatus === "fresh" && isWikiPageTooOld(node.provenance, atMs)
          ? { ...node, driftStatus: "stale_ttl" as const, needsReverification: true }
          : node);
      return freshOnly ? nodes.filter(({ driftStatus }) => driftStatus === "fresh") : nodes;
    } catch (error) {
      logger.error("error", "Failed to list memory wiki nodes", {
        ...sqliteErrorContext(error),
        projectId: params.projectId,
      });
      throw error;
    }
  }

  function listExpiredOrRetractedWikiNodeIds(
    params: ListExpiredOrRetractedWikiNodeIdsParams = {},
  ): string[] {
    try {
      const database = ensureDb();
      const wikiCapabilities = inspectWikiNodeBitemporalCapabilities(database);
      if (!hasWikiNodeTombstones(wikiCapabilities)) {
        return [];
      }
      const inactiveConditions = ["expired_at IS NOT NULL", "retracted_at IS NOT NULL"];
      if (wikiCapabilities.invalidatedAt) {
        inactiveConditions.push("invalidated_at IS NOT NULL");
      }
      const conditions = ["(" + inactiveConditions.join(" OR ") + ")"];
      const queryParams: unknown[] = [];
      appendWikiInternalHistoryExclusion(conditions, queryParams);
      if (params.projectId !== undefined) {
        conditions.push("project_id = ?");
        queryParams.push(params.projectId);
      }
      const rows = database
        .prepare(
          "SELECT canonical_id FROM memory_wiki_nodes WHERE " + conditions.join(" AND ") +
            " ORDER BY project_id ASC, canonical_id ASC",
        )
        .all(...queryParams) as Array<{ canonical_id: string }>;
      return rows.map((row) => row.canonical_id);
    } catch (error) {
      logger.error("error", "Failed to list expired or retracted memory wiki nodes", {
        ...sqliteErrorContext(error),
        projectId: params.projectId,
      });
      throw error;
    }
  }

  function listActiveDeadEnds(params: ListActiveDeadEndsParams = {}): MemoryDeadEndItem[] {
    try {
      const database = ensureDb();
      if (!sqliteTableExists(database, "memory_dead_ends")) {
        return [];
      }
      const limit = normalizeLimit(params.limit, DEFAULT_SEARCH_LIMIT);
      if (limit === 0) {
        return [];
      }
      const conditions: string[] = [];
      const queryParams: unknown[] = [];
      if (params.projectId !== undefined) {
        conditions.push("d.project_id = ?");
        queryParams.push(params.projectId);
      }
      if (params.notFromRuns !== undefined) {
        conditions.push("d.episode_id NOT IN (SELECT episode_id FROM memory_episodes WHERE run_id IN (SELECT value FROM json_each(?)))");
        queryParams.push(JSON.stringify(params.notFromRuns));
      }
      if (params.includeExpired !== true) {
        if (params.asOfValidMs !== undefined) {
          conditions.push("d.valid_at <= ?");
          queryParams.push(params.asOfValidMs);
          conditions.push("(d.invalidated_at IS NULL OR d.invalidated_at > ?)");
          queryParams.push(params.asOfValidMs);
        } else {
          conditions.push("d.invalidated_at IS NULL");
        }
        if (params.asOfTxMs !== undefined) {
          conditions.push("d.created_at <= ?");
          queryParams.push(params.asOfTxMs);
          conditions.push("(d.expired_at IS NULL OR d.expired_at > ?)");
          queryParams.push(params.asOfTxMs);
        } else {
          conditions.push("d.expired_at IS NULL");
        }
      }

      const ftsQuery = params.query !== undefined ? sanitizeFts5Query(params.query) : null;
      const whereSql = conditions.length > 0 ? conditions.join(" AND ") : "1 = 1";
      if (ftsQuery !== null && sqliteTableExists(database, "memory_dead_ends_fts")) {
        const rows = database
          .prepare(
            "SELECT d.* FROM memory_dead_ends d " +
              "INNER JOIN memory_dead_ends_fts f ON f.dead_end_id = d.dead_end_id " +
              "WHERE memory_dead_ends_fts MATCH ? AND " + whereSql +
              " ORDER BY bm25(memory_dead_ends_fts), d.created_at DESC, d.dead_end_id ASC LIMIT ?",
          )
          .all(ftsQuery, ...queryParams, limit) as MemoryDeadEndRow[];
        return rows.map(toDeadEndItem);
      }

      const rows = database
        .prepare(
          "SELECT d.* FROM memory_dead_ends d WHERE " + whereSql +
            " ORDER BY d.created_at DESC, d.dead_end_id ASC LIMIT ?",
        )
        .all(...queryParams, limit) as MemoryDeadEndRow[];
      return rows.map(toDeadEndItem);
    } catch (error) {
      logger.error("error", "Failed to list active memory dead-ends", {
        ...sqliteErrorContext(error),
        projectId: params.projectId,
      });
      throw error;
    }
  }

  return {
    migrate,
    upsertEntityWithAliases,
    recordEpisodeAndGraphEdges,
    searchEpisodesFts,
    listEntities,
    upsertWikiNodesSnapshot,
    listWikiNodes,
    listExpiredOrRetractedWikiNodeIds,
    listActiveDeadEnds,
  };
}
