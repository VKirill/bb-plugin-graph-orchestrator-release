import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type {
  ArtifactReceiptRecord,
  ClaimLedgerRecord,
  DagRouteEvent,
  DagRunDetail,
  DagRunSummary,
  RouteKind,
} from "@/src/contracts/dag-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import {
  canAuthorizeNode,
  type ArtifactReceiptEvaluation,
  type ClaimLedgerEvaluation,
  type CompiledWave,
  type CompiledWaveNode,
  type ContractRef,
  type DagNodeStatus,
  type DagRunStateSnapshot,
  type DagRunStatus,
  type DagWaveStatus,
  type DeclaredFileDigest,
  type ExecutedCheckRecord,
  type ExecutionRouteKind,
  type ProjectMode,
} from "@/src/modules/dag-engine/index";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

// Append-only SQLite DDL for the six DAG engine tables plus indexes.
//
// These statements occupy shared migration indexes
// CORE_BRIDGE_MIGRATION_STATEMENTS.length .. N in the plugin data.db
// _bb_migrations table via bb.storage.migrate. Never reorder or edit
// shipped statements: the host records each statement hash and rejects
// changed or reused indexes.
export const DAG_SQLITE_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS dag_runs (run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, route_kind TEXT NOT NULL, project_mode TEXT NOT NULL, status TEXT NOT NULL, contract_version INTEGER NOT NULL DEFAULT 0, contract_sha TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dag_route_events (event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, from_route TEXT NOT NULL, to_route TEXT NOT NULL, reason TEXT NOT NULL, prior_contract_sha TEXT, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dag_waves (run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, wave_index INTEGER NOT NULL, status TEXT NOT NULL, pilot_node_id TEXT NOT NULL, fanout_held INTEGER NOT NULL, node_ids_json TEXT NOT NULL, PRIMARY KEY (run_id, wave_index))",
  "CREATE TABLE IF NOT EXISTS dag_nodes (run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, title TEXT NOT NULL, wave_index INTEGER NOT NULL, tracer INTEGER NOT NULL, status TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, closed_contract_sha TEXT, depends_on_json TEXT NOT NULL, owns_paths_json TEXT NOT NULL, related_paths_json TEXT NOT NULL, spec_promise_ids_json TEXT NOT NULL, PRIMARY KEY (run_id, node_id))",
  "CREATE TABLE IF NOT EXISTS artifact_receipts (receipt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, contract_version INTEGER NOT NULL, contract_sha TEXT NOT NULL, status TEXT NOT NULL, can_close_file INTEGER NOT NULL, superseded INTEGER NOT NULL DEFAULT 0, blocking_reasons_json TEXT NOT NULL, missing_paths_json TEXT NOT NULL, mismatched_paths_json TEXT NOT NULL, scope_violating_paths_json TEXT NOT NULL, stripped_authority_keys_json TEXT NOT NULL, declared_files_json TEXT NOT NULL, checks_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS claim_ledger_entries (id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES artifact_receipts(receipt_id) ON DELETE CASCADE, claim_id TEXT NOT NULL, statement TEXT NOT NULL, declared_classification TEXT NOT NULL, effective_classification TEXT NOT NULL, required_invariant INTEGER NOT NULL, evidence_ref TEXT, evidence_matched INTEGER NOT NULL, blocking INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_dag_runs_project_status ON dag_runs (project_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_dag_nodes_run_wave ON dag_nodes (run_id, wave_index)",
  "CREATE INDEX IF NOT EXISTS idx_artifact_receipts_run_node_sup ON artifact_receipts (run_id, node_id, superseded)",
  "CREATE INDEX IF NOT EXISTS idx_dag_route_events_run ON dag_route_events (run_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_claim_ledger_receipt ON claim_ledger_entries (receipt_id)",
  "ALTER TABLE dag_runs ADD COLUMN workspace_root TEXT",
  "ALTER TABLE dag_runs ADD COLUMN host_id TEXT",
];

export interface DagSqliteRepoOptions {
  logger?: StructuredLogger;
}

export interface CreateDagRunInput {
  runId?: string;
  projectId: string;
  title: string;
  routeKind: ExecutionRouteKind;
  projectMode: ProjectMode;
  now?: number;
}

export interface RecordRerouteInput {
  runId: string;
  eventId?: string;
  fromRoute: ExecutionRouteKind;
  toRoute: ExecutionRouteKind;
  reason: string;
  now?: number;
}

export interface RecordRerouteResult {
  event: DagRouteEvent;
  summary: DagRunSummary;
  idempotentReplay: boolean;
}

// Compiled wave input tolerates the optional status/counter fields of the
// wire shape, but the repository owns wave status: every upserted wave row
// is stored as pending.
export interface SaveCompiledWaveDagInput {
  runId: string;
  contractSha: string;
  canonicalWorkspaceRoot?: string;
  hostId?: string;
  upgradeWorkspaceBindingToCanonical?: boolean;
  waves: readonly (CompiledWave & { status?: DagWaveStatus })[];
  nodes: readonly (CompiledWaveNode & {
    status?: DagNodeStatus;
    attemptCount?: number;
    closedContractSha?: string | null;
  })[];
  now?: number;
}

export interface RunWorkspaceBinding {
  workspaceRoot: string | null;
  hostId: string | null;
}

export interface SaveCompiledWaveDagResult {
  contractRef: ContractRef;
  supersededReceipts: number;
  detail: DagRunDetail;
}

export interface UpdateNodeAuthorizationInput {
  runId: string;
  nodeId: string;
  now?: number;
}

export interface UpdateNodeAuthorizationResult {
  updated: boolean;
  nodeStatus: DagNodeStatus | null;
  waveStatus: DagWaveStatus | null;
}

export interface ReceiptCommitFreshRun {
  routeKind: RouteKind;
  contractSha: string | null;
}

export interface ReceiptCommitFreshNode {
  status: string;
}

export interface ReceiptCommitValidationResult {
  allowed: boolean;
  reasonCode: string;
}

export type ValidateReceiptBeforeCommit = (
  freshRun: ReceiptCommitFreshRun,
  freshNode: ReceiptCommitFreshNode,
) => ReceiptCommitValidationResult;

export interface RecordReceiptAndTransitionInput {
  receiptId?: string;
  runId: string;
  nodeId: string;
  contractVersion: number;
  contractSha: string;
  evaluation: ArtifactReceiptEvaluation;
  claimEvaluation: ClaimLedgerEvaluation;
  declaredFiles: readonly DeclaredFileDigest[];
  checks: readonly ExecutedCheckRecord[];
  nextNodeStatus: DagNodeStatus;
  nextWaveStatus: DagWaveStatus;
  nextFanoutHeld: boolean;
  nextAttemptCount: number;
  closedContractSha: string | null;
  nextRunStatus: DagRunStatus;
  validateBeforeCommit?: ValidateReceiptBeforeCommit;
  now?: number;
}

export interface RecordReceiptAndTransitionResult {
  receipt: ArtifactReceiptRecord;
  idempotentReplay: boolean;
  nodeStatus: DagNodeStatus;
  waveStatus: DagWaveStatus;
  fanoutHeld: boolean;
  runStatus: DagRunStatus;
  eligibleNodeIds: string[];
}

export interface DagSqliteRepo {
  migrate(): void;
  createRun(input: CreateDagRunInput): DagRunSummary;
  getRunDetail(runId: string): DagRunDetail | null;
  getRunWorkspaceBinding(runId: string): RunWorkspaceBinding | null;
  listRunSummaries(filter?: { projectId?: string; status?: DagRunStatus }): DagRunSummary[];
  countActiveRuns(projectId?: string): number;
  recordReroute(input: RecordRerouteInput): RecordRerouteResult;
  saveCompiledWaveDag(input: SaveCompiledWaveDagInput): SaveCompiledWaveDagResult;
  updateNodeAuthorization(input: UpdateNodeAuthorizationInput): UpdateNodeAuthorizationResult;
  recordReceiptAndTransition(input: RecordReceiptAndTransitionInput): RecordReceiptAndTransitionResult;
}

interface DagRunRow {
  run_id: string;
  project_id: string;
  title: string;
  route_kind: string;
  project_mode: string;
  status: string;
  contract_version: number;
  contract_sha: string | null;
  created_at: number;
  updated_at: number;
}

interface DagRouteEventRow {
  event_id: string;
  run_id: string;
  from_route: string;
  to_route: string;
  reason: string;
  prior_contract_sha: string | null;
  created_at: number;
}

interface DagWaveRow {
  run_id: string;
  wave_index: number;
  status: string;
  pilot_node_id: string;
  fanout_held: number;
  node_ids_json: string;
}

interface DagNodeRow {
  run_id: string;
  node_id: string;
  title: string;
  wave_index: number;
  tracer: number;
  status: string;
  attempt_count: number;
  closed_contract_sha: string | null;
  depends_on_json: string;
  owns_paths_json: string;
  related_paths_json: string;
  spec_promise_ids_json: string;
}

interface ArtifactReceiptRow {
  receipt_id: string;
  run_id: string;
  node_id: string;
  contract_version: number;
  contract_sha: string;
  status: string;
  can_close_file: number;
  superseded: number;
  blocking_reasons_json: string;
  missing_paths_json: string;
  mismatched_paths_json: string;
  scope_violating_paths_json: string;
  stripped_authority_keys_json: string;
  declared_files_json: string;
  checks_json: string;
  created_at: number;
}

interface ClaimLedgerRow {
  id: string;
  receipt_id: string;
  claim_id: string;
  statement: string;
  declared_classification: string;
  effective_classification: string;
  required_invariant: number;
  evidence_ref: string | null;
  evidence_matched: number;
  blocking: number;
  created_at: number;
}

function sqliteCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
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

function parseDeclaredFiles(value: string | null): DeclaredFileDigest[] {
  if (value === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed as DeclaredFileDigest[];
    }
    return [];
  } catch {
    return [];
  }
}

