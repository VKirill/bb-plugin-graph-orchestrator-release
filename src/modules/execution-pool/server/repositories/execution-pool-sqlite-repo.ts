import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import {
  executionAttemptRecordSchema,
  execGetPoolStatusOutputSchema,
  nodeArtifactConsumeRecordSchema,
  providerQuarantineRecordSchema,
  specDeltaProposalRecordSchema,
  type AttemptStatus,
  type ExecGetPoolStatusOutput,
  type ExecutionAttemptRecord,
  type NodeArtifactConsumeRecord,
  type PoolSchedulerLimits,
  type ProviderFailureReason,
  type ProviderQuarantineRecord,
  type SpecDeltaKind,
  type SpecDeltaProposalRecord,
  type WatchdogTickAction,
} from "@/src/contracts/execution-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import {
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { SPEC_PLANNER_MIGRATION_STATEMENTS } from "@/src/modules/spec-planner/server";
import {
  resolvePoolSchedulerLimits,
  verifyFencingTokenMatch,
} from "@/src/modules/execution-pool";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export const EXECUTION_POOL_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS execution_attempts (attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, wave_index INTEGER NOT NULL, attempt_number INTEGER NOT NULL, fencing_token TEXT NOT NULL, is_pilot INTEGER NOT NULL DEFAULT 0, provider_group TEXT NOT NULL, model_id TEXT NOT NULL, worktree_path TEXT NOT NULL, branch_name TEXT NOT NULL, base_sha TEXT NOT NULL, status TEXT NOT NULL, last_heartbeat_at INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, termination_reason TEXT, UNIQUE(run_id, node_id, attempt_number))",
  "CREATE TABLE IF NOT EXISTS provider_quarantine (provider_group TEXT PRIMARY KEY, state TEXT NOT NULL, failure_reason TEXT, recent_delivered REAL NOT NULL DEFAULT 0.0, recent_failed REAL NOT NULL DEFAULT 0.0, quarantined_until INTEGER, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS spec_delta_proposals (proposal_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, source_attempt_id TEXT NOT NULL REFERENCES execution_attempts(attempt_id) ON DELETE CASCADE, node_id TEXT NOT NULL, base_contract_sha TEXT NOT NULL, delta_kind TEXT NOT NULL, rationale TEXT NOT NULL, patch_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', resolved_by TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS node_artifact_consumes (edge_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, consumer_node_id TEXT NOT NULL, producer_node_id TEXT NOT NULL, artifact_sha TEXT NOT NULL, recorded_at INTEGER NOT NULL, UNIQUE(run_id, consumer_node_id, producer_node_id, artifact_sha))",
  "CREATE INDEX IF NOT EXISTS idx_exec_attempts_run_status ON execution_attempts (run_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_spec_delta_run_status ON spec_delta_proposals (run_id, status)",
  "CREATE INDEX IF NOT EXISTS idx_node_artifact_consumes_run ON node_artifact_consumes (run_id, producer_node_id)",
];

export const AIRLOCK_TAINT_PRODUCER_SENTINEL = "__airlock_taint__";

export class WorkerSeatsExhaustedError extends Error {
  constructor() {
    super("worker_seats_exhausted");
    this.name = "WorkerSeatsExhaustedError";
  }
}

const TERMINAL_ATTEMPT_STATUSES: ReadonlySet<AttemptStatus> = new Set<AttemptStatus>([
  "completed",
  "failed",
  "moot",
  "quarantined_taint",
  "stalled",
  "failover",
]);

export interface ExecutionPoolSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface CreateExecutionAttemptInput {
  runId: string;
  nodeId: string;
  waveIndex: number;
  isPilot: boolean;
  providerGroup: string;
  modelId: string;
  worktreePath: string;
  branchName: string;
  baseSha: string;
  maxActiveSeats?: number;
  nowMs?: number;
}

export interface UpdateAttemptWithFencingTokenInput {
  attemptId: string;
  fencingToken: string;
  nextStatus?: AttemptStatus;
  heartbeatAt?: number;
  terminationReason?: string | null;
}

export type UpdateAttemptWithFencingTokenResult =
  | { ok: true; attempt: ExecutionAttemptRecord }
  | {
      ok: false;
      reason:
        | "attempt_not_found"
        | "fencing_token_mismatch"
        | "attempt_already_terminal"
        | "fencing_token_superseded"
        | "invalid_status_transition";
      attempt: ExecutionAttemptRecord | null;
    };

export interface QuarantineProviderAndFailoverInput {
  attemptId: string;
  providerGroup: string;
  failureReason: ProviderFailureReason;
  quarantinedUntilMs: number;
  nextStatus: "stalled" | "failover";
  terminationReason?: string;
  nowMs?: number;
}

export interface QuarantineProviderAndFailoverResult {
  updatedAttempt: ExecutionAttemptRecord | null;
  provider: ProviderQuarantineRecord;
}

export interface RecordArtifactConsumptionInput {
  runId: string;
  consumerNodeId: string;
  producerNodeId: string;
  artifactSha: string;
  nowMs?: number;
}

export interface InsertSpecDeltaProposalInput {
  runId: string;
  sourceAttemptId: string;
  nodeId: string;
  baseContractSha: string;
  deltaKind: SpecDeltaKind;
  rationale: string;
  patch: Record<string, unknown>;
  nowMs?: number;
}

export interface ResolveSpecDeltaProposalInput {
  proposalId: string;
  status: "accepted_recompiled" | "rejected";
  resolvedBy: string;
  nowMs?: number;
}

export type ResolveSpecDeltaProposalResult =
  | { ok: true; proposal: SpecDeltaProposalRecord }
  | {
      ok: false;
      reason: "proposal_not_found" | "proposal_already_resolved";
      proposal: SpecDeltaProposalRecord | null;
    };

export interface CompiledWaveContext {
  hasCompiledDag: boolean;
  waveExists: boolean;
  nodeExists: boolean;
  pilotNodeId: string | null;
}

export interface WavePilotState {
  pilotNodeId: string | null;
  pilotClosed: boolean;
}

export interface ApplyWatchdogTickAtomicallyInput {
  nowMs: number;
  actions: readonly WatchdogTickAction[];
}