function parseExecutedChecks(value: string | null): ExecutedCheckRecord[] {
  if (value === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed as ExecutedCheckRecord[];
    }
    return [];
  } catch {
    return [];
  }
}

function toRouteEvent(row: DagRouteEventRow): DagRouteEvent {
  return {
    eventId: row.event_id,
    runId: row.run_id,
    fromRoute: row.from_route as DagRouteEvent["fromRoute"],
    toRoute: row.to_route as DagRouteEvent["toRoute"],
    reason: row.reason,
    priorContractSha: row.prior_contract_sha,
    createdAt: row.created_at,
  };
}

function toClaimRecord(row: ClaimLedgerRow): ClaimLedgerRecord {
  return {
    id: row.id,
    receiptId: row.receipt_id,
    claimId: row.claim_id,
    statement: row.statement,
    declaredClassification: row.declared_classification as ClaimLedgerRecord["declaredClassification"],
    effectiveClassification:
      row.effective_classification as ClaimLedgerRecord["effectiveClassification"],
    requiredInvariant: row.required_invariant === 1,
    evidenceRef: row.evidence_ref,
    evidenceMatched: row.evidence_matched === 1,
    blocking: row.blocking === 1,
    createdAt: row.created_at,
  };
}

function readReceiptClaims(database: Database.Database, receiptId: string): ClaimLedgerRecord[] {
  const rows = database
    .prepare(
      "SELECT id, receipt_id, claim_id, statement, declared_classification, " +
        "effective_classification, required_invariant, evidence_ref, evidence_matched, " +
        "blocking, created_at FROM claim_ledger_entries WHERE receipt_id = ? ORDER BY rowid ASC",
    )
    .all(receiptId) as ClaimLedgerRow[];
  return rows.map(toClaimRecord);
}

function toReceiptRecord(
  row: ArtifactReceiptRow,
  claims: readonly ClaimLedgerRecord[],
): ArtifactReceiptRecord {
  return {
    receiptId: row.receipt_id,
    runId: row.run_id,
    nodeId: row.node_id,
    contractVersion: row.contract_version,
    contractSha: row.contract_sha,
    status: row.status as ArtifactReceiptRecord["status"],
    canCloseFile: row.can_close_file === 1,
    superseded: row.superseded === 1,
    blockingReasons: parseStringArray(row.blocking_reasons_json),
    missingPaths: parseStringArray(row.missing_paths_json),
    mismatchedPaths: parseStringArray(row.mismatched_paths_json),
    scopeViolatingPaths: parseStringArray(row.scope_violating_paths_json),
    strippedAuthorityKeys: parseStringArray(row.stripped_authority_keys_json),
    declaredFiles: parseDeclaredFiles(row.declared_files_json),
    checks: parseExecutedChecks(row.checks_json),
    claims: [...claims],
    createdAt: row.created_at,
  };
}