export interface ExecutionPoolSqliteRepo {
  migrate(): void;
  runExists(runId: string): boolean;
  ensureProviders(providerGroups: readonly string[], nowMs?: number): ProviderQuarantineRecord[];
  listProviders(): ProviderQuarantineRecord[];
  promoteExpiredQuarantines(nowMs?: number): string[];
  createAttempt(input: CreateExecutionAttemptInput): ExecutionAttemptRecord;
  getAttempt(attemptId: string): ExecutionAttemptRecord | null;
  listAttempts(runId: string): ExecutionAttemptRecord[];
  getCompiledWaveContext(runId: string, waveIndex: number, nodeId: string): CompiledWaveContext;
  getWavePilotState(runId: string, waveIndex: number): WavePilotState;
  listTaintedNodeIds(runId: string): string[];
  updateAttemptWithFencingToken(
    input: UpdateAttemptWithFencingTokenInput,
  ): UpdateAttemptWithFencingTokenResult;
  quarantineProviderAndFailover(
    input: QuarantineProviderAndFailoverInput,
  ): QuarantineProviderAndFailoverResult;
  applyWatchdogTickAtomically(input: ApplyWatchdogTickAtomicallyInput): string[];
  recordArtifactConsumption(input: RecordArtifactConsumptionInput): NodeArtifactConsumeRecord;
  listArtifactConsumptions(runId: string): NodeArtifactConsumeRecord[];
  quarantineTaintedNodeAttempts(
    runId: string,
    quarantinedNodeIds: readonly string[],
    reason: string,
    nowMs?: number,
  ): string[];
  insertSpecDeltaProposal(input: InsertSpecDeltaProposalInput): SpecDeltaProposalRecord;
  getSpecDeltaProposal(proposalId: string): SpecDeltaProposalRecord | null;
  resolveSpecDeltaProposal(input: ResolveSpecDeltaProposalInput): ResolveSpecDeltaProposalResult;
  listSpecDeltaProposals(runId: string): SpecDeltaProposalRecord[];
  getPoolSnapshot(runId: string, limits?: Partial<PoolSchedulerLimits>): ExecGetPoolStatusOutput;
}

interface ExecutionAttemptRow {
  attempt_id: string;
  run_id: string;
  node_id: string;
  wave_index: number;
  attempt_number: number;
  fencing_token: string;
  is_pilot: number;
  provider_group: string;
  model_id: string;
  worktree_path: string;
  branch_name: string;
  base_sha: string;
  status: string;
  last_heartbeat_at: number;
  started_at: number;
  ended_at: number | null;
  termination_reason: string | null;
}

interface ProviderQuarantineRow {
  provider_group: string;
  state: string;
  failure_reason: string | null;
  recent_delivered: number;
  recent_failed: number;
  quarantined_until: number | null;
  updated_at: number;
}

interface NodeArtifactConsumeRow {
  edge_id: string;
  run_id: string;
  consumer_node_id: string;
  producer_node_id: string;
  artifact_sha: string;
  recorded_at: number;
}