function readRunSummary(database: Database.Database, row: DagRunRow): DagRunSummary {
  const waveCount = (
    database
      .prepare("SELECT COUNT(*) AS value FROM dag_waves WHERE run_id = ?")
      .get(row.run_id) as { value: number }
  ).value;
  const nodeCount = (
    database
      .prepare("SELECT COUNT(*) AS value FROM dag_nodes WHERE run_id = ?")
      .get(row.run_id) as { value: number }
  ).value;
  const closedNodeCount = (
    database
      .prepare("SELECT COUNT(*) AS value FROM dag_nodes WHERE run_id = ? AND status = 'file_closed'")
      .get(row.run_id) as { value: number }
  ).value;
  return {
    runId: row.run_id,
    projectId: row.project_id,
    title: row.title,
    routeKind: row.route_kind as DagRunSummary["routeKind"],
    projectMode: row.project_mode as DagRunSummary["projectMode"],
    status: row.status as DagRunSummary["status"],
    contractVersion: row.contract_version,
    contractSha: row.contract_sha,
    waveCount,
    nodeCount,
    closedNodeCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readRunDetail(database: Database.Database, runId: string): DagRunDetail | null {
  const runRow = database
    .prepare(
      "SELECT run_id, project_id, title, route_kind, project_mode, status, " +
        "contract_version, contract_sha, created_at, updated_at FROM dag_runs WHERE run_id = ?",
    )
    .get(runId) as DagRunRow | undefined;
  if (runRow === undefined) {
    return null;
  }
  const eventRows = database
    .prepare(
      "SELECT event_id, run_id, from_route, to_route, reason, prior_contract_sha, created_at " +
        "FROM dag_route_events WHERE run_id = ? ORDER BY created_at ASC, event_id ASC",
    )
    .all(runId) as DagRouteEventRow[];
  const waveRows = database
    .prepare(
      "SELECT run_id, wave_index, status, pilot_node_id, fanout_held, node_ids_json " +
        "FROM dag_waves WHERE run_id = ? ORDER BY wave_index ASC",
    )
    .all(runId) as DagWaveRow[];
  const nodeRows = database
    .prepare(
      "SELECT run_id, node_id, title, wave_index, tracer, status, attempt_count, " +
        "closed_contract_sha, depends_on_json, owns_paths_json, related_paths_json, " +
        "spec_promise_ids_json FROM dag_nodes WHERE run_id = ? ORDER BY wave_index ASC, node_id ASC",
    )
    .all(runId) as DagNodeRow[];
  const receiptRows = database
    .prepare(
      "SELECT receipt_id, run_id, node_id, contract_version, contract_sha, status, can_close_file, " +
        "superseded, blocking_reasons_json, missing_paths_json, mismatched_paths_json, " +
        "scope_violating_paths_json, stripped_authority_keys_json, declared_files_json, checks_json, " +
        "created_at FROM artifact_receipts WHERE run_id = ? ORDER BY created_at ASC, receipt_id ASC",
    )
    .all(runId) as ArtifactReceiptRow[];
  return {
    summary: readRunSummary(database, runRow),
    routeEvents: eventRows.map(toRouteEvent),
    waves: waveRows.map((wave) => ({
      waveIndex: wave.wave_index,
      status: wave.status as DagRunDetail["waves"][number]["status"],
      pilotNodeId: wave.pilot_node_id,
      fanoutHeld: wave.fanout_held === 1,
      nodeIds: parseStringArray(wave.node_ids_json),
    })),
    nodes: nodeRows.map((node) => ({
      nodeId: node.node_id,
      title: node.title,
      waveIndex: node.wave_index,
      tracer: node.tracer === 1,
      status: node.status as DagRunDetail["nodes"][number]["status"],
      attemptCount: node.attempt_count,
      closedContractSha: node.closed_contract_sha,
      dependsOn: parseStringArray(node.depends_on_json),
      ownsPaths: parseStringArray(node.owns_paths_json),
      relatedPaths: parseStringArray(node.related_paths_json),
      specPromiseIds: parseStringArray(node.spec_promise_ids_json),
    })),
    receipts: receiptRows.map((receipt) =>
      toReceiptRecord(receipt, readReceiptClaims(database, receipt.receipt_id)),
    ),
  };
}

function readLiveStatuses(
  database: Database.Database,
  runId: string,
  nodeId: string,
): { nodeStatus: DagNodeStatus; waveStatus: DagWaveStatus; fanoutHeld: boolean; runStatus: DagRunStatus } {
  const runRow = database
    .prepare("SELECT status FROM dag_runs WHERE run_id = ?")
    .get(runId) as { status: string } | undefined;
  if (runRow === undefined) {
    throw new Error("Unknown DAG run: " + runId);
  }
  const nodeRow = database
    .prepare("SELECT status, wave_index FROM dag_nodes WHERE run_id = ? AND node_id = ?")
    .get(runId, nodeId) as { status: string; wave_index: number } | undefined;
  if (nodeRow === undefined) {
    throw new Error("Unknown DAG node: " + runId + "/" + nodeId);
  }
  const waveRow = database
    .prepare("SELECT status, fanout_held FROM dag_waves WHERE run_id = ? AND wave_index = ?")
    .get(runId, nodeRow.wave_index) as { status: string; fanout_held: number } | undefined;
  if (waveRow === undefined) {
    throw new Error("Unknown DAG wave: " + runId + "/wave " + String(nodeRow.wave_index));
  }
  return {
    nodeStatus: nodeRow.status as DagNodeStatus,
    waveStatus: waveRow.status as DagWaveStatus,
    fanoutHeld: waveRow.fanout_held === 1,
    runStatus: runRow.status as DagRunStatus,
  };
}

// Authoritative server SQLite DAG repository. All state transitions run
// inside synchronous compare-and-set transactions
// (db.transaction(fn).immediate()) with zero await and zero host or
// network I/O inside the transaction body.
export function createDagSqliteRepo(bb: BbPluginApi, options?: DagSqliteRepoOptions): DagSqliteRepo {
  const logger = options?.logger ?? createLogger("DagSqliteRepo");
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
      const statements = [...CORE_BRIDGE_MIGRATION_STATEMENTS, ...DAG_SQLITE_MIGRATION_STATEMENTS];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "DAG SQLite migrations applied", {
        statementCount: statements.length,
        dagStatementCount: DAG_SQLITE_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logger.error("error", "Failed to migrate DAG SQLite schema", {
        code: sqliteCode(error),
      });
      throw error;
    }
  }

  function createRun(input: CreateDagRunInput): DagRunSummary {
    try {
      const database = ensureDb();
      const runId = input.runId ?? "run_" + randomUUID();
      const now = input.now ?? Date.now();
      database
        .prepare(
          "INSERT INTO dag_runs (run_id, project_id, title, route_kind, project_mode, status, " +
            "contract_version, contract_sha, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, 'active', 0, NULL, ?, ?)",
        )
        .run(runId, input.projectId, input.title, input.routeKind, input.projectMode, now, now);
      logger.info("createRun", "DAG run created", {
        runId,
        projectId: input.projectId,
        routeKind: input.routeKind,
      });
      const row = database
        .prepare(
          "SELECT run_id, project_id, title, route_kind, project_mode, status, " +
            "contract_version, contract_sha, created_at, updated_at FROM dag_runs WHERE run_id = ?",
        )
        .get(runId) as DagRunRow;
      return readRunSummary(database, row);
    } catch (error) {
      logger.error("error", "Failed to create DAG run", {
        code: sqliteCode(error),
        projectId: input.projectId,
      });
      throw error;
    }
  }

  function getRunDetail(runId: string): DagRunDetail | null {
    try {
      return readRunDetail(ensureDb(), runId);
    } catch (error) {
      logger.error("error", "Failed to load DAG run detail", {
        code: sqliteCode(error),
        runId,
      });
      throw error;
    }
  }

  function listRunSummaries(filter?: { projectId?: string; status?: DagRunStatus }): DagRunSummary[] {
    try {
      const database = ensureDb();
      const conditions: string[] = [];
      const params: Array<string> = [];
      if (filter?.projectId !== undefined) {
        conditions.push("project_id = ?");
        params.push(filter.projectId);
      }
      if (filter?.status !== undefined) {
        conditions.push("status = ?");
        params.push(filter.status);
      }
      const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
      const rows = database
        .prepare(
          "SELECT run_id, project_id, title, route_kind, project_mode, status, " +
            "contract_version, contract_sha, created_at, updated_at FROM dag_runs" +
            where +
            " ORDER BY updated_at DESC, created_at DESC",
        )
        .all(...params) as DagRunRow[];
      return rows.map((row) => readRunSummary(database, row));
    } catch (error) {
      logger.error("error", "Failed to list DAG run summaries", {
        code: sqliteCode(error),
        filter,
      });
      throw error;
    }
  }

  function countActiveRuns(projectId?: string): number {
    try {
      const database = ensureDb();
      if (projectId === undefined) {
        const row = database
          .prepare("SELECT COUNT(*) AS value FROM dag_runs WHERE status = 'active'")
          .get() as { value: number };
        return row.value;
      }
      const row = database
        .prepare("SELECT COUNT(*) AS value FROM dag_runs WHERE status = 'active' AND project_id = ?")
        .get(projectId) as { value: number };
      return row.value;
    } catch (error) {
      logger.error("error", "Failed to count active DAG runs", {
        code: sqliteCode(error),
        projectId,
      });
      throw error;
    }
  }

  function recordReroute(input: RecordRerouteInput): RecordRerouteResult {
    try {
      const database = ensureDb();
      const now = input.now ?? Date.now();
      const eventId = input.eventId ?? "evt_" + randomUUID();
      const outcome = database
        .transaction((): { event: DagRouteEvent; idempotentReplay: boolean } => {
          const existing = database
            .prepare(
              "SELECT event_id, run_id, from_route, to_route, reason, prior_contract_sha, created_at " +
                "FROM dag_route_events WHERE event_id = ?",
            )
            .get(eventId) as DagRouteEventRow | undefined;
          if (existing !== undefined) {
            return { event: toRouteEvent(existing), idempotentReplay: true };
          }
          const runRow = database
            .prepare("SELECT run_id, route_kind, contract_sha FROM dag_runs WHERE run_id = ?")
            .get(input.runId) as
            | { run_id: string; route_kind: string; contract_sha: string | null }
            | undefined;
          if (runRow === undefined) {
            throw new Error("Unknown DAG run: " + input.runId);
          }
          if (runRow.route_kind !== input.fromRoute) {
            throw new Error(
              "Reroute CAS mismatch for run " +
                input.runId +
                ": expected route " +
                input.fromRoute +
                ", found " +
                runRow.route_kind,
            );
          }
          database
            .prepare(
              "INSERT INTO dag_route_events (event_id, run_id, from_route, to_route, reason, " +
                "prior_contract_sha, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(eventId, input.runId, input.fromRoute, input.toRoute, input.reason, runRow.contract_sha, now);
          database
            .prepare("UPDATE dag_runs SET route_kind = ?, updated_at = ? WHERE run_id = ?")
            .run(input.toRoute, now, input.runId);
          if (input.toRoute === "feature") {
            database
              .prepare("UPDATE dag_nodes SET status = 'prepared' WHERE run_id = ? AND status = 'authorized'")
              .run(input.runId);
          }
          return {
            event: {
              eventId,
              runId: input.runId,
              fromRoute: input.fromRoute as DagRouteEvent["fromRoute"],
              toRoute: input.toRoute as DagRouteEvent["toRoute"],
              reason: input.reason,
              priorContractSha: runRow.contract_sha,
              createdAt: now,
            },
            idempotentReplay: false,
          };
        })
        .immediate();
      const detail = readRunDetail(database, input.runId);
      if (detail === null) {
        throw new Error("Unknown DAG run: " + input.runId);
      }
      logger.info("recordReroute", "DAG run rerouted", {
        runId: input.runId,
        eventId: outcome.event.eventId,
        fromRoute: outcome.event.fromRoute,
        toRoute: outcome.event.toRoute,
        idempotentReplay: outcome.idempotentReplay,
      });
      return { event: outcome.event, summary: detail.summary, idempotentReplay: outcome.idempotentReplay };
    } catch (error) {
      logger.error("error", "Failed to record DAG reroute", {
        code: sqliteCode(error),
        runId: input.runId,
      });
      throw error;
    }
  }

  function saveCompiledWaveDag(input: SaveCompiledWaveDagInput): SaveCompiledWaveDagResult {
    try {
      const database = ensureDb();
      const now = input.now ?? Date.now();
      const outcome = database
        .transaction((): { contractRef: ContractRef; supersededReceipts: number } => {
          const runRow = database
            .prepare("SELECT run_id, contract_version, contract_sha, workspace_root, host_id FROM dag_runs WHERE run_id = ?")
            .get(input.runId) as
            | {
              run_id: string;
              contract_version: number;
              contract_sha: string | null;
              workspace_root: string | null;
              host_id: string | null;
            }
            | undefined;
          if (runRow === undefined) {
            throw new Error("Unknown DAG run: " + input.runId);
          }
          if (
            runRow.workspace_root !== null &&
            input.canonicalWorkspaceRoot !== undefined &&
            runRow.workspace_root !== input.canonicalWorkspaceRoot &&
            input.upgradeWorkspaceBindingToCanonical !== true
          ) {
            throw new Error("workspace_binding_mismatch");
          }
          if (
            runRow.host_id !== null &&
            input.hostId !== undefined &&
            runRow.host_id !== input.hostId
          ) {
            throw new Error("host_binding_mismatch");
          }
          const shaChanged = runRow.contract_sha !== input.contractSha;
          const bumpVersion = shaChanged || runRow.contract_version === 0;
          const nextVersion = bumpVersion ? runRow.contract_version + 1 : runRow.contract_version;
          let supersededReceipts = 0;
          if (bumpVersion) {
            const applied = database
              .prepare("UPDATE artifact_receipts SET superseded = 1 WHERE run_id = ? AND superseded = 0")
              .run(input.runId);
            supersededReceipts = Number(applied.changes);
          }
          const nextWorkspaceRoot = input.canonicalWorkspaceRoot ?? runRow.workspace_root ?? null;
          database
            .prepare(
              "UPDATE dag_runs SET contract_version = ?, contract_sha = ?, " +
                "workspace_root = ?, host_id = COALESCE(?, host_id), " +
                "updated_at = ? WHERE run_id = ?",
            )
            .run(
              nextVersion,
              input.contractSha,
              nextWorkspaceRoot,
              input.hostId ?? null,
              now,
              input.runId,
            );
          const existingNodes = database
            .prepare(
              "SELECT node_id, wave_index, status, attempt_count, closed_contract_sha " +
                "FROM dag_nodes WHERE run_id = ?",
            )
            .all(input.runId) as Array<{
            node_id: string;
            wave_index: number;
            status: string;
            attempt_count: number;
            closed_contract_sha: string | null;
          }>;
          const existingById = new Map(existingNodes.map((node) => [node.node_id, node] as const));
          const inputNodeIds = input.nodes.map((node) => node.nodeId);
          if (inputNodeIds.length > 0) {
            const placeholders = inputNodeIds.map(() => "?").join(", ");
            database
              .prepare("DELETE FROM dag_nodes WHERE run_id = ? AND node_id NOT IN (" + placeholders + ")")
              .run(input.runId, ...inputNodeIds);
          } else {
            database.prepare("DELETE FROM dag_nodes WHERE run_id = ?").run(input.runId);
          }
          const inputWaveIndexes = input.waves.map((wave) => wave.waveIndex);
          if (inputWaveIndexes.length > 0) {
            const placeholders = inputWaveIndexes.map(() => "?").join(", ");
            database
              .prepare(
                "DELETE FROM dag_waves WHERE run_id = ? AND wave_index NOT IN (" + placeholders + ")",
              )
              .run(input.runId, ...inputWaveIndexes);
          } else {
            database.prepare("DELETE FROM dag_waves WHERE run_id = ?").run(input.runId);
          }
          const upsertWave = database.prepare(
            "INSERT INTO dag_waves (run_id, wave_index, status, pilot_node_id, fanout_held, node_ids_json) " +
              "VALUES (?, ?, 'pending', ?, ?, ?) " +
              "ON CONFLICT(run_id, wave_index) DO UPDATE SET " +
              "status = 'pending', pilot_node_id = excluded.pilot_node_id, " +
              "fanout_held = excluded.fanout_held, node_ids_json = excluded.node_ids_json",
          );
          for (const wave of input.waves) {
            upsertWave.run(
              input.runId,
              wave.waveIndex,
              wave.pilotNodeId,
              wave.fanoutHeld ? 1 : 0,
              JSON.stringify([...wave.nodeIds]),
            );
          }
          const insertNode = database.prepare(
            "INSERT INTO dag_nodes (run_id, node_id, title, wave_index, tracer, status, attempt_count, " +
              "closed_contract_sha, depends_on_json, owns_paths_json, related_paths_json, " +
              "spec_promise_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          const updateNode = database.prepare(
            "UPDATE dag_nodes SET title = ?, tracer = ?, status = ?, depends_on_json = ?, " +
              "owns_paths_json = ?, related_paths_json = ?, spec_promise_ids_json = ? " +
              "WHERE run_id = ? AND node_id = ?",
          );
          for (const node of input.nodes) {
            const dependsOn = [...node.dependsOn];
            const ownsPaths = [...node.ownsPaths];
            const relatedPaths = [...node.relatedPaths];
            const specPromiseIds = [...node.specPromiseIds];
            const existing = existingById.get(node.nodeId);
            if (existing === undefined) {
              insertNode.run(
                input.runId,
                node.nodeId,
                node.title,
                node.waveIndex,
                node.tracer ? 1 : 0,
                "prepared",
                0,
                null,
                JSON.stringify(dependsOn),
                JSON.stringify(ownsPaths),
                JSON.stringify(relatedPaths),
                JSON.stringify(specPromiseIds),
              );
            } else {
              let nextStatus = existing.status;
              if (shaChanged && (existing.status === "file_closed" || existing.status === "authorized")) {
                nextStatus = "prepared";
              }
              updateNode.run(
                node.title,
                node.tracer ? 1 : 0,
                nextStatus,
                JSON.stringify(dependsOn),
                JSON.stringify(ownsPaths),
                JSON.stringify(relatedPaths),
                JSON.stringify(specPromiseIds),
                input.runId,
                node.nodeId,
              );
            }
          }
          return {
            contractRef: { version: nextVersion, sha: input.contractSha },
            supersededReceipts,
          };
        })
        .immediate();
      const detail = readRunDetail(database, input.runId);
      if (detail === null) {
        throw new Error("Unknown DAG run: " + input.runId);
      }
      logger.info("saveCompiledWaveDag", "Compiled wave DAG saved", {
        runId: input.runId,
        contractVersion: outcome.contractRef.version,
        contractSha: outcome.contractRef.sha,
        supersededReceipts: outcome.supersededReceipts,
      });
      return { contractRef: outcome.contractRef, supersededReceipts: outcome.supersededReceipts, detail };
    } catch (error) {
      logger.error("error", "Failed to save compiled wave DAG", {
        code: sqliteCode(error),
        runId: input.runId,
      });
      throw error;
    }
  }

  function updateNodeAuthorization(input: UpdateNodeAuthorizationInput): UpdateNodeAuthorizationResult {
    try {
      const database = ensureDb();
      const now = input.now ?? Date.now();
      const outcome = database
        .transaction((): UpdateNodeAuthorizationResult => {
          const nodeRow = database
            .prepare("SELECT status, wave_index FROM dag_nodes WHERE run_id = ? AND node_id = ?")
            .get(input.runId, input.nodeId) as
            | { status: string; wave_index: number }
            | undefined;
          if (nodeRow === undefined) {
            return { updated: false, nodeStatus: null, waveStatus: null };
          }
          const waveRow = database
            .prepare("SELECT status FROM dag_waves WHERE run_id = ? AND wave_index = ?")
            .get(input.runId, nodeRow.wave_index) as { status: string } | undefined;
          if (nodeRow.status !== "prepared" && nodeRow.status !== "rework_required") {
            return {
              updated: false,
              nodeStatus: nodeRow.status as DagNodeStatus,
              waveStatus: (waveRow?.status ?? null) as DagWaveStatus | null,
            };
          }
          database
            .prepare("UPDATE dag_nodes SET status = 'authorized' WHERE run_id = ? AND node_id = ?")
            .run(input.runId, input.nodeId);
          let waveStatus = waveRow?.status ?? null;
          if (waveRow !== undefined && waveRow.status === "pending") {
            database
              .prepare("UPDATE dag_waves SET status = 'active' WHERE run_id = ? AND wave_index = ?")
              .run(input.runId, nodeRow.wave_index);
            waveStatus = "active";
          }
          database
            .prepare("UPDATE dag_runs SET updated_at = ? WHERE run_id = ?")
            .run(now, input.runId);
          return {
            updated: true,
            nodeStatus: "authorized",
            waveStatus: waveStatus as DagWaveStatus | null,
          };
        })
        .immediate();
      return outcome;
    } catch (error) {
      logger.error("error", "Failed to update node authorization", {
        code: sqliteCode(error),
        runId: input.runId,
        nodeId: input.nodeId,
      });
      throw error;
    }
  }

  function recordReceiptAndTransition(
    input: RecordReceiptAndTransitionInput,
  ): RecordReceiptAndTransitionResult {
    try {
      const database = ensureDb();
      const now = input.now ?? Date.now();
      const receiptId = input.receiptId ?? "receipt_" + randomUUID();
      const outcome = database
        .transaction(
          (): {
            receipt: ArtifactReceiptRecord;
            idempotentReplay: boolean;
            nodeStatus: DagNodeStatus;
            waveStatus: DagWaveStatus;
            fanoutHeld: boolean;
            runStatus: DagRunStatus;
            eligibleNodeIds: string[];
          } => {
            const existingReceipt = database
              .prepare(
                "SELECT receipt_id, run_id, node_id, contract_version, contract_sha, status, can_close_file, " +
                  "superseded, blocking_reasons_json, missing_paths_json, mismatched_paths_json, " +
                  "scope_violating_paths_json, stripped_authority_keys_json, declared_files_json, " +
                  "checks_json, created_at FROM artifact_receipts WHERE receipt_id = ?",
              )
              .get(receiptId) as ArtifactReceiptRow | undefined;
            if (existingReceipt !== undefined) {
              const live = readLiveStatuses(database, existingReceipt.run_id, existingReceipt.node_id);
              const detailForEligible = readRunDetail(database, existingReceipt.run_id);
              const eligibleNodeIds: string[] = [];
              if (detailForEligible !== null && detailForEligible.summary.contractSha !== null) {
                const snap: DagRunStateSnapshot = {
                  runStatus: detailForEligible.summary.status,
                  contractRef: {
                    version: detailForEligible.summary.contractVersion,
                    sha: detailForEligible.summary.contractSha,
                  },
                  waves: detailForEligible.waves.map((wave) => ({
                    waveIndex: wave.waveIndex,
                    status: wave.status,
                    pilotNodeId: wave.pilotNodeId,
                    fanoutHeld: wave.fanoutHeld,
                    nodeIds: [...wave.nodeIds],
                  })),
                  nodes: detailForEligible.nodes.map((node) => ({
                    nodeId: node.nodeId,
                    waveIndex: node.waveIndex,
                    status: node.status,
                    dependsOn: [...node.dependsOn],
                    attemptCount: node.attemptCount,
                    closedContractSha: node.closedContractSha,
                  })),
                };
                for (const candidate of snap.nodes) {
                  if (canAuthorizeNode(snap, candidate.nodeId, snap.contractRef.sha).allowed) {
                    eligibleNodeIds.push(candidate.nodeId);
                  }
                }
                eligibleNodeIds.sort();
              }
              return {
                receipt: toReceiptRecord(
                  existingReceipt,
                  readReceiptClaims(database, existingReceipt.receipt_id),
                ),
                idempotentReplay: true,
                nodeStatus: live.nodeStatus,
                waveStatus: live.waveStatus,
                fanoutHeld: live.fanoutHeld,
                runStatus: live.runStatus,
                eligibleNodeIds,
              };
            }
            const nodeRow = database
              .prepare(
                "SELECT wave_index, status, attempt_count, closed_contract_sha " +
                  "FROM dag_nodes WHERE run_id = ? AND node_id = ?",
              )
              .get(input.runId, input.nodeId) as
              | {
                  wave_index: number;
                  status: string;
                  attempt_count: number;
                  closed_contract_sha: string | null;
                }
              | undefined;
            if (nodeRow === undefined) {
              throw new Error("Unknown DAG node: " + input.runId + "/" + input.nodeId);
            }
            const runRow = database
              .prepare("SELECT run_id, route_kind, status, contract_version, contract_sha FROM dag_runs WHERE run_id = ?")
              .get(input.runId) as
              | {
                run_id: string;
                route_kind: string;
                status: string;
                contract_version: number;
                contract_sha: string | null;
              }
              | undefined;
            if (runRow === undefined) {
              throw new Error("Unknown DAG run: " + input.runId);
            }
            if (runRow.status !== "active") {
              throw new Error("DAG run is not active (" + runRow.status + ")");
            }
            if (
              runRow.contract_sha !== input.contractSha ||
              runRow.contract_version !== input.contractVersion
            ) {
              throw new Error(
                "CAS contract mismatch for run " +
                  input.runId +
                  ": expected v" +
                  String(runRow.contract_version) +
                  "/" +
                  String(runRow.contract_sha) +
                  ", received v" +
                  String(input.contractVersion) +
                  "/" +
                  input.contractSha,
              );
            }
            if (nodeRow.status === "file_closed" && nodeRow.closed_contract_sha === input.contractSha) {
              throw new Error("DAG node already file_closed under active contract: " + input.nodeId);
            }
            const waveRow = database
              .prepare("SELECT wave_index, pilot_node_id, fanout_held FROM dag_waves WHERE run_id = ? AND wave_index = ?")
              .get(input.runId, nodeRow.wave_index) as
              | { wave_index: number; pilot_node_id: string; fanout_held: number }
              | undefined;
            if (waveRow === undefined) {
              throw new Error(
                "Unknown DAG wave: " + input.runId + "/wave " + String(nodeRow.wave_index),
              );
            }

            const validationBlockingReasons: string[] = [];
            if ((runRow.route_kind as RouteKind) === "feature") {
              const freshRun: ReceiptCommitFreshRun = {
                routeKind: runRow.route_kind as RouteKind,
                contractSha: runRow.contract_sha,
              };
              const freshNode: ReceiptCommitFreshNode = { status: nodeRow.status };
              const validation = input.validateBeforeCommit?.(freshRun, freshNode) ?? {
                allowed: true,
                reasonCode: "allowed",
              };
              if (!validation.allowed) {
                const gateReason = validation.reasonCode === "" ? "m4_gate_locked" : validation.reasonCode;
                if (!validationBlockingReasons.includes(gateReason)) {
                  validationBlockingReasons.push(gateReason);
                }
              }
              if (nodeRow.status !== "authorized") {
                if (!validationBlockingReasons.includes("node_not_authorized")) {
                  validationBlockingReasons.push("node_not_authorized");
                }
              }
            }
            const commitValidationFailed = validationBlockingReasons.length > 0;
            const effectiveReceiptStatus = (commitValidationFailed
              ? "rejected"
              : input.evaluation.receiptStatus) as ArtifactReceiptEvaluation["receiptStatus"];
            const effectiveCanCloseFile = !commitValidationFailed && input.claimEvaluation.canCloseFile;
            const effectiveBlockingReasons = [...input.claimEvaluation.blockingReasons];
            for (const reason of validationBlockingReasons) {
              if (!effectiveBlockingReasons.includes(reason)) {
                effectiveBlockingReasons.push(reason);
              }
            }
            const effectiveNextNodeStatus = commitValidationFailed
              ? nodeRow.status as DagNodeStatus
              : input.nextNodeStatus;
            database
              .prepare(
                "INSERT INTO artifact_receipts (receipt_id, run_id, node_id, contract_version, contract_sha, " +
                  "status, can_close_file, superseded, blocking_reasons_json, missing_paths_json, " +
                  "mismatched_paths_json, scope_violating_paths_json, stripped_authority_keys_json, " +
                  "declared_files_json, checks_json, created_at) " +
                  "VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)",
              )
              .run(
                receiptId,
                input.runId,
                input.nodeId,
                input.contractVersion,
                input.contractSha,
                effectiveReceiptStatus,
                effectiveCanCloseFile ? 1 : 0,
                JSON.stringify(effectiveBlockingReasons),
                JSON.stringify([...input.evaluation.missingPaths]),
                JSON.stringify([...input.evaluation.mismatchedPaths]),
                JSON.stringify([...input.evaluation.scopeViolatingPaths]),
                JSON.stringify([...input.evaluation.strippedAuthorityKeys]),
                JSON.stringify([...input.declaredFiles]),
                JSON.stringify([...input.checks]),
                now,
              );
            const insertClaim = database.prepare(
              "INSERT INTO claim_ledger_entries (id, receipt_id, claim_id, statement, declared_classification, " +
                "effective_classification, required_invariant, evidence_ref, evidence_matched, blocking, " +
                "created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            );
            for (const claim of input.claimEvaluation.claims) {
              insertClaim.run(
                "claim_" + randomUUID(),
                receiptId,
                claim.claimId,
                claim.statement,
                claim.declaredClassification,
                claim.effectiveClassification,
                claim.requiredInvariant ? 1 : 0,
                claim.evidenceRef,
                claim.evidenceMatched ? 1 : 0,
                claim.blocking ? 1 : 0,
                now,
              );
            }
            const liveAttemptCount = commitValidationFailed
              ? nodeRow.attempt_count
              : effectiveNextNodeStatus === "rework_required"
                ? Math.max(nodeRow.attempt_count + 1, input.nextAttemptCount)
                : Math.max(nodeRow.attempt_count, input.nextAttemptCount);
            const liveClosedSha =
              !commitValidationFailed && effectiveNextNodeStatus === "file_closed"
                ? input.contractSha
                : nodeRow.closed_contract_sha;
            database
              .prepare(
                "UPDATE dag_nodes SET status = ?, attempt_count = ?, closed_contract_sha = ? " +
                  "WHERE run_id = ? AND node_id = ?",
              )
              .run(effectiveNextNodeStatus, liveAttemptCount, liveClosedSha, input.runId, input.nodeId);

            // Recompute wave fanout_held, wave status, run status, and eligible nodes
            // from live SQLite rows inside this IMMEDIATE transaction so concurrent receipts
            // never clobber sibling closures.
            const liveWaveNodes = database
              .prepare(
                "SELECT node_id, status, closed_contract_sha FROM dag_nodes WHERE run_id = ? AND wave_index = ?",
              )
              .all(input.runId, nodeRow.wave_index) as Array<{
              node_id: string;
              status: string;
              closed_contract_sha: string | null;
            }>;
            const livePilot = liveWaveNodes.find((entry) => entry.node_id === waveRow.pilot_node_id);
            const liveFanoutHeld =
              livePilot !== undefined &&
              livePilot.status === "file_closed" &&
              livePilot.closed_contract_sha === input.contractSha
                ? false
                : waveRow.fanout_held === 1;
            const allWaveClosed =
              liveWaveNodes.length > 0 &&
              liveWaveNodes.every(
                (entry) => entry.status === "file_closed" && entry.closed_contract_sha === input.contractSha,
              );
            let liveWaveStatus: DagWaveStatus;
            if (allWaveClosed) {
              liveWaveStatus = "completed";
            } else if (liveWaveNodes.some((entry) => entry.status === "blocked")) {
              liveWaveStatus = "blocked";
            } else if (liveWaveNodes.some((entry) => entry.status !== "prepared")) {
              liveWaveStatus = "active";
            } else {
              liveWaveStatus = "pending";
            }
            database
              .prepare("UPDATE dag_waves SET status = ?, fanout_held = ? WHERE run_id = ? AND wave_index = ?")
              .run(liveWaveStatus, liveFanoutHeld ? 1 : 0, input.runId, nodeRow.wave_index);
            const liveAllWaves = database
              .prepare("SELECT status FROM dag_waves WHERE run_id = ?")
              .all(input.runId) as Array<{ status: string }>;
            const liveRunStatus: DagRunStatus =
              liveAllWaves.length > 0 && liveAllWaves.every((entry) => entry.status === "completed")
                ? "completed"
                : (runRow.status as DagRunStatus);
            database
              .prepare("UPDATE dag_runs SET status = ?, updated_at = ? WHERE run_id = ?")
              .run(liveRunStatus, now, input.runId);
            const postDetail = readRunDetail(database, input.runId);
            const eligibleNodeIds: string[] = [];
            if (postDetail !== null && postDetail.summary.contractSha !== null) {
              const postSnap: DagRunStateSnapshot = {
                runStatus: postDetail.summary.status,
                contractRef: {
                  version: postDetail.summary.contractVersion,
                  sha: postDetail.summary.contractSha,
                },
                waves: postDetail.waves.map((wave) => ({
                  waveIndex: wave.waveIndex,
                  status: wave.status,
                  pilotNodeId: wave.pilotNodeId,
                  fanoutHeld: wave.fanoutHeld,
                  nodeIds: [...wave.nodeIds],
                })),
                nodes: postDetail.nodes.map((node) => ({
                  nodeId: node.nodeId,
                  waveIndex: node.waveIndex,
                  status: node.status,
                  dependsOn: [...node.dependsOn],
                  attemptCount: node.attemptCount,
                  closedContractSha: node.closedContractSha,
                })),
              };
              for (const candidate of postSnap.nodes) {
                if (canAuthorizeNode(postSnap, candidate.nodeId, postSnap.contractRef.sha).allowed) {
                  eligibleNodeIds.push(candidate.nodeId);
                }
              }
              eligibleNodeIds.sort();
            }
            const storedClaims = readReceiptClaims(database, receiptId);
            const receipt: ArtifactReceiptRecord = {
              receiptId,
              runId: input.runId,
              nodeId: input.nodeId,
              contractVersion: input.contractVersion,
              contractSha: input.contractSha,
              status: effectiveReceiptStatus,
              canCloseFile: effectiveCanCloseFile,
              superseded: false,
              blockingReasons: [...effectiveBlockingReasons],
              missingPaths: [...input.evaluation.missingPaths],
              mismatchedPaths: [...input.evaluation.mismatchedPaths],
              scopeViolatingPaths: [...input.evaluation.scopeViolatingPaths],
              strippedAuthorityKeys: [...input.evaluation.strippedAuthorityKeys],
              declaredFiles: [...input.declaredFiles],
              checks: [...input.checks],
              claims: storedClaims,
              createdAt: now,
            };
            return {
              receipt,
              idempotentReplay: false,
              nodeStatus: effectiveNextNodeStatus,
              waveStatus: liveWaveStatus,
              fanoutHeld: liveFanoutHeld,
              runStatus: liveRunStatus,
              eligibleNodeIds,
            };
          },
        )
        .immediate();
      logger.info("recordReceiptAndTransition", "Artifact receipt recorded via live CAS", {
        runId: input.runId,
        nodeId: input.nodeId,
        contractVersion: input.contractVersion,
        contractSha: input.contractSha,
        receiptStatus: outcome.receipt.status,
        nextStatus: outcome.nodeStatus,
        waveStatus: outcome.waveStatus,
        runStatus: outcome.runStatus,
        fanoutHeld: outcome.fanoutHeld,
        idempotentReplay: outcome.idempotentReplay,
      });
      return outcome;
    } catch (error) {
      logger.error("error", "Failed to record artifact receipt", {
        code: sqliteCode(error),
        runId: input.runId,
        nodeId: input.nodeId,
      });
      throw error;
    }
  }

  function getRunWorkspaceBinding(runId: string): RunWorkspaceBinding | null {
    try {
      const database = ensureDb();
      const row = database
        .prepare("SELECT workspace_root, host_id FROM dag_runs WHERE run_id = ?")
        .get(runId) as { workspace_root: string | null; host_id: string | null } | undefined;
      if (row === undefined) {
        return null;
      }
      return {
        workspaceRoot: row.workspace_root,
        hostId: row.host_id,
      };
    } catch (error) {
      logger.error("error", "Failed to load run workspace binding", {
        code: sqliteCode(error),
        runId,
      });
      throw error;
    }
  }

  return {
    migrate,
    createRun,
    getRunDetail,
    getRunWorkspaceBinding,
    listRunSummaries,
    countActiveRuns,
    recordReroute,
    saveCompiledWaveDag,
    updateNodeAuthorization,
    recordReceiptAndTransition,
  };
}