interface SpecDeltaProposalRow {
  proposal_id: string;
  run_id: string;
  source_attempt_id: string;
  node_id: string;
  base_contract_sha: string;
  delta_kind: string;
  rationale: string;
  patch_json: string;
  status: string;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

function isTerminalAttemptStatus(status: AttemptStatus): boolean {
  return TERMINAL_ATTEMPT_STATUSES.has(status);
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

function stringifyJson(value: unknown): string {
  const serialized = JSON.stringify(value === undefined ? null : value);
  return serialized === undefined ? "null" : serialized;
}

function parseJsonObject(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function toExecutionAttemptRecord(row: ExecutionAttemptRow): ExecutionAttemptRecord {
  return executionAttemptRecordSchema.parse({
    attemptId: row.attempt_id,
    runId: row.run_id,
    nodeId: row.node_id,
    waveIndex: row.wave_index,
    attemptNumber: row.attempt_number,
    fencingToken: row.fencing_token,
    isPilot: row.is_pilot !== 0,
    providerGroup: row.provider_group,
    modelId: row.model_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseSha: row.base_sha,
    status: row.status,
    lastHeartbeatAt: row.last_heartbeat_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    terminationReason: row.termination_reason,
  });
}

function toProviderQuarantineRecord(row: ProviderQuarantineRow): ProviderQuarantineRecord {
  return providerQuarantineRecordSchema.parse({
    providerGroup: row.provider_group,
    state: row.state,
    failureReason: row.failure_reason,
    recentDelivered: row.recent_delivered,
    recentFailed: row.recent_failed,
    quarantinedUntil: row.quarantined_until,
    updatedAt: row.updated_at,
  });
}

function toNodeArtifactConsumeRecord(row: NodeArtifactConsumeRow): NodeArtifactConsumeRecord {
  return nodeArtifactConsumeRecordSchema.parse({
    edgeId: row.edge_id,
    runId: row.run_id,
    consumerNodeId: row.consumer_node_id,
    producerNodeId: row.producer_node_id,
    artifactSha: row.artifact_sha,
    recordedAt: row.recorded_at,
  });
}

function toSpecDeltaProposalRecord(row: SpecDeltaProposalRow): SpecDeltaProposalRecord {
  return specDeltaProposalRecordSchema.parse({
    proposalId: row.proposal_id,
    runId: row.run_id,
    sourceAttemptId: row.source_attempt_id,
    nodeId: row.node_id,
    baseContractSha: row.base_contract_sha,
    deltaKind: row.delta_kind,
    rationale: row.rationale,
    patch: parseJsonObject(row.patch_json),
    status: row.status,
    resolvedBy: row.resolved_by,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  });
}

function readExecutionAttemptRow(
  database: Database.Database,
  attemptId: string,
): ExecutionAttemptRow | null {
  const row = database
    .prepare(
      "SELECT attempt_id, run_id, node_id, wave_index, attempt_number, fencing_token, is_pilot, " +
        "provider_group, model_id, worktree_path, branch_name, base_sha, status, last_heartbeat_at, " +
        "started_at, ended_at, termination_reason FROM execution_attempts WHERE attempt_id = ?",
    )
    .get(attemptId) as ExecutionAttemptRow | undefined;
  return row === undefined ? null : row;
}

function listExecutionAttemptRows(
  database: Database.Database,
  runId: string,
): ExecutionAttemptRow[] {
  return database
    .prepare(
      "SELECT attempt_id, run_id, node_id, wave_index, attempt_number, fencing_token, is_pilot, " +
        "provider_group, model_id, worktree_path, branch_name, base_sha, status, last_heartbeat_at, " +
        "started_at, ended_at, termination_reason FROM execution_attempts WHERE run_id = ? " +
        "ORDER BY started_at ASC, rowid ASC",
    )
    .all(runId) as ExecutionAttemptRow[];
}

function readProviderQuarantineRow(
  database: Database.Database,
  providerGroup: string,
): ProviderQuarantineRow | null {
  const row = database
    .prepare(
      "SELECT provider_group, state, failure_reason, recent_delivered, recent_failed, quarantined_until, " +
        "updated_at FROM provider_quarantine WHERE provider_group = ?",
    )
    .get(providerGroup) as ProviderQuarantineRow | undefined;
  return row === undefined ? null : row;
}

function listProviderQuarantineRows(database: Database.Database): ProviderQuarantineRow[] {
  return database
    .prepare(
      "SELECT provider_group, state, failure_reason, recent_delivered, recent_failed, quarantined_until, " +
        "updated_at FROM provider_quarantine ORDER BY provider_group ASC",
    )
    .all() as ProviderQuarantineRow[];
}

function readArtifactConsumptionRow(
  database: Database.Database,
  input: {
    runId: string;
    consumerNodeId: string;
    producerNodeId: string;
    artifactSha: string;
  },
): NodeArtifactConsumeRow | null {
  const row = database
    .prepare(
      "SELECT edge_id, run_id, consumer_node_id, producer_node_id, artifact_sha, recorded_at " +
        "FROM node_artifact_consumes WHERE run_id = ? AND consumer_node_id = ? AND producer_node_id = ? " +
        "AND artifact_sha = ?",
    )
    .get(input.runId, input.consumerNodeId, input.producerNodeId, input.artifactSha) as
    | NodeArtifactConsumeRow
    | undefined;
  return row === undefined ? null : row;
}

function listArtifactConsumptionRows(
  database: Database.Database,
  runId: string,
): NodeArtifactConsumeRow[] {
  return database
    .prepare(
      "SELECT edge_id, run_id, consumer_node_id, producer_node_id, artifact_sha, recorded_at " +
        "FROM node_artifact_consumes WHERE run_id = ? AND producer_node_id != ? " +
        "ORDER BY recorded_at ASC, rowid ASC",
    )
    .all(runId, AIRLOCK_TAINT_PRODUCER_SENTINEL) as NodeArtifactConsumeRow[];
}

function readSpecDeltaProposalRow(
  database: Database.Database,
  proposalId: string,
): SpecDeltaProposalRow | null {
  const row = database
    .prepare(
      "SELECT proposal_id, run_id, source_attempt_id, node_id, base_contract_sha, delta_kind, rationale, " +
        "patch_json, status, resolved_by, created_at, resolved_at FROM spec_delta_proposals WHERE proposal_id = ?",
    )
    .get(proposalId) as SpecDeltaProposalRow | undefined;
  return row === undefined ? null : row;
}

function listSpecDeltaProposalRows(
  database: Database.Database,
  runId: string,
): SpecDeltaProposalRow[] {
  return database
    .prepare(
      "SELECT proposal_id, run_id, source_attempt_id, node_id, base_contract_sha, delta_kind, rationale, " +
        "patch_json, status, resolved_by, created_at, resolved_at FROM spec_delta_proposals WHERE run_id = ? " +
        "ORDER BY created_at ASC, rowid ASC",
    )
    .all(runId) as SpecDeltaProposalRow[];
}

function listProviderRecords(database: Database.Database): ProviderQuarantineRecord[] {
  return listProviderQuarantineRows(database).map(toProviderQuarantineRecord);
}

function listAttemptRecords(database: Database.Database, runId: string): ExecutionAttemptRecord[] {
  return listExecutionAttemptRows(database, runId).map(toExecutionAttemptRecord);
}

function listArtifactConsumptionRecords(
  database: Database.Database,
  runId: string,
): NodeArtifactConsumeRecord[] {
  return listArtifactConsumptionRows(database, runId).map(toNodeArtifactConsumeRecord);
}

function listSpecDeltaProposalRecords(
  database: Database.Database,
  runId: string,
): SpecDeltaProposalRecord[] {
  return listSpecDeltaProposalRows(database, runId).map(toSpecDeltaProposalRecord);
}

function promoteExpiredQuarantinesInTransaction(database: Database.Database, now: number): string[] {
  const rows = database
    .prepare(
      "SELECT provider_group FROM provider_quarantine WHERE state = 'quarantined' AND " +
        "quarantined_until IS NOT NULL AND quarantined_until <= ? ORDER BY provider_group ASC",
    )
    .all(now) as Array<{ provider_group: string }>;
  if (rows.length > 0) {
    database
      .prepare(
        "UPDATE provider_quarantine SET state = 'probing', quarantined_until = NULL, updated_at = ? " +
          "WHERE state = 'quarantined' AND quarantined_until IS NOT NULL AND quarantined_until <= ?",
      )
      .run(now, now);
  }
  return rows.map(row => row.provider_group).sort();
}

function isNodeTaintedInDatabase(database: Database.Database, runId: string, nodeId: string): boolean {
  const sentinelRow = database
    .prepare(
      "SELECT 1 AS present FROM node_artifact_consumes WHERE run_id = ? AND producer_node_id = ? " +
        "AND consumer_node_id = ? LIMIT 1",
    )
    .get(runId, AIRLOCK_TAINT_PRODUCER_SENTINEL, nodeId) as { present: number } | undefined;
  if (sentinelRow !== undefined) {
    return true;
  }
  const attemptRow = database
    .prepare(
      "SELECT 1 AS present FROM execution_attempts WHERE run_id = ? AND node_id = ? " +
        "AND status = 'quarantined_taint' LIMIT 1",
    )
    .get(runId, nodeId) as { present: number } | undefined;
  return attemptRow !== undefined;
}

export function createExecutionPoolSqliteRepo(
  bb: BbPluginApi,
  options?: ExecutionPoolSqliteRepoOptions,
): ExecutionPoolSqliteRepo {
  const logger = options?.logger ?? createLogger("ExecutionPoolSqliteRepo");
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
      ];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "Execution pool SQLite migrations applied", {
        statementCount: statements.length,
        executionPoolStatementCount: EXECUTION_POOL_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logSqlError("migrate", "Failed to migrate execution pool SQLite schema", error);
      throw error;
    }
  }

  function runExists(runId: string): boolean {
    try {
      const row = ensureDb()
        .prepare("SELECT 1 AS present FROM dag_runs WHERE run_id = ? LIMIT 1")
        .get(runId) as { present: number } | undefined;
      return row !== undefined;
    } catch (error) {
      logSqlError("runExists", "Failed to check DAG run existence", error, { runId });
      throw error;
    }
  }

  function ensureProviders(
    providerGroups: readonly string[],
    nowMs?: number,
  ): ProviderQuarantineRecord[] {
    try {
      const database = ensureDb();
      const now = nowMs ?? nowFn();
      const records = database
        .transaction((): ProviderQuarantineRecord[] => {
          const insertMissing = database.prepare(
            "INSERT OR IGNORE INTO provider_quarantine (provider_group, state, failure_reason, recent_delivered, " +
              "recent_failed, quarantined_until, updated_at) VALUES (?, 'healthy', NULL, 0.0, 0.0, NULL, ?)",
          );
          for (const providerGroup of new Set(providerGroups)) {
            insertMissing.run(providerGroup, now);
          }
          return listProviderRecords(database);
        })
        .immediate();
      logger.info("ensureProviders", "Provider quarantine rows ensured", {
        requestedCount: new Set(providerGroups).size,
        providerCount: records.length,
      });
      return records;
    } catch (error) {
      logSqlError("ensureProviders", "Failed to ensure provider quarantine rows", error, {
        providerCount: providerGroups.length,
      });
      throw error;
    }
  }

  function listProviders(): ProviderQuarantineRecord[] {
    try {
      return listProviderRecords(ensureDb());
    } catch (error) {
      logSqlError("listProviders", "Failed to list provider quarantine rows", error);
      throw error;
    }
  }

  function promoteExpiredQuarantines(nowMs?: number): string[] {
    try {
      const database = ensureDb();
      const now = nowMs ?? nowFn();
      const promoted = database
        .transaction((): string[] => promoteExpiredQuarantinesInTransaction(database, now))
        .immediate();
      logger.info("promoteExpiredQuarantines", "Expired provider quarantines promoted", {
        promotedCount: promoted.length,
      });
      return promoted;
    } catch (error) {
      logSqlError("promoteExpiredQuarantines", "Failed to promote expired provider quarantines", error);
      throw error;
    }
  }

  function createAttempt(input: CreateExecutionAttemptInput): ExecutionAttemptRecord {
    try {
      const database = ensureDb();
      const now = input.nowMs ?? nowFn();
      const attemptId = "att_" + randomUUID();
      const fencingToken = randomBytes(16).toString("hex");
      const attempt = database
        .transaction((): ExecutionAttemptRecord => {
          database
            .prepare(
              "UPDATE execution_attempts SET status = 'failover', ended_at = ?, termination_reason = 'superseded_by_new_attempt' " +
                "WHERE run_id = ? AND node_id = ? AND status IN ('queued', 'running')",
            )
            .run(now, input.runId, input.nodeId);
          if (input.maxActiveSeats !== undefined) {
            const activeSeatRow = database
              .prepare("SELECT COUNT(*) AS count FROM execution_attempts WHERE run_id = ? AND status = 'running'")
              .get(input.runId) as { count: number };
            if (activeSeatRow.count >= input.maxActiveSeats) {
              throw new WorkerSeatsExhaustedError();
            }
          }
          const attemptNumberRow = database
            .prepare(
              "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_attempt_number FROM execution_attempts " +
                "WHERE run_id = ? AND node_id = ?",
            )
            .get(input.runId, input.nodeId) as { next_attempt_number: number };
          database
            .prepare(
              "INSERT INTO execution_attempts (attempt_id, run_id, node_id, wave_index, attempt_number, " +
                "fencing_token, is_pilot, provider_group, model_id, worktree_path, branch_name, base_sha, status, " +
                "last_heartbeat_at, started_at, ended_at, termination_reason) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, NULL)",
            )
            .run(
              attemptId,
              input.runId,
              input.nodeId,
              input.waveIndex,
              attemptNumberRow.next_attempt_number,
              fencingToken,
              input.isPilot ? 1 : 0,
              input.providerGroup,
              input.modelId,
              input.worktreePath,
              input.branchName,
              input.baseSha,
              now,
              now,
            );
          database
            .prepare(
              "INSERT OR IGNORE INTO provider_quarantine (provider_group, state, failure_reason, recent_delivered, " +
                "recent_failed, quarantined_until, updated_at) VALUES (?, 'healthy', NULL, 0.0, 0.0, NULL, ?)",
            )
            .run(input.providerGroup, now);
          const row = readExecutionAttemptRow(database, attemptId);
          if (row === null) {
            throw new Error("execution attempt insert did not produce a readable row");
          }
          return toExecutionAttemptRecord(row);
        })
        .immediate();
      logger.info("createAttempt", "Execution attempt created", {
        attemptId: attempt.attemptId,
        runId: attempt.runId,
        nodeId: attempt.nodeId,
        attemptNumber: attempt.attemptNumber,
        providerGroup: attempt.providerGroup,
      });
      return attempt;
    } catch (error) {
      logSqlError("createAttempt", "Failed to create execution attempt", error, {
        runId: input.runId,
        nodeId: input.nodeId,
        providerGroup: input.providerGroup,
      });
      throw error;
    }
  }

  function getAttempt(attemptId: string): ExecutionAttemptRecord | null {
    try {
      const row = readExecutionAttemptRow(ensureDb(), attemptId);
      return row === null ? null : toExecutionAttemptRecord(row);
    } catch (error) {
      logSqlError("getAttempt", "Failed to read execution attempt", error, { attemptId });
      throw error;
    }
  }

  function listAttempts(runId: string): ExecutionAttemptRecord[] {
    try {
      return listAttemptRecords(ensureDb(), runId);
    } catch (error) {
      logSqlError("listAttempts", "Failed to list execution attempts", error, { runId });
      throw error;
    }
  }

  function getCompiledWaveContext(runId: string, waveIndex: number, nodeId: string): CompiledWaveContext {
    try {
      const database = ensureDb();
      const compiledCountRow = database
        .prepare(
          "SELECT (SELECT COUNT(*) FROM dag_waves WHERE run_id = ?) + " +
            "(SELECT COUNT(*) FROM dag_nodes WHERE run_id = ?) AS count",
        )
        .get(runId, runId) as { count: number };
      const waveRow = database
        .prepare("SELECT pilot_node_id FROM dag_waves WHERE run_id = ? AND wave_index = ?")
        .get(runId, waveIndex) as { pilot_node_id: string } | undefined;
      const nodeRow = database
        .prepare("SELECT 1 AS present FROM dag_nodes WHERE run_id = ? AND wave_index = ? AND node_id = ? LIMIT 1")
        .get(runId, waveIndex, nodeId) as { present: number } | undefined;
      return {
        hasCompiledDag: compiledCountRow.count > 0,
        waveExists: waveRow !== undefined,
        nodeExists: nodeRow !== undefined,
        pilotNodeId: waveRow?.pilot_node_id ?? null,
      };
    } catch (error) {
      logSqlError("getCompiledWaveContext", "Failed to read compiled wave dispatch context", error, {
        runId,
        waveIndex,
        nodeId,
      });
      throw error;
    }
  }

  function getWavePilotState(runId: string, waveIndex: number): WavePilotState {
    try {
      const database = ensureDb();
      const waveRow = database
        .prepare("SELECT pilot_node_id FROM dag_waves WHERE run_id = ? AND wave_index = ?")
        .get(runId, waveIndex) as { pilot_node_id: string } | undefined;
      let pilotNodeId = waveRow?.pilot_node_id ?? null;
      if (pilotNodeId === null) {
        const pilotAttemptRow = database
          .prepare(
            "SELECT node_id FROM execution_attempts WHERE run_id = ? AND wave_index = ? AND is_pilot = 1 " +
              "ORDER BY started_at ASC, rowid ASC LIMIT 1",
          )
          .get(runId, waveIndex) as { node_id: string } | undefined;
        pilotNodeId = pilotAttemptRow?.node_id ?? null;
      }
      if (pilotNodeId === null) {
        return { pilotNodeId: null, pilotClosed: false };
      }
      const latestPilotAttemptRow = database
        .prepare(
          "SELECT status FROM execution_attempts WHERE run_id = ? AND wave_index = ? AND node_id = ? " +
            "ORDER BY attempt_number DESC, started_at DESC, rowid DESC LIMIT 1",
        )
        .get(runId, waveIndex, pilotNodeId) as { status: string } | undefined;
      const pilotClosed = latestPilotAttemptRow?.status === "completed" &&
        !isNodeTaintedInDatabase(database, runId, pilotNodeId);
      return { pilotNodeId, pilotClosed };
    } catch (error) {
      logSqlError("getWavePilotState", "Failed to read wave-scoped pilot state", error, { runId, waveIndex });
      throw error;
    }
  }

  function listTaintedNodeIds(runId: string): string[] {
    try {
      const rows = ensureDb()
        .prepare(
          "SELECT consumer_node_id AS node_id FROM node_artifact_consumes WHERE run_id = ? AND producer_node_id = ? " +
            "UNION SELECT node_id FROM execution_attempts WHERE run_id = ? AND status = 'quarantined_taint' " +
            "ORDER BY node_id ASC",
        )
        .all(runId, AIRLOCK_TAINT_PRODUCER_SENTINEL, runId) as Array<{ node_id: string }>;
      return rows.map(row => row.node_id);
    } catch (error) {
      logSqlError("listTaintedNodeIds", "Failed to list durable Airlock-tainted nodes", error, { runId });
      throw error;
    }
  }

  function incrementProviderDelivered(
    database: Database.Database,
    providerGroup: string,
    updatedAt: number,
  ): void {
    database
      .prepare(
        "INSERT INTO provider_quarantine (provider_group, state, failure_reason, recent_delivered, recent_failed, " +
          "quarantined_until, updated_at) VALUES (?, 'healthy', NULL, 1.0, 0.0, NULL, ?) " +
          "ON CONFLICT(provider_group) DO UPDATE SET recent_delivered = recent_delivered + 1, " +
          "state = CASE WHEN provider_quarantine.state = 'quarantined' AND provider_quarantine.quarantined_until IS NOT NULL " +
          "AND provider_quarantine.quarantined_until > excluded.updated_at THEN provider_quarantine.state ELSE 'healthy' END, " +
          "failure_reason = CASE WHEN provider_quarantine.state = 'quarantined' AND provider_quarantine.quarantined_until IS NOT NULL " +
          "AND provider_quarantine.quarantined_until > excluded.updated_at THEN provider_quarantine.failure_reason ELSE NULL END, " +
          "quarantined_until = CASE WHEN provider_quarantine.state = 'quarantined' AND provider_quarantine.quarantined_until IS NOT NULL " +
          "AND provider_quarantine.quarantined_until > excluded.updated_at THEN provider_quarantine.quarantined_until ELSE NULL END, " +
          "updated_at = excluded.updated_at",
      )
      .run(providerGroup, updatedAt);
  }

  function incrementProviderFailed(
    database: Database.Database,
    providerGroup: string,
    updatedAt: number,
  ): void {
    database
      .prepare(
        "INSERT INTO provider_quarantine (provider_group, state, failure_reason, recent_delivered, recent_failed, " +
          "quarantined_until, updated_at) VALUES (?, 'healthy', NULL, 0.0, 1.0, NULL, ?) " +
          "ON CONFLICT(provider_group) DO UPDATE SET recent_failed = recent_failed + 1, updated_at = excluded.updated_at",
      )
      .run(providerGroup, updatedAt);
  }

  function updateAttemptWithFencingToken(
    input: UpdateAttemptWithFencingTokenInput,
  ): UpdateAttemptWithFencingTokenResult {
    try {
      const database = ensureDb();
      const heartbeatAt = input.heartbeatAt ?? nowFn();
      const result = database
        .transaction((): UpdateAttemptWithFencingTokenResult => {
          const row = readExecutionAttemptRow(database, input.attemptId);
          if (row === null) {
            return { ok: false, reason: "attempt_not_found", attempt: null };
          }
          if (!verifyFencingTokenMatch(row.fencing_token, input.fencingToken)) {
            return { ok: false, reason: "fencing_token_mismatch", attempt: null };
          }
          const existing = toExecutionAttemptRecord(row);
          if (isTerminalAttemptStatus(existing.status)) {
            return { ok: false, reason: "attempt_already_terminal", attempt: existing };
          }
          if (existing.status !== "running") {
            return { ok: false, reason: "invalid_status_transition", attempt: existing };
          }
          const maxAttemptRow = database
            .prepare(
              "SELECT COALESCE(MAX(attempt_number), 0) AS max_attempt_number FROM execution_attempts " +
                "WHERE run_id = ? AND node_id = ?",
            )
            .get(existing.runId, existing.nodeId) as { max_attempt_number: number };
          if (existing.attemptNumber < maxAttemptRow.max_attempt_number) {
            return { ok: false, reason: "fencing_token_superseded", attempt: existing };
          }
          if (input.nextStatus !== undefined && input.nextStatus !== "completed" && input.nextStatus !== "failed") {
            return { ok: false, reason: "invalid_status_transition", attempt: existing };
          }

          const nextStatus = input.nextStatus ?? existing.status;
          const nextTerminationReason = input.terminationReason === undefined
            ? existing.terminationReason
            : input.terminationReason;
          const nextEndedAt = isTerminalAttemptStatus(nextStatus) ? heartbeatAt : existing.endedAt;
          const updateResult = database
            .prepare(
              "UPDATE execution_attempts SET last_heartbeat_at = ?, status = ?, ended_at = ?, termination_reason = ? " +
                "WHERE attempt_id = ? AND fencing_token = ?",
            )
            .run(
              heartbeatAt,
              nextStatus,
              nextEndedAt,
              nextTerminationReason,
              input.attemptId,
              input.fencingToken,
            );
          if (updateResult.changes !== 1) {
            return { ok: false, reason: "fencing_token_mismatch", attempt: null };
          }

          if (isTerminalAttemptStatus(nextStatus) && nextStatus === "completed") {
            incrementProviderDelivered(database, existing.providerGroup, heartbeatAt);
          } else if (isTerminalAttemptStatus(nextStatus) && nextStatus === "failed") {
            incrementProviderFailed(database, existing.providerGroup, heartbeatAt);
          }

          const updatedRow = readExecutionAttemptRow(database, input.attemptId);
          if (updatedRow === null) {
            throw new Error("execution attempt update did not produce a readable row");
          }
          return { ok: true, attempt: toExecutionAttemptRecord(updatedRow) };
        })
        .immediate();
      logger.info("updateAttemptWithFencingToken", "Execution attempt fencing-token update evaluated", {
        attemptId: input.attemptId,
        ok: result.ok,
        reason: result.ok === false ? result.reason : null,
        nextStatus: result.attempt?.status ?? null,
      });
      return result;
    } catch (error) {
      logSqlError("updateAttemptWithFencingToken", "Failed to update execution attempt with fencing token", error, {
        attemptId: input.attemptId,
      });
      throw error;
    }
  }

  function upsertQuarantinedProvider(
    database: Database.Database,
    input: QuarantineProviderAndFailoverInput,
    now: number,
  ): void {
    database
      .prepare(
        "INSERT INTO provider_quarantine (provider_group, state, failure_reason, recent_delivered, recent_failed, " +
          "quarantined_until, updated_at) VALUES (?, 'quarantined', ?, 0.0, 1.0, ?, ?) " +
          "ON CONFLICT(provider_group) DO UPDATE SET state = 'quarantined', failure_reason = excluded.failure_reason, " +
          "recent_failed = recent_failed + 1, quarantined_until = excluded.quarantined_until, " +
          "updated_at = excluded.updated_at",
      )
      .run(input.providerGroup, input.failureReason, input.quarantinedUntilMs, now);
  }

  function quarantineProviderAndFailoverInTransaction(
    database: Database.Database,
    input: QuarantineProviderAndFailoverInput,
    now: number,
  ): QuarantineProviderAndFailoverResult {
    const updateResult = database
      .prepare(
        "UPDATE execution_attempts SET status = ?, ended_at = ?, termination_reason = ? " +
          "WHERE attempt_id = ? AND status = 'running'",
      )
      .run(input.nextStatus, now, input.terminationReason ?? null, input.attemptId);
    upsertQuarantinedProvider(database, input, now);
    const updatedRow = updateResult.changes === 1
      ? readExecutionAttemptRow(database, input.attemptId)
      : null;
    const providerRow = readProviderQuarantineRow(database, input.providerGroup);
    if (providerRow === null) {
      throw new Error("provider quarantine upsert did not produce a readable row");
    }
    return {
      updatedAttempt: updatedRow === null ? null : toExecutionAttemptRecord(updatedRow),
      provider: toProviderQuarantineRecord(providerRow),
    };
  }

  function quarantineProviderAndFailover(
    input: QuarantineProviderAndFailoverInput,
  ): QuarantineProviderAndFailoverResult {
    try {
      const database = ensureDb();
      const now = input.nowMs ?? nowFn();
      const result = database
        .transaction((): QuarantineProviderAndFailoverResult =>
          quarantineProviderAndFailoverInTransaction(database, input, now))
        .immediate();
      logger.info("quarantineProviderAndFailover", "Provider quarantined and attempt failover evaluated", {
        attemptId: input.attemptId,
        providerGroup: input.providerGroup,
        updatedAttempt: result.updatedAttempt !== null,
        nextStatus: input.nextStatus,
      });
      return result;
    } catch (error) {
      logSqlError("quarantineProviderAndFailover", "Failed to quarantine provider and fail over attempt", error, {
        attemptId: input.attemptId,
        providerGroup: input.providerGroup,
      });
      throw error;
    }
  }

  function applyWatchdogTickAtomically(input: ApplyWatchdogTickAtomicallyInput): string[] {
    try {
      const database = ensureDb();
      const promoted = database
        .transaction((): string[] => {
          const promotedGroups = promoteExpiredQuarantinesInTransaction(database, input.nowMs);
          for (const action of input.actions) {
            if (action.action !== "quarantine_and_failover") {
              continue;
            }
            if (action.failureReason === null || action.quarantinedUntil === null) {
              throw new Error("quarantine watchdog action is missing failure evidence or deadline");
            }
            quarantineProviderAndFailoverInTransaction(database, {
              attemptId: action.attemptId,
              providerGroup: action.providerGroup,
              failureReason: action.failureReason,
              quarantinedUntilMs: action.quarantinedUntil,
              nextStatus: action.probeState === "stalled_90s" ? "stalled" : "failover",
              terminationReason: action.probeState,
              nowMs: input.nowMs,
            }, input.nowMs);
          }
          return promotedGroups;
        })
        .immediate();
      logger.info("applyWatchdogTickAtomically", "Watchdog tick actions applied atomically", {
        actionCount: input.actions.length,
        promotedCount: promoted.length,
      });
      return promoted;
    } catch (error) {
      logSqlError("applyWatchdogTickAtomically", "Failed to apply watchdog tick atomically", error, {
        actionCount: input.actions.length,
      });
      throw error;
    }
  }

  function recordArtifactConsumption(
    input: RecordArtifactConsumptionInput,
  ): NodeArtifactConsumeRecord {
    try {
      const database = ensureDb();
      const now = input.nowMs ?? nowFn();
      const record = database
        .transaction((): NodeArtifactConsumeRecord => {
          database
            .prepare(
              "INSERT OR IGNORE INTO node_artifact_consumes (edge_id, run_id, consumer_node_id, producer_node_id, " +
                "artifact_sha, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run(
              "edge_" + randomUUID(),
              input.runId,
              input.consumerNodeId,
              input.producerNodeId,
              input.artifactSha,
              now,
            );
          const row = readArtifactConsumptionRow(database, input);
          if (row === null) {
            throw new Error("artifact consumption upsert did not produce a readable row");
          }
          return toNodeArtifactConsumeRecord(row);
        })
        .immediate();
      logger.info("recordArtifactConsumption", "Artifact consumption recorded", {
        edgeId: record.edgeId,
        runId: record.runId,
        consumerNodeId: record.consumerNodeId,
        producerNodeId: record.producerNodeId,
      });
      return record;
    } catch (error) {
      logSqlError("recordArtifactConsumption", "Failed to record artifact consumption", error, {
        runId: input.runId,
        consumerNodeId: input.consumerNodeId,
        producerNodeId: input.producerNodeId,
      });
      throw error;
    }
  }

  function listArtifactConsumptions(runId: string): NodeArtifactConsumeRecord[] {
    try {
      return listArtifactConsumptionRecords(ensureDb(), runId);
    } catch (error) {
      logSqlError("listArtifactConsumptions", "Failed to list artifact consumptions", error, { runId });
      throw error;
    }
  }

  function quarantineTaintedNodeAttempts(
    runId: string,
    quarantinedNodeIds: readonly string[],
    reason: string,
    nowMs?: number,
  ): string[] {
    try {
      const database = ensureDb();
      const now = nowMs ?? nowFn();
      const nodeIds = [...new Set(quarantinedNodeIds)];
      if (nodeIds.length === 0) {
        return [];
      }
      const quarantinedAttemptIds = database
        .transaction((): string[] => {
          const placeholders = nodeIds.map(() => "?").join(", ");
          const rows = database
            .prepare(
              "SELECT attempt_id FROM execution_attempts WHERE run_id = ? AND status IN ('queued', 'running') " +
                "AND node_id IN (" + placeholders + ") ORDER BY attempt_id ASC",
            )
            .all(runId, ...nodeIds) as Array<{ attempt_id: string }>;
          if (rows.length > 0) {
            database
              .prepare(
                "UPDATE execution_attempts SET status = 'quarantined_taint', ended_at = ?, termination_reason = ? " +
                  "WHERE run_id = ? AND status IN ('queued', 'running') AND node_id IN (" + placeholders + ")",
              )
              .run(now, reason, runId, ...nodeIds);
          }
          const insertTaintSentinel = database.prepare(
            "INSERT OR IGNORE INTO node_artifact_consumes (edge_id, run_id, consumer_node_id, producer_node_id, " +
              "artifact_sha, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
          );
          for (const nodeId of nodeIds) {
            insertTaintSentinel.run(
              "edge_" + randomUUID(),
              runId,
              nodeId,
              AIRLOCK_TAINT_PRODUCER_SENTINEL,
              reason,
              now,
            );
          }
          return rows.map(row => row.attempt_id).sort();
        })
        .immediate();
      logger.info("quarantineTaintedNodeAttempts", "Tainted node attempts quarantined", {
        runId,
        quarantinedCount: quarantinedAttemptIds.length,
        nodeCount: nodeIds.length,
      });
      return quarantinedAttemptIds;
    } catch (error) {
      logSqlError("quarantineTaintedNodeAttempts", "Failed to quarantine tainted node attempts", error, {
        runId,
        nodeCount: quarantinedNodeIds.length,
      });
      throw error;
    }
  }

  function insertSpecDeltaProposal(input: InsertSpecDeltaProposalInput): SpecDeltaProposalRecord {
    try {
      const database = ensureDb();
      const now = input.nowMs ?? nowFn();
      const proposalId = "spdelta_" + randomUUID();
      const proposal = database
        .transaction((): SpecDeltaProposalRecord => {
          database
            .prepare(
              "INSERT INTO spec_delta_proposals (proposal_id, run_id, source_attempt_id, node_id, base_contract_sha, " +
                "delta_kind, rationale, patch_json, status, resolved_by, created_at, resolved_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)",
            )
            .run(
              proposalId,
              input.runId,
              input.sourceAttemptId,
              input.nodeId,
              input.baseContractSha,
              input.deltaKind,
              input.rationale,
              stringifyJson(input.patch),
              now,
            );
          const row = readSpecDeltaProposalRow(database, proposalId);
          if (row === null) {
            throw new Error("spec delta proposal insert did not produce a readable row");
          }
          return toSpecDeltaProposalRecord(row);
        })
        .immediate();
      logger.info("insertSpecDeltaProposal", "Spec delta proposal inserted", {
        proposalId: proposal.proposalId,
        runId: proposal.runId,
        sourceAttemptId: proposal.sourceAttemptId,
        deltaKind: proposal.deltaKind,
      });
      return proposal;
    } catch (error) {
      logSqlError("insertSpecDeltaProposal", "Failed to insert spec delta proposal", error, {
        runId: input.runId,
        sourceAttemptId: input.sourceAttemptId,
        deltaKind: input.deltaKind,
      });
      throw error;
    }
  }

  function getSpecDeltaProposal(proposalId: string): SpecDeltaProposalRecord | null {
    try {
      const row = readSpecDeltaProposalRow(ensureDb(), proposalId);
      return row === null ? null : toSpecDeltaProposalRecord(row);
    } catch (error) {
      logSqlError("getSpecDeltaProposal", "Failed to read spec delta proposal", error, { proposalId });
      throw error;
    }
  }

  function resolveSpecDeltaProposal(
    input: ResolveSpecDeltaProposalInput,
  ): ResolveSpecDeltaProposalResult {
    try {
      const database = ensureDb();
      const now = input.nowMs ?? nowFn();
      const result = database
        .transaction((): ResolveSpecDeltaProposalResult => {
          const existingRow = readSpecDeltaProposalRow(database, input.proposalId);
          if (existingRow === null) {
            return { ok: false, reason: "proposal_not_found", proposal: null };
          }
          const existing = toSpecDeltaProposalRecord(existingRow);
          if (existing.status !== "pending") {
            return { ok: false, reason: "proposal_already_resolved", proposal: existing };
          }
          const updateResult = database
            .prepare(
              "UPDATE spec_delta_proposals SET status = ?, resolved_by = ?, resolved_at = ? " +
                "WHERE proposal_id = ? AND status = 'pending'",
            )
            .run(input.status, input.resolvedBy, now, input.proposalId);
          if (updateResult.changes !== 1) {
            const racedRow = readSpecDeltaProposalRow(database, input.proposalId);
            return {
              ok: false,
              reason: "proposal_already_resolved",
              proposal: racedRow === null ? null : toSpecDeltaProposalRecord(racedRow),
            };
          }
          const updatedRow = readSpecDeltaProposalRow(database, input.proposalId);
          if (updatedRow === null) {
            throw new Error("spec delta proposal resolution did not produce a readable row");
          }
          return { ok: true, proposal: toSpecDeltaProposalRecord(updatedRow) };
        })
        .immediate();
      logger.info("resolveSpecDeltaProposal", "Spec delta proposal resolution evaluated", {
        proposalId: input.proposalId,
        ok: result.ok,
        reason: result.ok === false ? result.reason : null,
        status: result.proposal?.status ?? null,
      });
      return result;
    } catch (error) {
      logSqlError("resolveSpecDeltaProposal", "Failed to resolve spec delta proposal", error, {
        proposalId: input.proposalId,
      });
      throw error;
    }
  }

  function listSpecDeltaProposals(runId: string): SpecDeltaProposalRecord[] {
    try {
      return listSpecDeltaProposalRecords(ensureDb(), runId);
    } catch (error) {
      logSqlError("listSpecDeltaProposals", "Failed to list spec delta proposals", error, { runId });
      throw error;
    }
  }

  function countActiveSeats(database: Database.Database, runId: string): number {
    const row = database
      .prepare("SELECT COUNT(*) AS count FROM execution_attempts WHERE run_id = ? AND status = 'running'")
      .get(runId) as { count: number };
    return row.count;
  }

  function countActiveReviewSlots(database: Database.Database, runId: string): number {
    const row = database
      .prepare(
        "SELECT COUNT(*) AS count FROM execution_attempts " +
          "INNER JOIN (SELECT node_id, MAX(attempt_number) AS max_attempt_number FROM execution_attempts " +
          "WHERE run_id = ? GROUP BY node_id) latest ON latest.node_id = execution_attempts.node_id " +
          "AND latest.max_attempt_number = execution_attempts.attempt_number " +
          "WHERE execution_attempts.run_id = ? AND execution_attempts.status = 'completed' " +
          "AND NOT EXISTS (SELECT 1 FROM dag_nodes WHERE dag_nodes.run_id = execution_attempts.run_id " +
          "AND dag_nodes.node_id = execution_attempts.node_id AND dag_nodes.status = 'file_closed') " +
          "AND NOT EXISTS (SELECT 1 FROM artifact_receipts WHERE artifact_receipts.run_id = execution_attempts.run_id " +
          "AND artifact_receipts.node_id = execution_attempts.node_id AND artifact_receipts.superseded = 0 " +
          "AND artifact_receipts.status = 'verified' AND artifact_receipts.can_close_file = 1) " +
          "AND NOT EXISTS (SELECT 1 FROM artifact_receipts WHERE artifact_receipts.run_id = execution_attempts.run_id " +
          "AND artifact_receipts.node_id = execution_attempts.node_id AND artifact_receipts.superseded = 1 " +
          "AND artifact_receipts.status = 'verified' AND artifact_receipts.can_close_file = 1 " +
          "AND artifact_receipts.created_at >= COALESCE(execution_attempts.ended_at, 0))",
      )
      .get(runId, runId) as { count: number };
    return row.count;
  }

  function getPoolSnapshot(
    runId: string,
    limits?: Partial<PoolSchedulerLimits>,
  ): ExecGetPoolStatusOutput {
    try {
      const database = ensureDb();
      const latestWaveRow = database
        .prepare(
          "SELECT MAX(wave_index) AS wave_index FROM (" +
            "SELECT wave_index FROM dag_waves WHERE run_id = ? UNION " +
            "SELECT wave_index FROM execution_attempts WHERE run_id = ?)",
        )
        .get(runId, runId) as { wave_index: number | null };
      const pilotState = latestWaveRow.wave_index === null
        ? { pilotNodeId: null, pilotClosed: false }
        : getWavePilotState(runId, latestWaveRow.wave_index);
      return execGetPoolStatusOutputSchema.parse({
        runId,
        limits: resolvePoolSchedulerLimits(limits),
        activeSeats: countActiveSeats(database, runId),
        activeReviewSlots: countActiveReviewSlots(database, runId),
        pilotNodeId: pilotState.pilotNodeId,
        pilotClosed: pilotState.pilotClosed,
        attempts: listAttemptRecords(database, runId),
        providers: listProviderRecords(database),
        artifactEdges: listArtifactConsumptionRecords(database, runId),
        specDeltas: listSpecDeltaProposalRecords(database, runId),
      });
    } catch (error) {
      logSqlError("getPoolSnapshot", "Failed to build execution pool snapshot", error, { runId });
      throw error;
    }
  }

  return {
    migrate,
    runExists,
    ensureProviders,
    listProviders,
    promoteExpiredQuarantines,
    createAttempt,
    getAttempt,
    listAttempts,
    getCompiledWaveContext,
    getWavePilotState,
    listTaintedNodeIds,
    updateAttemptWithFencingToken,
    quarantineProviderAndFailover,
    applyWatchdogTickAtomically,
    recordArtifactConsumption,
    listArtifactConsumptions,
    quarantineTaintedNodeAttempts,
    insertSpecDeltaProposal,
    getSpecDeltaProposal,
    resolveSpecDeltaProposal,
    listSpecDeltaProposals,
    getPoolSnapshot,
  };
}
