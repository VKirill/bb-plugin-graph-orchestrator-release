import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  isValidGitCommitSha,
  councilSessionSummarySchema,
  specDocumentRecordSchema,
  specForkRecordSchema,
  specGetRunArtifactsOutputSchema,
  tddCommandSpecSchema,
  type AggregateRankEntry,
  type ArchonLayerRole,
  type ChairmanScopeTiers,
  type CouncilGateStage,
  type CouncilSessionStatus,
  type CouncilSessionSummary,
  type CouncilSessionSummaryInput,
  type ForkDiffSummary,
  type PlanCriticVerdict,
  type PrefixCacheStats,
  type ScopeTier,
  type SmartDagMutationKind,
  type SmartDagMutationOp,
  type SpecCriticVerdictStatus,
  type SpecDocumentRecord,
  type SpecForkRecord,
  type SpecGetRunArtifactsOutput,
  type StratifiedCouncilConfig,
  type TddCommandSpec,
  type TddFailFirstHostOutput,
  type TddLockStatus,
  type ValidationPromise,
  type SmartDagNodeDraft,
  type SpecRunGateStatus,
} from "@/src/contracts/spec-schemas";
import type { DagRunStatus, RouteKind } from "@/src/contracts/dag-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/modules/dag-engine/server";
import {
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { computeSmartDagContractSha, verifyDagPolicyDfa } from "@/src/modules/spec-planner";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { verifyTddReceiptEvidence } from "../../models/tdd-fail-first";

// Append-only SQLite DDL for the M4 spec planner. Concatenated after
// core-bridge (0), dag-engine (1..13), memory-hub (14..20), pm-room (21..24),
// and memory-hub-bitemporal (25..40), these seven statements occupy shared
// _bb_migrations indexes 41..47. Never reorder or edit shipped statements:
// the host records each statement hash and rejects changed or reused indexes.
export const SPEC_PLANNER_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS council_sessions (session_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, gate_stage TEXT NOT NULL, pipeline_config_json TEXT NOT NULL, chairman_model TEXT NOT NULL, status TEXT NOT NULL, label_map_json TEXT NOT NULL, aggregate_ranks_json TEXT NOT NULL DEFAULT '[]', synthesis_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS council_entries (entry_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES council_sessions(session_id) ON DELETE CASCADE, layer_index INTEGER NOT NULL, role TEXT NOT NULL, anon_label TEXT, model_id TEXT NOT NULL, prompt_hash TEXT NOT NULL, payload_json TEXT NOT NULL, parsed_ranking_json TEXT, token_usage_json TEXT NOT NULL DEFAULT '{}', cache_hit INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS spec_documents (spec_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, version INTEGER NOT NULL, spec_sha256 TEXT NOT NULL, scope_tier TEXT NOT NULL, spec_markdown_path TEXT NOT NULL, validation_contract_json TEXT NOT NULL, adr_ids_json TEXT NOT NULL DEFAULT '[]', critic_verdict TEXT NOT NULL DEFAULT 'pending', critic_report_json TEXT, tdd_lock_status TEXT NOT NULL DEFAULT 'pending', tdd_receipt_json TEXT, created_at INTEGER NOT NULL, UNIQUE(run_id, version))",
  "CREATE TABLE IF NOT EXISTS spec_forks (fork_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES dag_runs(run_id) ON DELETE CASCADE, parent_fork_id TEXT REFERENCES spec_forks(fork_id), forked_at_seq INTEGER NOT NULL DEFAULT 0, mutation_op TEXT NOT NULL, mutation_payload_json TEXT NOT NULL, resulting_contract_sha TEXT NOT NULL, diff_summary_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS llm_prefix_cache (prompt_hash TEXT PRIMARY KEY, model_id TEXT NOT NULL, response_json TEXT NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, origin_run_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_council_entries_session ON council_entries (session_id, layer_index)",
  "CREATE INDEX IF NOT EXISTS idx_spec_forks_run ON spec_forks (run_id, created_at)",
];

const SPEC_BASELINE_MODEL_ID = "__spec_baseline__";
const TDD_ATTEMPT_MODEL_ID = "__tdd_attempt__";

function specBaselinePromptHash(specId: string): string {
  return "spec-baseline:" + specId;
}

function tddAttemptPromptHash(specId: string): string {
  return "tdd-attempt:" + specId;
}

export interface SpecPlannerSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface CouncilEntryInput {
  entryId?: string;
  layerIndex: number;
  role: ArchonLayerRole;
  anonLabel?: string | null;
  modelId: string;
  promptHash: string;
  payload: unknown;
  parsedRanking?: readonly string[] | null;
  tokenUsage?: Record<string, unknown>;
  cacheHit?: boolean;
  createdAt?: number;
}

export interface SaveCouncilSessionWithEntriesParams {
  sessionId?: string;
  runId: string;
  gateStage: CouncilGateStage;
  pipelineConfig: StratifiedCouncilConfig;
  chairmanModel: string;
  status: CouncilSessionStatus;
  labelMap?: Record<string, string>;
  aggregateRanks?: readonly AggregateRankEntry[];
  synthesis?: ChairmanScopeTiers | null;
  entries: readonly CouncilEntryInput[];
  prefixCacheWrites?: readonly PutPrefixCacheParams[];
  createdAt?: number;
  updatedAt?: number;
}

export interface InsertSpecDocumentParams {
  specId?: string;
  runId: string;
  specSha256: string;
  scopeTier: ScopeTier;
  specMarkdownPath: string;
  validationContract: readonly ValidationPromise[];
  adrIds?: readonly string[];
  criticVerdict?: SpecCriticVerdictStatus;
  criticReport?: PlanCriticVerdict | null;
  tddLockStatus?: TddLockStatus;
  tddReceipt?: TddFailFirstHostOutput | null;
  published?: boolean;
  createdAt?: number;
}

export interface SpecPublicationState {
  published: boolean;
  baselineCommitSha: string | null;
}

export interface SpecLatestTddAttemptMeta {
  attemptSeq: number;
  expectedRegressionChecks: TddCommandSpec[] | null;
}

export interface InsertSpecForkParams {
  forkId?: string;
  runId: string;
  parentForkId?: string | null;
  parentNodes?: readonly SmartDagNodeDraft[];
  mutationOp?: SmartDagMutationKind;
  mutationPayload: SmartDagMutationOp;
  resultingContractSha: string;
  diffSummary: ForkDiffSummary;
  createdAt?: number;
}

export interface PrefixCacheRecord {
  promptHash: string;
  modelId: string;
  responseJson: string;
  inputTokens: number;
  outputTokens: number;
  originRunId: string;
  createdAt: number;
}

export interface PutPrefixCacheParams {
  promptHash: string;
  modelId: string;
  responseJson: string;
  inputTokens?: number;
  outputTokens?: number;
  originRunId: string;
  createdAt?: number;
}

export interface UpdateSpecCriticVerdictParams {
  specId: string;
  verdict: PlanCriticVerdict;
}

export interface UpdateSpecTddLockParams {
  specId: string;
  status: TddLockStatus;
  receipt: TddFailFirstHostOutput;
}

export interface UpdateSpecTddLockIfCurrentParams {
  runId: string;
  specId: string;
  expectedVersion: number;
  expectedSpecSha256: string;
  attemptSeq: number;
  startedAt: number;
  status: TddLockStatus;
  receipt: TddFailFirstHostOutput;
  boundContractSha?: string | null;
  boundSpecSha256?: string;
  boundWorkspaceRoot?: string;
  pinnedBaselineCommitSha?: string;
}

export interface DagRunMeta {
  runId: string;
  projectId: string;
  routeKind: RouteKind;
  status: DagRunStatus;
  contractSha: string | null;
  canonicalWorkspaceRoot: string | null;
  hostId: string | null;
}

export interface DagNodeSecurityState {
  nodeId: string;
  title: string;
  tracer: boolean;
  status: string;
  dependsOn: string[];
  ownsPaths: string[];
  specPromiseIds: string[];
}

export interface FeatureExecutionGateEvaluation {
  allowed: boolean;
  reasonCode: string;
  blockingReasons: string[];
}

export type FeatureExecutionGateSqliteReader = Pick<
  SpecPlannerSqliteRepo,
  | "getRunMeta"
  | "getLatestSpecDocument"
  | "listDagNodeSecurityStates"
  | "listSpecForks"
  | "hasPassingDfaEvidence"
> & {
  findLatestSpecForkForCompiledContract?: (runId: string, compiledContractSha: string) => SpecForkRecord | null;
  getSpecPublicationState?: (specId: string) => SpecPublicationState;
  getSpecBaselineCommit?: (specId: string) => string | null;
  getSpecExpectedRegressionChecks?: (specId: string) => TddCommandSpec[] | undefined;
  getSpecLatestTddAttemptMeta?: (specId: string) => SpecLatestTddAttemptMeta | null;
};

export interface SpecArtifactListOptions {
  limit?: number;
  offset?: number;
}

export interface SpecPlannerSqliteRepo {
  migrate(): void;
  saveCouncilSessionWithEntries(params: SaveCouncilSessionWithEntriesParams): CouncilSessionSummary;
  insertSpecDocument(params: InsertSpecDocumentParams): SpecDocumentRecord;
  deleteSpecDocument(specId: string): boolean;
  getSpecDocument(specId: string): SpecDocumentRecord | null;
  getLatestSpecDocument(runId: string): SpecDocumentRecord | null;
  updateSpecCriticVerdict(params: UpdateSpecCriticVerdictParams): SpecDocumentRecord | null;
  updateSpecTddLock(params: UpdateSpecTddLockParams): SpecDocumentRecord | null;
  updateSpecTddLockIfCurrent(params: UpdateSpecTddLockIfCurrentParams): SpecDocumentRecord | null;
  insertSpecFork(params: InsertSpecForkParams): SpecForkRecord;
  getSpecFork(forkId: string): SpecForkRecord | null;
  listSpecForks(runId: string): SpecForkRecord[];
  findLatestSpecForkForCompiledContract(runId: string, compiledContractSha: string): SpecForkRecord | null;
  getLatestCouncilSession(runId: string): CouncilSessionSummary | null;
  getRunMeta(runId: string): DagRunMeta | null;
  bindRunWorkspaceIfUnset(runId: string, canonicalWorkspaceRoot: string, hostId: string): void;
  listDagNodeSecurityStates(runId: string): DagNodeSecurityState[];
  hasPassingDfaEvidence(runId: string): boolean;
  evaluateFeatureExecutionGate(runId: string): FeatureExecutionGateEvaluation;
  getPrefixCache(promptHash: string): PrefixCacheRecord | null;
  putPrefixCache(params: PutPrefixCacheParams): void;
  saveSpecBaselineCommit(
    specId: string,
    runId: string,
    baselineCommitSha: string,
    metadata?: { workspaceRoot?: string; hostId?: string },
  ): void;
  getSpecBaselineCommit(specId: string): string | null;
  markSpecPublished(specId: string, runId: string, baselineCommitSha: string | null): void;
  getSpecPublicationState(specId: string): SpecPublicationState;
  registerTddAttempt(
    specId: string,
    runId: string,
    startedAt: number,
    expectedRegressionChecks?: readonly TddCommandSpec[],
  ): { attemptSeq: number };
  getSpecExpectedRegressionChecks(specId: string): TddCommandSpec[] | undefined;
  getSpecLatestTddAttemptMeta(specId: string): SpecLatestTddAttemptMeta | null;
  getRunSpecArtifacts(runId: string, options?: SpecArtifactListOptions): SpecGetRunArtifactsOutput;
}

interface CouncilSessionRow {
  session_id: string;
  run_id: string;
  gate_stage: string;
  pipeline_config_json: string;
  chairman_model: string;
  status: string;
  label_map_json: string;
  aggregate_ranks_json: string;
  synthesis_json: string | null;
  created_at: number;
  updated_at: number;
}

interface CouncilSessionAggregateRow extends CouncilSessionRow {
  entry_count: number;
  cache_hit_count: number;
}

interface SpecDocumentRow {
  spec_id: string;
  run_id: string;
  version: number;
  spec_sha256: string;
  scope_tier: string;
  spec_markdown_path: string;
  validation_contract_json: string;
  adr_ids_json: string;
  critic_verdict: string;
  critic_report_json: string | null;
  tdd_lock_status: string;
  tdd_receipt_json: string | null;
  created_at: number;
}

interface SpecForkRow {
  fork_id: string;
  run_id: string;
  parent_fork_id: string | null;
  forked_at_seq: number;
  mutation_op: string;
  mutation_payload_json: string;
  resulting_contract_sha: string;
  diff_summary_json: string;
  created_at: number;
}

interface PrefixCacheRow {
  prompt_hash: string;
  model_id: string;
  response_json: string;
  input_tokens: number;
  output_tokens: number;
  origin_run_id: string;
  created_at: number;
}

interface DagRunMetaRow {
  run_id: string;
  project_id: string;
  route_kind: string;
  status: string;
  contract_sha: string | null;
  workspace_root: string | null;
  host_id: string | null;
}

interface DagNodeSecurityRow {
  node_id: string;
  title: string;
  tracer: number;
  status: string;
  depends_on_json: string;
  owns_paths_json: string;
  spec_promise_ids_json: string;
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

function parseJson(value: string): unknown {
  return JSON.parse(value) as unknown;
}

function toCouncilSessionSummary(row: CouncilSessionAggregateRow): CouncilSessionSummary {
  const input: CouncilSessionSummaryInput = {
    sessionId: row.session_id,
    runId: row.run_id,
    gateStage: row.gate_stage as CouncilSessionSummaryInput["gateStage"],
    pipelineConfig: parseJson(row.pipeline_config_json) as CouncilSessionSummaryInput["pipelineConfig"],
    chairmanModel: row.chairman_model,
    status: row.status as CouncilSessionSummaryInput["status"],
    labelMap: parseJson(row.label_map_json) as Record<string, string>,
    aggregateRanks: parseJson(row.aggregate_ranks_json) as CouncilSessionSummaryInput["aggregateRanks"],
    synthesis: row.synthesis_json === null ? null : parseJson(row.synthesis_json) as CouncilSessionSummaryInput["synthesis"],
    entryCount: row.entry_count,
    cacheHitCount: row.cache_hit_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return councilSessionSummarySchema.parse(input);
}

function toSpecDocumentRecord(row: SpecDocumentRow): SpecDocumentRecord {
  return specDocumentRecordSchema.parse({
    specId: row.spec_id,
    runId: row.run_id,
    version: row.version,
    specSha256: row.spec_sha256,
    scopeTier: row.scope_tier,
    specMarkdownPath: row.spec_markdown_path,
    validationContract: parseJson(row.validation_contract_json),
    adrIds: parseJson(row.adr_ids_json),
    criticVerdict: row.critic_verdict,
    criticReport: row.critic_report_json === null ? null : parseJson(row.critic_report_json),
    tddLockStatus: row.tdd_lock_status,
    tddReceipt: row.tdd_receipt_json === null ? null : parseJson(row.tdd_receipt_json),
    createdAt: row.created_at,
  });
}

function toSpecForkRecord(row: SpecForkRow): SpecForkRecord {
  return specForkRecordSchema.parse({
    forkId: row.fork_id,
    runId: row.run_id,
    parentForkId: row.parent_fork_id,
    forkedAtSeq: row.forked_at_seq,
    mutationOp: row.mutation_op,
    mutationPayload: parseJson(row.mutation_payload_json),
    resultingContractSha: row.resulting_contract_sha,
    diffSummary: parseJson(row.diff_summary_json),
    createdAt: row.created_at,
  });
}

function toPrefixCacheRecord(row: PrefixCacheRow): PrefixCacheRecord {
  return {
    promptHash: row.prompt_hash,
    modelId: row.model_id,
    responseJson: row.response_json,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    originRunId: row.origin_run_id,
    createdAt: row.created_at,
  };
}

function readSpecDocumentRow(database: Database.Database, specId: string): SpecDocumentRow | null {
  const row = database
    .prepare(
      "SELECT spec_id, run_id, version, spec_sha256, scope_tier, spec_markdown_path, validation_contract_json, " +
        "adr_ids_json, critic_verdict, critic_report_json, tdd_lock_status, tdd_receipt_json, created_at " +
        "FROM spec_documents WHERE spec_id = ?",
    )
    .get(specId) as SpecDocumentRow | undefined;
  return row === undefined ? null : row;
}

function readLatestSpecDocumentRow(database: Database.Database, runId: string): SpecDocumentRow | null {
  const row = database
    .prepare(
      "SELECT spec_id, run_id, version, spec_sha256, scope_tier, spec_markdown_path, validation_contract_json, " +
        "adr_ids_json, critic_verdict, critic_report_json, tdd_lock_status, tdd_receipt_json, created_at " +
        "FROM spec_documents WHERE run_id = ? ORDER BY version DESC, created_at DESC LIMIT 1",
    )
    .get(runId) as SpecDocumentRow | undefined;
  return row === undefined ? null : row;
}

function readSpecForkRow(database: Database.Database, forkId: string): SpecForkRow | null {
  const row = database
    .prepare(
      "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
        "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks WHERE fork_id = ?",
    )
    .get(forkId) as SpecForkRow | undefined;
  return row === undefined ? null : row;
}

function readPrefixCacheRow(database: Database.Database, promptHash: string): PrefixCacheRow | null {
  const row = database
    .prepare(
      "SELECT prompt_hash, model_id, response_json, input_tokens, output_tokens, origin_run_id, created_at " +
        "FROM llm_prefix_cache WHERE prompt_hash = ?",
    )
    .get(promptHash) as PrefixCacheRow | undefined;
  return row === undefined ? null : row;
}

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (value === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function publicationStateFromPayload(payload: Record<string, unknown> | null): SpecPublicationState {
  const published = payload !== null && payload["published"] === true;
  if (!published) {
    return {
      published: false,
      baselineCommitSha: null,
    };
  }
  const baselineValue = payload["baselineCommitSha"];
  return {
    published: true,
    baselineCommitSha: typeof baselineValue === "string" && baselineValue.length > 0
      ? baselineValue
      : null,
  };
}

function nonnegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function trimTrailingWorkspaceSeparators(value: string): string {
  let normalized = value;
  while (normalized.length > 1 && (normalized.endsWith("/") || normalized.endsWith("\\"))) {
    if (/^[A-Za-z]:[\\/]$/.test(normalized)) {
      break;
    }
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeRemoteWorkspacePathForBinding(rawPath: string): string {
  const slashNormalized = rawPath.replace(/\\/g, "/");
  const leadingSlashRun = slashNormalized.match(/^\/+/)?.[0].length ?? 0;
  let normalized: string;
  if (leadingSlashRun > 0) {
    const leadingPrefix = leadingSlashRun > 1 ? "//" : "/";
    normalized = leadingPrefix + slashNormalized.slice(leadingSlashRun).replace(/\/{2,}/g, "/");
  } else {
    normalized = slashNormalized.replace(/\/{2,}/g, "/");
  }
  if (/^[A-Za-z]:\//.test(normalized)) {
    normalized = (normalized[0] as string).toLowerCase() + normalized.slice(1);
  }
  while (
    normalized.endsWith("/") &&
    normalized !== "/" &&
    !/^[a-z]:\/$/.test(normalized)
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function normalizeWorkspacePathForBinding(rawPath: string, hostId: string): string {
  if (hostId !== "local") {
    return normalizeRemoteWorkspacePathForBinding(rawPath);
  }
  let normalized: string;
  try {
    normalized = realpathSync.native(rawPath);
  } catch {
    normalized = path.resolve(rawPath);
  }
  return trimTrailingWorkspaceSeparators(normalized);
}

export function workspaceRootsEquivalent(
  expectedRoot: string,
  candidateRoot: string,
  hostId = "local",
): boolean {
  return normalizeWorkspacePathForBinding(expectedRoot, hostId) === normalizeWorkspacePathForBinding(candidateRoot, hostId);
}

export function canonicalizeWorkspaceRootForBinding(workspaceRoot: string, hostId = "local"): string {
  return normalizeWorkspacePathForBinding(workspaceRoot, hostId);
}

function pushGateReason(blockingReasons: string[], reason: string): void {
  if (!blockingReasons.includes(reason)) {
    blockingReasons.push(reason);
  }
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length &&
    rightSet.size === right.length &&
    left.every(value => rightSet.has(value));
}

interface BoundGraphDfaEvaluation {
  planningPassed: boolean;
  dispatchPassed: boolean;
  failureReason: string | null;
}

function compiledSnapshotNodesForContract(
  repo: FeatureExecutionGateSqliteReader,
  runId: string,
  activeContractSha: string,
): SmartDagNodeDraft[] | null {
  const directFork = repo.findLatestSpecForkForCompiledContract?.(runId, activeContractSha);
  if (directFork !== undefined) {
    const snapshotNodes = directFork?.diffSummary.snapshotNodes;
    return Array.isArray(snapshotNodes) && snapshotNodes.length > 0 ? snapshotNodes : null;
  }
  const forks = repo.listSpecForks(runId);
  for (let index = forks.length - 1; index >= 0; index -= 1) {
    const fork = forks[index];
    if (fork === undefined) {
      continue;
    }
    const snapshotNodes = fork.diffSummary.snapshotNodes;
    if (
      fork.diffSummary.compiledContractSha === activeContractSha &&
      Array.isArray(snapshotNodes) &&
      snapshotNodes.length > 0
    ) {
      return snapshotNodes;
    }
  }
  return null;
}

function evaluateBoundGraphDfa(
  repo: FeatureExecutionGateSqliteReader,
  runMeta: DagRunMeta,
  latestSpec: SpecDocumentRecord | null,
): BoundGraphDfaEvaluation {
  if (runMeta.contractSha === null) {
    return { planningPassed: false, dispatchPassed: false, failureReason: "dag_not_compiled" };
  }
  const snapshotNodes = compiledSnapshotNodesForContract(repo, runMeta.runId, runMeta.contractSha);
  if (snapshotNodes === null) {
    return { planningPassed: false, dispatchPassed: false, failureReason: "g3_fork_contract_mismatch" };
  }
  const activeNodeIds = repo.listDagNodeSecurityStates(runMeta.runId).map(node => node.nodeId);
  if (!sameStringSet(snapshotNodes.map(node => node.nodeId), activeNodeIds)) {
    return { planningPassed: false, dispatchPassed: false, failureReason: "g3_fork_contract_mismatch" };
  }
  const sharedInput = {
    routeKind: runMeta.routeKind,
    nodes: snapshotNodes,
    criticVerdict: latestSpec?.criticVerdict ?? ("pending" as const),
    tddLockStatus: latestSpec?.tddLockStatus ?? ("pending" as const),
  };
  const planning = verifyDagPolicyDfa({
    ...sharedInput,
    phase: "planning",
  });
  if (!planning.passed) {
    return { planningPassed: false, dispatchPassed: false, failureReason: "g3_dfa_not_passed" };
  }
  const dispatch = verifyDagPolicyDfa({
    ...sharedInput,
    phase: "dispatch",
  });
  return {
    planningPassed: true,
    dispatchPassed: dispatch.passed,
    failureReason: dispatch.passed ? null : "agentproof_dfa_failed",
  };
}

interface FeatureGateSurface {
  runMeta: DagRunMeta | null;
  latestSpec: SpecDocumentRecord | null;
  g2SpecReady: boolean;
  g3DfaPassed: boolean;
  g4CriticApproved: boolean;
  tddRedConfirmed: boolean;
  dispatchDfaPassed: boolean;
  executionUnlocked: boolean;
  blockingReasons: string[];
}

function evaluateFeatureGateSurface(repo: FeatureExecutionGateSqliteReader, runId: string): FeatureGateSurface {
  const runMeta = repo.getRunMeta(runId);
  const latestSpec = repo.getLatestSpecDocument(runId);
  if (runMeta === null) {
    return {
      runMeta,
      latestSpec,
      g2SpecReady: false,
      g3DfaPassed: false,
      g4CriticApproved: false,
      tddRedConfirmed: false,
      dispatchDfaPassed: false,
      executionUnlocked: false,
      blockingReasons: ["run_not_found"],
    };
  }

  const graph = evaluateBoundGraphDfa(repo, runMeta, latestSpec);
  const activeContractSha = runMeta.contractSha;
  const publicationState = latestSpec === null
    ? null
    : repo.getSpecPublicationState?.(latestSpec.specId) ?? {
      published: false,
      baselineCommitSha: repo.getSpecBaselineCommit?.(latestSpec.specId) ?? null,
    };
  const specPublished = latestSpec !== null && publicationState?.published === true;
  const baselineCommitSha = publicationState?.baselineCommitSha ?? null;
  const isFeatureRoute = runMeta.routeKind === "feature";
  const normalizedBaselineCommitSha = isValidGitCommitSha(baselineCommitSha)
    ? baselineCommitSha.toLowerCase()
    : null;
  const hasPinnedBaselineCommit = normalizedBaselineCommitSha !== null;
  const featureBaselineCommitMissing = isFeatureRoute && latestSpec !== null && specPublished && !hasPinnedBaselineCommit;
  const g2SpecReady = latestSpec !== null && specPublished;
  const g3DfaPassed = graph.planningPassed;
  const criticReport = latestSpec?.criticReport ?? null;
  const g4CriticApproved = latestSpec !== null &&
    latestSpec.criticVerdict === "approved" &&
    criticReport?.boundContractSha === activeContractSha &&
    (criticReport.boundSpecVersion === undefined || criticReport.boundSpecVersion === latestSpec.version);
  const tddReceipt = latestSpec?.tddReceipt ?? null;
  const tddContractMismatch = tddReceipt !== null &&
    (activeContractSha === null || tddReceipt.boundContractSha !== activeContractSha);
  const tddBaselineMismatch = isFeatureRoute &&
    latestSpec !== null &&
    latestSpec.tddLockStatus === "red_confirmed" &&
    normalizedBaselineCommitSha !== null &&
    tddReceipt !== null &&
    (
      !isValidGitCommitSha(tddReceipt.baseCommitSha) ||
      tddReceipt.baseCommitSha.toLowerCase() !== normalizedBaselineCommitSha
    );
  let tddReceiptEvidenceValid = false;
  let tddReceiptEvidenceBlockingReason: string | null = null;
  if (latestSpec !== null && latestSpec.tddLockStatus === "red_confirmed" && tddReceipt !== null) {
    const attemptMeta = repo.getSpecLatestTddAttemptMeta?.(latestSpec.specId) ?? null;
    if (attemptMeta === null || attemptMeta.expectedRegressionChecks === null) {
      tddReceiptEvidenceValid = false;
      tddReceiptEvidenceBlockingReason = "tdd_receipt_evidence_invalid";
    } else if (tddReceipt.attemptSeq !== attemptMeta.attemptSeq) {
      tddReceiptEvidenceValid = false;
      tddReceiptEvidenceBlockingReason = "stale_tdd_attempt";
    } else {
      const verified = verifyTddReceiptEvidence({
        receipt: tddReceipt,
        expectedPromises: latestSpec.validationContract,
        expectedRegressionChecks: attemptMeta.expectedRegressionChecks,
        expectedAttemptSeq: attemptMeta.attemptSeq,
        requireExpectedRegressionChecks: true,
        pinnedBaselineCommitSha: isFeatureRoute ? baselineCommitSha : (baselineCommitSha ?? undefined),
        requireCleanGit: isFeatureRoute,
      });
      tddReceiptEvidenceValid = verified.validForRedUnlock;
      if (!verified.validForRedUnlock) {
        tddReceiptEvidenceBlockingReason = verified.failureReasons[0] ?? "tdd_receipt_evidence_invalid";
      }
    }
  }
  const tddRedConfirmed = latestSpec !== null &&
    latestSpec.tddLockStatus === "red_confirmed" &&
    tddReceipt !== null &&
    tddReceipt.boundSpecSha256 === latestSpec.specSha256 &&
    !tddContractMismatch &&
    isValidGitCommitSha(tddReceipt.baseCommitSha) &&
    tddReceipt.baseCommitVerified === true &&
    tddReceipt.workingTreeClean === true &&
    tddReceipt.postRunClean === true &&
    (!isFeatureRoute || hasPinnedBaselineCommit) &&
    !tddBaselineMismatch &&
    tddReceiptEvidenceValid;
  const dispatchDfaPassed = graph.dispatchPassed;
  const executionUnlocked = g2SpecReady && g3DfaPassed && g4CriticApproved && tddRedConfirmed && dispatchDfaPassed;

  const blockingReasons: string[] = [];
  if (latestSpec !== null && !specPublished) {
    pushGateReason(blockingReasons, "spec_publication_incomplete");
  }
  if (featureBaselineCommitMissing) {
    pushGateReason(blockingReasons, "spec_baseline_commit_missing");
  }
  if (!g2SpecReady) {
    pushGateReason(blockingReasons, "g2_spec_missing");
  }
  if (!g3DfaPassed) {
    pushGateReason(blockingReasons, graph.failureReason ?? "g3_dfa_not_passed");
  }
  if (!g4CriticApproved) {
    pushGateReason(blockingReasons, "g4_critic_not_approved");
  }
  let tddStatusBlockingReason: string | null = null;
  if (latestSpec?.tddLockStatus === "error") {
    const firstTddFailureReason = tddReceipt?.failureReasons?.[0] ?? "tdd_runner_error";
    tddStatusBlockingReason = firstTddFailureReason === "tdd_receipt_evidence_invalid" &&
      tddReceipt?.failureReasons?.includes("tdd_baseline_commit_mismatch") === true
      ? "tdd_baseline_commit_mismatch"
      : firstTddFailureReason;
  } else if (latestSpec?.tddLockStatus === "green_violation") {
    tddStatusBlockingReason = "tdd_green_violation";
  } else if (latestSpec?.tddLockStatus === "pending") {
    tddStatusBlockingReason = "tdd_lock_not_confirmed";
  }
  if (tddStatusBlockingReason !== null) {
    pushGateReason(blockingReasons, tddStatusBlockingReason);
  }
  if (tddContractMismatch) {
    pushGateReason(blockingReasons, "tdd_contract_mismatch");
  }
  if (tddBaselineMismatch && latestSpec?.tddLockStatus === "red_confirmed") {
    pushGateReason(blockingReasons, "tdd_baseline_commit_mismatch");
  }
  if (tddReceiptEvidenceBlockingReason !== null) {
    pushGateReason(blockingReasons, tddReceiptEvidenceBlockingReason);
  }
  if (!tddRedConfirmed && tddStatusBlockingReason === null) {
    pushGateReason(blockingReasons, "tdd_lock_not_confirmed");
  }
  if (g2SpecReady && g3DfaPassed && g4CriticApproved && tddRedConfirmed && !dispatchDfaPassed) {
    pushGateReason(blockingReasons, graph.failureReason ?? "agentproof_dfa_failed");
  }

  return {
    runMeta,
    latestSpec,
    g2SpecReady,
    g3DfaPassed,
    g4CriticApproved,
    tddRedConfirmed,
    dispatchDfaPassed,
    executionUnlocked,
    blockingReasons,
  };
}

export function evaluateFeatureGateFromSqlite(
  repo: FeatureExecutionGateSqliteReader,
  runId: string,
): FeatureExecutionGateEvaluation {
  const surface = evaluateFeatureGateSurface(repo, runId);
  if (surface.runMeta === null) {
    return { allowed: false, reasonCode: "run_not_found", blockingReasons: ["run_not_found"] };
  }
  if (surface.runMeta.routeKind !== "feature") {
    return { allowed: true, reasonCode: "non_feature_route", blockingReasons: [] };
  }
  return surface.executionUnlocked
    ? { allowed: true, reasonCode: "allowed", blockingReasons: [] }
    : {
      allowed: false,
      reasonCode: surface.blockingReasons[0] ?? "feature_gate_blocked",
      blockingReasons: surface.blockingReasons,
    };
}

function evaluateRunGateStatus(repo: FeatureExecutionGateSqliteReader, runId: string): SpecRunGateStatus {
  const surface = evaluateFeatureGateSurface(repo, runId);
  const isFeature = surface.runMeta?.routeKind === "feature";
  const nonFeatureGraphUnlocked = surface.runMeta !== null && surface.g3DfaPassed;
  return {
    g2SpecReady: surface.g2SpecReady,
    g3DfaPassed: surface.g3DfaPassed,
    g4CriticApproved: surface.g4CriticApproved,
    tddRedConfirmed: surface.tddRedConfirmed,
    executionUnlocked: isFeature ? surface.executionUnlocked : nonFeatureGraphUnlocked,
    blockingReasons: isFeature
      ? [...surface.blockingReasons]
      : surface.runMeta === null
        ? ["run_not_found"]
        : surface.g3DfaPassed
          ? []
          : [surface.blockingReasons.find(reason =>
            reason === "dag_not_compiled" || reason === "g3_fork_contract_mismatch" || reason === "g3_dfa_not_passed"
          ) ?? "g3_dfa_not_passed"],
  };
}

export function createSpecPlannerSqliteRepo(
  bb: BbPluginApi,
  options?: SpecPlannerSqliteRepoOptions,
): SpecPlannerSqliteRepo {
  const logger = options?.logger ?? createLogger("SpecPlannerSqliteRepo");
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
      ];
      bb.storage.migrate(target, statements);
      logger.info("migrate", "Spec planner SQLite migrations applied", {
        statementCount: statements.length,
        specPlannerStatementCount: SPEC_PLANNER_MIGRATION_STATEMENTS.length,
      });
    } catch (error) {
      logSqlError("migrate", "Failed to migrate spec planner SQLite schema", error);
      throw error;
    }
  }

  function saveCouncilSessionWithEntries(
    params: SaveCouncilSessionWithEntriesParams,
  ): CouncilSessionSummary {
    try {
      const database = ensureDb();
      const sessionId = params.sessionId ?? "csess_" + randomUUID();
      const createdAt = params.createdAt ?? nowFn();
      const updatedAt = params.updatedAt ?? createdAt;
      const labelMap = params.labelMap ?? {};
      const aggregateRanks = params.aggregateRanks ?? [];
      const synthesis = params.synthesis ?? null;

      const summary = database
        .transaction((): CouncilSessionSummary => {
          database
            .prepare(
              "INSERT INTO council_sessions (session_id, run_id, gate_stage, pipeline_config_json, chairman_model, " +
                "status, label_map_json, aggregate_ranks_json, synthesis_json, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              sessionId,
              params.runId,
              params.gateStage,
              stringifyJson(params.pipelineConfig),
              params.chairmanModel,
              params.status,
              stringifyJson(labelMap),
              stringifyJson(aggregateRanks),
              synthesis === null ? null : stringifyJson(synthesis),
              createdAt,
              updatedAt,
            );

          const upsertPrefixCache = database.prepare(
            "INSERT OR REPLACE INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
              "origin_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          );
          for (const cacheWrite of params.prefixCacheWrites ?? []) {
            upsertPrefixCache.run(
              cacheWrite.promptHash,
              cacheWrite.modelId,
              cacheWrite.responseJson,
              cacheWrite.inputTokens ?? 0,
              cacheWrite.outputTokens ?? 0,
              cacheWrite.originRunId,
              cacheWrite.createdAt ?? createdAt,
            );
          }

          const insertEntry = database.prepare(
            "INSERT INTO council_entries (entry_id, session_id, layer_index, role, anon_label, model_id, prompt_hash, " +
              "payload_json, parsed_ranking_json, token_usage_json, cache_hit, created_at) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          );
          let cacheHitCount = 0;
          for (const entry of params.entries) {
            const cacheHit = entry.cacheHit === true;
            if (cacheHit) {
              cacheHitCount += 1;
            }
            insertEntry.run(
              entry.entryId ?? "centry_" + randomUUID(),
              sessionId,
              entry.layerIndex,
              entry.role,
              entry.anonLabel ?? null,
              entry.modelId,
              entry.promptHash,
              stringifyJson(entry.payload),
              entry.parsedRanking === undefined || entry.parsedRanking === null
                ? null
                : stringifyJson(entry.parsedRanking),
              stringifyJson(entry.tokenUsage ?? {}),
              cacheHit ? 1 : 0,
              entry.createdAt ?? createdAt,
            );
          }

          return councilSessionSummarySchema.parse({
            sessionId,
            runId: params.runId,
            gateStage: params.gateStage,
            pipelineConfig: params.pipelineConfig,
            chairmanModel: params.chairmanModel,
            status: params.status,
            labelMap,
            aggregateRanks,
            synthesis,
            entryCount: params.entries.length,
            cacheHitCount,
            createdAt,
            updatedAt,
          });
        })
        .immediate();

      logger.info("saveCouncilSessionWithEntries", "Council session and entries saved", {
        sessionId: summary.sessionId,
        runId: summary.runId,
        gateStage: summary.gateStage,
        entryCount: summary.entryCount,
        cacheHitCount: summary.cacheHitCount,
      });
      return summary;
    } catch (error) {
      logSqlError("saveCouncilSessionWithEntries", "Failed to save council session with entries", error, {
        sessionId: params.sessionId,
        runId: params.runId,
        entryCount: params.entries.length,
      });
      throw error;
    }
  }

  function insertSpecDocument(params: InsertSpecDocumentParams): SpecDocumentRecord {
    try {
      const database = ensureDb();
      const specId = params.specId ?? "spec_" + randomUUID();
      const createdAt = params.createdAt ?? nowFn();
      const record = database
        .transaction((): SpecDocumentRecord => {
          const versionRow = database
            .prepare("SELECT COALESCE(MAX(version), 0) + 1 AS next_version FROM spec_documents WHERE run_id = ?")
            .get(params.runId) as { next_version: number };
          database
            .prepare(
              "INSERT INTO spec_documents (spec_id, run_id, version, spec_sha256, scope_tier, spec_markdown_path, " +
                "validation_contract_json, adr_ids_json, critic_verdict, critic_report_json, tdd_lock_status, " +
                "tdd_receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              specId,
              params.runId,
              versionRow.next_version,
              params.specSha256,
              params.scopeTier,
              params.specMarkdownPath,
              stringifyJson(params.validationContract),
              stringifyJson(params.adrIds ?? []),
              params.criticVerdict ?? "pending",
              params.criticReport === undefined || params.criticReport === null
                ? null
                : stringifyJson(params.criticReport),
              params.tddLockStatus ?? "pending",
              params.tddReceipt === undefined || params.tddReceipt === null
                ? null
                : stringifyJson(params.tddReceipt),
              createdAt,
            );
          database
            .prepare(
              "INSERT INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
                "origin_run_id, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)",
            )
            .run(
              specBaselinePromptHash(specId),
              SPEC_BASELINE_MODEL_ID,
              stringifyJson({
                published: params.published ?? true,
                baselineCommitSha: null,
              }),
              params.runId,
              createdAt,
            );
          const row = readSpecDocumentRow(database, specId);
          if (row === null) {
            throw new Error("spec document insert did not produce a readable row");
          }
          return toSpecDocumentRecord(row);
        })
        .immediate();

      logger.info("insertSpecDocument", "Spec document inserted", {
        specId: record.specId,
        runId: record.runId,
        version: record.version,
        scopeTier: record.scopeTier,
      });
      return record;
    } catch (error) {
      logSqlError("insertSpecDocument", "Failed to insert spec document", error, {
        specId: params.specId,
        runId: params.runId,
      });
      throw error;
    }
  }

  function deleteSpecDocument(specId: string): boolean {
    try {
      const database = ensureDb();
      const deleted = database
        .transaction((): boolean => {
          const result = database
            .prepare("DELETE FROM spec_documents WHERE spec_id = ?")
            .run(specId);
          database
            .prepare("DELETE FROM llm_prefix_cache WHERE prompt_hash IN (?, ?)")
            .run(specBaselinePromptHash(specId), tddAttemptPromptHash(specId));
          return result.changes > 0;
        })
        .immediate();
      logger.info("deleteSpecDocument", "Spec document delete evaluated", { specId, deleted });
      return deleted;
    } catch (error) {
      logSqlError("deleteSpecDocument", "Failed to delete spec document", error, { specId });
      throw error;
    }
  }

  function getSpecDocument(specId: string): SpecDocumentRecord | null {
    try {
      const row = readSpecDocumentRow(ensureDb(), specId);
      return row === null ? null : toSpecDocumentRecord(row);
    } catch (error) {
      logSqlError("getSpecDocument", "Failed to read spec document", error, { specId });
      throw error;
    }
  }

  function getLatestSpecDocument(runId: string): SpecDocumentRecord | null {
    try {
      const row = readLatestSpecDocumentRow(ensureDb(), runId);
      return row === null ? null : toSpecDocumentRecord(row);
    } catch (error) {
      logSqlError("getLatestSpecDocument", "Failed to read latest spec document", error, { runId });
      throw error;
    }
  }

  function updateSpecCriticVerdict(params: UpdateSpecCriticVerdictParams): SpecDocumentRecord | null {
    try {
      const database = ensureDb();
      const record = database
        .transaction((): SpecDocumentRecord | null => {
          if (readSpecDocumentRow(database, params.specId) === null) {
            return null;
          }
          database
            .prepare("UPDATE spec_documents SET critic_verdict = ?, critic_report_json = ? WHERE spec_id = ?")
            .run(params.verdict.verdict, stringifyJson(params.verdict), params.specId);
          const row = readSpecDocumentRow(database, params.specId);
          return row === null ? null : toSpecDocumentRecord(row);
        })
        .immediate();
      logger.info("updateSpecCriticVerdict", "Spec critic verdict updated", {
        specId: params.specId,
        found: record !== null,
        verdict: params.verdict.verdict,
      });
      return record;
    } catch (error) {
      logSqlError("updateSpecCriticVerdict", "Failed to update spec critic verdict", error, {
        specId: params.specId,
      });
      throw error;
    }
  }

  function updateSpecTddLock(params: UpdateSpecTddLockParams): SpecDocumentRecord | null {
    try {
      const database = ensureDb();
      const record = database
        .transaction((): SpecDocumentRecord | null => {
          if (readSpecDocumentRow(database, params.specId) === null) {
            return null;
          }
          database
            .prepare("UPDATE spec_documents SET tdd_lock_status = ?, tdd_receipt_json = ? WHERE spec_id = ?")
            .run(params.status, stringifyJson(params.receipt), params.specId);
          const row = readSpecDocumentRow(database, params.specId);
          return row === null ? null : toSpecDocumentRecord(row);
        })
        .immediate();
      logger.info("updateSpecTddLock", "Spec TDD lock updated", {
        specId: params.specId,
        found: record !== null,
        status: params.status,
      });
      return record;
    } catch (error) {
      logSqlError("updateSpecTddLock", "Failed to update spec TDD lock", error, { specId: params.specId });
      throw error;
    }
  }

  function updateSpecTddLockIfCurrent(params: UpdateSpecTddLockIfCurrentParams): SpecDocumentRecord | null {
    try {
      const database = ensureDb();
      const record = database
        .transaction((): SpecDocumentRecord | null => {
          const targetRow = readSpecDocumentRow(database, params.specId);
          if (targetRow === null) {
            return null;
          }
          if (targetRow.run_id !== params.runId) {
            throw new Error("spec_run_mismatch");
          }
          const latestRow = readLatestSpecDocumentRow(database, params.runId);
          if (
            latestRow === null ||
            latestRow.version > params.expectedVersion ||
            targetRow.version !== params.expectedVersion ||
            targetRow.spec_sha256 !== params.expectedSpecSha256 ||
            latestRow.spec_id !== targetRow.spec_id
          ) {
            throw new Error("stale_spec_version");
          }
          const existingReceipt = parseJsonObject(targetRow.tdd_receipt_json);
          const existingAttemptSeq = nonnegativeInteger(existingReceipt?.["attemptSeq"]);
          const existingStartedAt = nonnegativeInteger(existingReceipt?.["startedAt"]);
          const attemptRow = readPrefixCacheRow(database, tddAttemptPromptHash(params.specId));
          const attemptMetadata = attemptRow?.model_id === TDD_ATTEMPT_MODEL_ID
            ? parseJsonObject(attemptRow.response_json)
            : null;
          const latestRegisteredAttemptSeq = nonnegativeInteger(attemptMetadata?.["attemptSeq"]);
          const incomingAttemptSeq = nonnegativeInteger(params.attemptSeq);
          if (
            incomingAttemptSeq < latestRegisteredAttemptSeq ||
            incomingAttemptSeq <= existingAttemptSeq ||
            params.startedAt < existingStartedAt
          ) {
            throw new Error("stale_tdd_attempt");
          }
          const boundContractSha = params.boundContractSha !== undefined
            ? params.boundContractSha
            : (params.receipt.boundContractSha ?? null);
          const boundSpecSha256 = params.boundSpecSha256 ??
            params.receipt.boundSpecSha256 ??
            params.expectedSpecSha256;
          const boundWorkspaceRoot = params.boundWorkspaceRoot ?? params.receipt.boundWorkspaceRoot;
          const pinnedBaselineCommitSha = params.pinnedBaselineCommitSha ?? params.receipt.pinnedBaselineCommitSha;
          const persistedReceipt: TddFailFirstHostOutput = {
            ...params.receipt,
            attemptSeq: incomingAttemptSeq,
            startedAt: params.startedAt,
            boundContractSha,
            boundSpecSha256,
            ...(boundWorkspaceRoot === undefined ? {} : { boundWorkspaceRoot }),
            ...(pinnedBaselineCommitSha === undefined ? {} : { pinnedBaselineCommitSha }),
          };
          database
            .prepare("UPDATE spec_documents SET tdd_lock_status = ?, tdd_receipt_json = ? WHERE spec_id = ?")
            .run(params.status, stringifyJson(persistedReceipt), params.specId);
          const row = readSpecDocumentRow(database, params.specId);
          return row === null ? null : toSpecDocumentRecord(row);
        })
        .immediate();
      logger.info("updateSpecTddLockIfCurrent", "Spec TDD lock updated compare-and-set", {
        specId: params.specId,
        found: record !== null,
        status: params.status,
        expectedVersion: params.expectedVersion,
        startedAt: params.startedAt,
      });
      return record;
    } catch (error) {
      logSqlError("updateSpecTddLockIfCurrent", "Failed to update spec TDD lock compare-and-set", error, {
        specId: params.specId,
        runId: params.runId,
        expectedVersion: params.expectedVersion,
      });
      throw error;
    }
  }

  function insertSpecFork(params: InsertSpecForkParams): SpecForkRecord {
    try {
      const mutationOp = params.mutationOp ?? params.mutationPayload.op;
      if (mutationOp !== params.mutationPayload.op) {
        throw new Error("mutationOp must match mutationPayload.op");
      }
      const database = ensureDb();
      const forkId = params.forkId ?? "fork_" + randomUUID();
      const createdAt = params.createdAt ?? nowFn();
      const record = database
        .transaction((): SpecForkRecord => {
          if (params.parentForkId !== undefined && params.parentForkId !== null) {
            const parentRow = readSpecForkRow(database, params.parentForkId);
            if (parentRow === null) {
              throw new Error("parent_fork_not_found");
            }
            if (parentRow.run_id !== params.runId) {
              throw new Error("parent_fork_run_mismatch");
            }
            if (
              params.parentNodes === undefined ||
              computeSmartDagContractSha(params.parentNodes) !== parentRow.resulting_contract_sha
            ) {
              throw new Error("parent_dag_sha_mismatch");
            }
          }
          const sequenceRow = database
            .prepare("SELECT COALESCE(MAX(forked_at_seq), 0) + 1 AS next_seq FROM spec_forks WHERE run_id = ?")
            .get(params.runId) as { next_seq: number };
          database
            .prepare(
              "INSERT INTO spec_forks (fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, " +
                "mutation_payload_json, resulting_contract_sha, diff_summary_json, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              forkId,
              params.runId,
              params.parentForkId ?? null,
              sequenceRow.next_seq,
              mutationOp,
              stringifyJson(params.mutationPayload),
              params.resultingContractSha,
              stringifyJson(params.diffSummary),
              createdAt,
            );
          const row = database
            .prepare(
              "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
                "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks WHERE fork_id = ?",
            )
            .get(forkId) as SpecForkRow | undefined;
          if (row === undefined) {
            throw new Error("spec fork insert did not produce a readable row");
          }
          return toSpecForkRecord(row);
        })
        .immediate();

      logger.info("insertSpecFork", "Spec fork inserted", {
        forkId: record.forkId,
        runId: record.runId,
        forkedAtSeq: record.forkedAtSeq,
        mutationOp: record.mutationOp,
      });
      return record;
    } catch (error) {
      logSqlError("insertSpecFork", "Failed to insert spec fork", error, {
        forkId: params.forkId,
        runId: params.runId,
        mutationOp: params.mutationPayload.op,
      });
      throw error;
    }
  }

  function getPrefixCache(promptHash: string): PrefixCacheRecord | null {
    try {
      const row = ensureDb()
        .prepare(
          "SELECT prompt_hash, model_id, response_json, input_tokens, output_tokens, origin_run_id, created_at " +
            "FROM llm_prefix_cache WHERE prompt_hash = ?",
        )
        .get(promptHash) as PrefixCacheRow | undefined;
      return row === undefined ? null : toPrefixCacheRecord(row);
    } catch (error) {
      logSqlError("getPrefixCache", "Failed to read LLM prefix cache", error, { promptHash });
      throw error;
    }
  }

  function putPrefixCache(params: PutPrefixCacheParams): void {
    try {
      const result = ensureDb()
        .prepare(
          "INSERT OR REPLACE INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
            "origin_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          params.promptHash,
          params.modelId,
          params.responseJson,
          params.inputTokens ?? 0,
          params.outputTokens ?? 0,
          params.originRunId,
          params.createdAt ?? nowFn(),
        );
      logger.debug("putPrefixCache", "LLM prefix cache write evaluated", {
        promptHash: params.promptHash,
        modelId: params.modelId,
        inserted: result.changes > 0,
        originRunId: params.originRunId,
      });
    } catch (error) {
      logSqlError("putPrefixCache", "Failed to write LLM prefix cache", error, {
        promptHash: params.promptHash,
        modelId: params.modelId,
        originRunId: params.originRunId,
      });
      throw error;
    }
  }

  function saveSpecBaselineCommit(
    specId: string,
    runId: string,
    baselineCommitSha: string,
    metadata?: { workspaceRoot?: string; hostId?: string },
  ): void {
    try {
      const database = ensureDb();
      database
        .transaction((): void => {
          const specRow = readSpecDocumentRow(database, specId);
          if (specRow === null) {
            throw new Error("spec_not_found: " + specId);
          }
          if (specRow.run_id !== runId) {
            throw new Error("spec_run_mismatch");
          }
          const promptHash = specBaselinePromptHash(specId);
          const row = readPrefixCacheRow(database, promptHash);
          const payload = row?.model_id === SPEC_BASELINE_MODEL_ID
            ? parseJsonObject(row.response_json)
            : null;
          const currentState = publicationStateFromPayload(payload);
          if (currentState.baselineCommitSha !== null && currentState.baselineCommitSha !== baselineCommitSha) {
            throw new Error("baseline_commit_mismatch");
          }
          database
            .prepare(
              "INSERT OR REPLACE INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
                "origin_run_id, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)",
            )
            .run(
              promptHash,
              SPEC_BASELINE_MODEL_ID,
              stringifyJson({
                ...(payload ?? {}),
                published: currentState.published,
                baselineCommitSha,
                ...(metadata?.workspaceRoot === undefined ? {} : { workspaceRoot: metadata.workspaceRoot }),
                ...(metadata?.hostId === undefined ? {} : { hostId: metadata.hostId }),
              }),
              runId,
              nowFn(),
            );
        })
        .immediate();
    } catch (error) {
      logSqlError("saveSpecBaselineCommit", "Failed to save pinned spec baseline", error, { specId, runId });
      throw error;
    }
  }

  function markSpecPublished(specId: string, runId: string, baselineCommitSha: string | null): void {
    if (baselineCommitSha !== null && !isValidGitCommitSha(baselineCommitSha)) {
      throw new Error("invalid_baseline_commit_sha");
    }
    const normalizedBaselineCommitSha = baselineCommitSha === null
      ? null
      : baselineCommitSha.toLowerCase();
    try {
      const database = ensureDb();
      database
        .transaction((): void => {
          const specRow = readSpecDocumentRow(database, specId);
          if (specRow === null) {
            throw new Error("spec_not_found: " + specId);
          }
          if (specRow.run_id !== runId) {
            throw new Error("spec_run_mismatch");
          }
          const promptHash = specBaselinePromptHash(specId);
          const row = readPrefixCacheRow(database, promptHash);
          const payload = row?.model_id === SPEC_BASELINE_MODEL_ID
            ? parseJsonObject(row.response_json)
            : null;
          const currentState = publicationStateFromPayload(payload);
          const currentBaselineCommitSha = isValidGitCommitSha(currentState.baselineCommitSha)
            ? currentState.baselineCommitSha.toLowerCase()
            : currentState.baselineCommitSha;
          if (
            currentBaselineCommitSha !== null &&
            normalizedBaselineCommitSha !== null &&
            currentBaselineCommitSha !== normalizedBaselineCommitSha
          ) {
            throw new Error("baseline_commit_mismatch");
          }
          const effectiveBaselineCommitSha = normalizedBaselineCommitSha ?? currentBaselineCommitSha;
          database
            .prepare(
              "INSERT OR REPLACE INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
                "origin_run_id, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)",
            )
            .run(
              promptHash,
              SPEC_BASELINE_MODEL_ID,
              stringifyJson({
                ...(payload ?? {}),
                published: true,
                baselineCommitSha: effectiveBaselineCommitSha,
              }),
              runId,
              nowFn(),
            );
        })
        .immediate();
    } catch (error) {
      logSqlError("markSpecPublished", "Failed to mark spec document published", error, { specId, runId });
      throw error;
    }
  }

  function getSpecPublicationState(specId: string): SpecPublicationState {
    try {
      const row = readPrefixCacheRow(ensureDb(), specBaselinePromptHash(specId));
      const payload = row?.model_id === SPEC_BASELINE_MODEL_ID
        ? parseJsonObject(row.response_json)
        : null;
      return publicationStateFromPayload(payload);
    } catch (error) {
      logSqlError("getSpecPublicationState", "Failed to read spec publication state", error, { specId });
      throw error;
    }
  }

  function getSpecBaselineCommit(specId: string): string | null {
    try {
      return getSpecPublicationState(specId).baselineCommitSha;
    } catch (error) {
      logSqlError("getSpecBaselineCommit", "Failed to read pinned spec baseline", error, { specId });
      throw error;
    }
  }

  function registerTddAttempt(
    specId: string,
    runId: string,
    startedAt: number,
    expectedRegressionChecks: readonly TddCommandSpec[] = [],
  ): { attemptSeq: number } {
    try {
      const database = ensureDb();
      return database
        .transaction((): { attemptSeq: number } => {
          const specRow = readSpecDocumentRow(database, specId);
          if (specRow === null) {
            throw new Error("spec_not_found: " + specId);
          }
          if (specRow.run_id !== runId) {
            throw new Error("spec_run_mismatch");
          }
          const latestRow = readLatestSpecDocumentRow(database, runId);
          if (
            latestRow === null ||
            latestRow.spec_id !== specRow.spec_id ||
            latestRow.version !== specRow.version
          ) {
            throw new Error("stale_spec_version");
          }
          const publicationRow = readPrefixCacheRow(database, specBaselinePromptHash(specId));
          const publicationPayload = publicationRow?.model_id === SPEC_BASELINE_MODEL_ID
            ? parseJsonObject(publicationRow.response_json)
            : null;
          if (publicationStateFromPayload(publicationPayload).published !== true) {
            throw new Error("spec_publication_incomplete");
          }
          const promptHash = tddAttemptPromptHash(specId);
          const row = readPrefixCacheRow(database, promptHash);
          const payload = row?.model_id === TDD_ATTEMPT_MODEL_ID
            ? parseJsonObject(row.response_json)
            : null;
          const attemptSeq = nonnegativeInteger(payload?.["attemptSeq"]) + 1;
          database
            .prepare(
              "INSERT OR REPLACE INTO llm_prefix_cache (prompt_hash, model_id, response_json, input_tokens, output_tokens, " +
                "origin_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              promptHash,
              TDD_ATTEMPT_MODEL_ID,
              stringifyJson({
                attemptSeq,
                runId,
                startedAt,
                expectedRegressionChecks: [...expectedRegressionChecks],
              }),
              0,
              0,
              runId,
              startedAt,
            );
          database
            .prepare("UPDATE spec_documents SET tdd_lock_status = 'pending' WHERE spec_id = ?")
            .run(specId);
          return { attemptSeq };
        })
        .immediate();
    } catch (error) {
      logSqlError("registerTddAttempt", "Failed to register TDD attempt", error, { specId, runId });
      throw error;
    }
  }

  function parseExpectedRegressionChecks(value: unknown): TddCommandSpec[] | null {
    if (!Array.isArray(value)) {
      return null;
    }
    const checks: TddCommandSpec[] = [];
    for (const entry of value) {
      const parsed = tddCommandSpecSchema.safeParse(entry);
      if (!parsed.success) {
        return null;
      }
      checks.push(parsed.data);
    }
    return checks;
  }

  function getSpecLatestTddAttemptMeta(specId: string): SpecLatestTddAttemptMeta | null {
    try {
      const row = readPrefixCacheRow(ensureDb(), tddAttemptPromptHash(specId));
      const payload = row?.model_id === TDD_ATTEMPT_MODEL_ID
        ? parseJsonObject(row.response_json)
        : null;
      const attemptSeq = payload?.["attemptSeq"];
      if (
        payload === null ||
        typeof attemptSeq !== "number" ||
        !Number.isInteger(attemptSeq) ||
        attemptSeq < 1
      ) {
        return null;
      }
      return {
        attemptSeq,
        expectedRegressionChecks: parseExpectedRegressionChecks(payload["expectedRegressionChecks"]),
      };
    } catch (error) {
      logSqlError("getSpecLatestTddAttemptMeta", "Failed to read latest TDD attempt metadata", error, { specId });
      throw error;
    }
  }

  function getSpecExpectedRegressionChecks(specId: string): TddCommandSpec[] | undefined {
    try {
      const row = readPrefixCacheRow(ensureDb(), tddAttemptPromptHash(specId));
      const payload = row?.model_id === TDD_ATTEMPT_MODEL_ID
        ? parseJsonObject(row.response_json)
        : null;
      return parseExpectedRegressionChecks(payload?.["expectedRegressionChecks"]) ?? undefined;
    } catch (error) {
      logSqlError("getSpecExpectedRegressionChecks", "Failed to read expected TDD regression checks", error, { specId });
      throw error;
    }
  }

  function getSpecFork(forkId: string): SpecForkRecord | null {
    try {
      const row = readSpecForkRow(ensureDb(), forkId);
      return row === null ? null : toSpecForkRecord(row);
    } catch (error) {
      logSqlError("getSpecFork", "Failed to read spec fork", error, { forkId });
      throw error;
    }
  }

  function listSpecForks(runId: string): SpecForkRecord[] {
    try {
      const rows = ensureDb()
        .prepare(
          "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
            "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks WHERE run_id = ? " +
            "ORDER BY created_at ASC, forked_at_seq ASC, fork_id ASC",
        )
        .all(runId) as SpecForkRow[];
      return rows.map(toSpecForkRecord);
    } catch (error) {
      logSqlError("listSpecForks", "Failed to list spec forks", error, { runId });
      throw error;
    }
  }

  function findLatestSpecForkForCompiledContract(
    runId: string,
    compiledContractSha: string,
  ): SpecForkRecord | null {
    try {
      const database = ensureDb();
      const selectColumns =
        "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
        "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks";
      try {
        const row = database
          .prepare(
            selectColumns +
              " WHERE run_id = ? AND json_extract(diff_summary_json, '$.compiledContractSha') = ? " +
              "ORDER BY forked_at_seq DESC, created_at DESC, fork_id DESC LIMIT 1",
          )
          .get(runId, compiledContractSha) as SpecForkRow | undefined;
        return row === undefined ? null : toSpecForkRecord(row);
      } catch (jsonError) {
        const message = jsonError instanceof Error ? jsonError.message : String(jsonError);
        if (!message.includes("no such function") && !message.includes("JSON1")) {
          throw jsonError;
        }
      }
      const rows = database
        .prepare(
          selectColumns +
            " WHERE run_id = ? ORDER BY forked_at_seq DESC, created_at DESC, fork_id DESC",
        )
        .all(runId) as SpecForkRow[];
      for (const row of rows) {
        const diffSummary = parseJsonObject(row.diff_summary_json);
        if (diffSummary?.["compiledContractSha"] === compiledContractSha) {
          return toSpecForkRecord(row);
        }
      }
      return null;
    } catch (error) {
      logSqlError(
        "findLatestSpecForkForCompiledContract",
        "Failed to find latest spec fork for compiled contract",
        error,
        { runId },
      );
      throw error;
    }
  }

  function getLatestCouncilSession(runId: string): CouncilSessionSummary | null {
    try {
      const row = ensureDb()
        .prepare(
          "SELECT s.session_id, s.run_id, s.gate_stage, s.pipeline_config_json, s.chairman_model, s.status, " +
            "s.label_map_json, s.aggregate_ranks_json, s.synthesis_json, s.created_at, s.updated_at, " +
            "COALESCE(e.entry_count, 0) AS entry_count, COALESCE(e.cache_hit_count, 0) AS cache_hit_count " +
            "FROM council_sessions s LEFT JOIN (" +
            "SELECT session_id, COUNT(*) AS entry_count, COALESCE(SUM(cache_hit), 0) AS cache_hit_count " +
            "FROM council_entries WHERE session_id IN (SELECT session_id FROM council_sessions WHERE run_id = ?) " +
            "GROUP BY session_id" +
            ") e ON e.session_id = s.session_id WHERE s.run_id = ? " +
            "ORDER BY s.created_at DESC, s.session_id DESC LIMIT 1",
        )
        .get(runId, runId) as CouncilSessionAggregateRow | undefined;
      return row === undefined ? null : toCouncilSessionSummary(row);
    } catch (error) {
      logSqlError("getLatestCouncilSession", "Failed to read latest council session", error, { runId });
      throw error;
    }
  }

  function getRunMeta(runId: string): DagRunMeta | null {
    try {
      const row = ensureDb()
        .prepare(
          "SELECT run_id, project_id, route_kind, status, contract_sha, workspace_root, host_id " +
            "FROM dag_runs WHERE run_id = ?",
        )
        .get(runId) as DagRunMetaRow | undefined;
      if (row === undefined) {
        return null;
      }
      return {
        runId: row.run_id,
        projectId: row.project_id,
        routeKind: row.route_kind as RouteKind,
        status: row.status as DagRunStatus,
        contractSha: row.contract_sha,
        canonicalWorkspaceRoot: row.workspace_root,
        hostId: row.host_id,
      };
    } catch (error) {
      logSqlError("getRunMeta", "Failed to read DAG run metadata", error, { runId });
      throw error;
    }
  }

  function bindRunWorkspaceIfUnset(runId: string, canonicalWorkspaceRoot: string, hostId: string): void {
    try {
      const database = ensureDb();
      const normalizedWorkspaceRoot = normalizeWorkspacePathForBinding(canonicalWorkspaceRoot, hostId);
      database
        .transaction((): void => {
          const before = database
            .prepare("SELECT workspace_root, host_id FROM dag_runs WHERE run_id = ?")
            .get(runId) as { workspace_root: string | null; host_id: string | null } | undefined;
          if (before === undefined) {
            throw new Error("run_not_found: " + runId);
          }
          if (
            before.workspace_root !== null &&
            normalizeWorkspacePathForBinding(before.workspace_root, hostId) !== normalizedWorkspaceRoot
          ) {
            throw new Error("workspace_binding_mismatch");
          }
          if (before.host_id !== null && before.host_id !== hostId) {
            throw new Error("host_binding_mismatch");
          }
          if (before.workspace_root === null) {
            database
              .prepare(
                "UPDATE dag_runs SET workspace_root = ?, host_id = ? WHERE run_id = ? AND workspace_root IS NULL",
              )
              .run(normalizedWorkspaceRoot, hostId, runId);
          } else if (before.host_id === null) {
            database
              .prepare("UPDATE dag_runs SET host_id = ? WHERE run_id = ? AND host_id IS NULL")
              .run(hostId, runId);
          }
          const after = database
            .prepare("SELECT workspace_root, host_id FROM dag_runs WHERE run_id = ?")
            .get(runId) as { workspace_root: string | null; host_id: string | null } | undefined;
          if (after === undefined) {
            throw new Error("run_not_found: " + runId);
          }
          if (
            after.workspace_root === null ||
            normalizeWorkspacePathForBinding(after.workspace_root, hostId) !== normalizedWorkspaceRoot
          ) {
            throw new Error("workspace_binding_mismatch");
          }
          if (after.host_id !== hostId) {
            throw new Error("host_binding_mismatch");
          }
        })
        .immediate();
      logger.debug("bindRunWorkspaceIfUnset", "Run workspace binding verified", {
        runId,
        canonicalWorkspaceRoot,
        hostId,
      });
    } catch (error) {
      logSqlError("bindRunWorkspaceIfUnset", "Failed to bind run workspace", error, {
        runId,
        hostId,
      });
      throw error;
    }
  }

  function listDagNodeSecurityStates(runId: string): DagNodeSecurityState[] {
    try {
      const rows = ensureDb()
        .prepare(
          "SELECT node_id, title, tracer, status, depends_on_json, owns_paths_json, spec_promise_ids_json " +
            "FROM dag_nodes WHERE run_id = ? ORDER BY wave_index ASC, node_id ASC",
        )
        .all(runId) as DagNodeSecurityRow[];
      return rows.map(row => ({
        nodeId: row.node_id,
        title: row.title,
        tracer: row.tracer === 1,
        status: row.status,
        dependsOn: parseJson(row.depends_on_json) as string[],
        ownsPaths: parseJson(row.owns_paths_json) as string[],
        specPromiseIds: parseJson(row.spec_promise_ids_json) as string[],
      }));
    } catch (error) {
      logSqlError("listDagNodeSecurityStates", "Failed to list DAG node security state", error, { runId });
      throw error;
    }
  }

  function hasPassingDfaEvidence(runId: string): boolean {
    const runMeta = getRunMeta(runId);
    if (runMeta === null) {
      return false;
    }
    return evaluateBoundGraphDfa({
      getRunMeta,
      getLatestSpecDocument,
      listDagNodeSecurityStates,
      listSpecForks,
      findLatestSpecForkForCompiledContract,
      getSpecPublicationState,
      getSpecBaselineCommit,
      getSpecExpectedRegressionChecks,
      getSpecLatestTddAttemptMeta,
      hasPassingDfaEvidence,
    }, runMeta, getLatestSpecDocument(runId)).planningPassed;
  }

  function evaluateFeatureExecutionGate(runId: string): FeatureExecutionGateEvaluation {
    return evaluateFeatureGateFromSqlite({
      getRunMeta,
      getLatestSpecDocument,
      listDagNodeSecurityStates,
      listSpecForks,
      findLatestSpecForkForCompiledContract,
      getSpecPublicationState,
      getSpecBaselineCommit,
      getSpecExpectedRegressionChecks,
      getSpecLatestTddAttemptMeta,
      hasPassingDfaEvidence,
    }, runId);
  }

  function getRunSpecArtifacts(
    runId: string,
    options?: SpecArtifactListOptions,
  ): SpecGetRunArtifactsOutput {
    try {
      const database = ensureDb();
      const offset = options?.offset ?? 0;
      const limit = options?.limit;
      const sqlLimit = limit ?? -1;
      const aggregatedSessionRows = database
        .prepare(
          "WITH paged_sessions AS (" +
            "SELECT session_id, run_id, gate_stage, pipeline_config_json, chairman_model, status, label_map_json, " +
            "aggregate_ranks_json, synthesis_json, created_at, updated_at FROM council_sessions " +
            "WHERE run_id = ? ORDER BY created_at ASC, session_id ASC LIMIT ? OFFSET ?" +
            "), entry_counts AS (" +
            "SELECT session_id, COUNT(*) AS entry_count, COALESCE(SUM(cache_hit), 0) AS cache_hit_count " +
            "FROM council_entries WHERE session_id IN (SELECT session_id FROM paged_sessions) GROUP BY session_id" +
            ") " +
            "SELECT s.session_id, s.run_id, s.gate_stage, s.pipeline_config_json, s.chairman_model, s.status, " +
            "s.label_map_json, s.aggregate_ranks_json, s.synthesis_json, s.created_at, s.updated_at, " +
            "COALESCE(e.entry_count, 0) AS entry_count, COALESCE(e.cache_hit_count, 0) AS cache_hit_count " +
            "FROM paged_sessions s LEFT JOIN entry_counts e ON e.session_id = s.session_id " +
            "ORDER BY s.created_at ASC, s.session_id ASC",
        )
        .all(runId, sqlLimit, offset) as CouncilSessionAggregateRow[];
      const aggregatedLatestCouncilSessionRows = database
        .prepare(
          "WITH ranked_sessions AS (" +
            "SELECT session_id, run_id, gate_stage, pipeline_config_json, chairman_model, status, label_map_json, " +
            "aggregate_ranks_json, synthesis_json, created_at, updated_at, " +
            "ROW_NUMBER() OVER (PARTITION BY gate_stage ORDER BY created_at DESC, session_id DESC) AS rn " +
            "FROM council_sessions WHERE run_id = ?" +
            "), latest_sessions AS (" +
            "SELECT session_id, run_id, gate_stage, pipeline_config_json, chairman_model, status, label_map_json, " +
            "aggregate_ranks_json, synthesis_json, created_at, updated_at FROM ranked_sessions WHERE rn = 1" +
            "), entry_counts AS (" +
            "SELECT session_id, COUNT(*) AS entry_count, COALESCE(SUM(cache_hit), 0) AS cache_hit_count " +
            "FROM council_entries WHERE session_id IN (SELECT session_id FROM latest_sessions) GROUP BY session_id" +
            ") " +
            "SELECT s.session_id, s.run_id, s.gate_stage, s.pipeline_config_json, s.chairman_model, s.status, " +
            "s.label_map_json, s.aggregate_ranks_json, s.synthesis_json, s.created_at, s.updated_at, " +
            "COALESCE(e.entry_count, 0) AS entry_count, COALESCE(e.cache_hit_count, 0) AS cache_hit_count " +
            "FROM latest_sessions s LEFT JOIN entry_counts e ON e.session_id = s.session_id " +
            "ORDER BY s.created_at ASC, s.session_id ASC",
        )
        .all(runId) as CouncilSessionAggregateRow[];
      const specRows = database
        .prepare(
          "SELECT spec_id, run_id, version, spec_sha256, scope_tier, spec_markdown_path, validation_contract_json, " +
            "adr_ids_json, critic_verdict, critic_report_json, tdd_lock_status, tdd_receipt_json, created_at " +
            "FROM spec_documents WHERE run_id = ? ORDER BY version DESC, created_at DESC, spec_id ASC " +
            "LIMIT ? OFFSET ?",
        )
        .all(runId, sqlLimit, offset) as SpecDocumentRow[];
      const forkRows = database
        .prepare(
          "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
            "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks WHERE run_id = ? " +
            "ORDER BY created_at ASC, forked_at_seq ASC, fork_id ASC LIMIT ? OFFSET ?",
        )
        .all(runId, sqlLimit, offset) as SpecForkRow[];
      const latestForkRow = database
        .prepare(
          "SELECT fork_id, run_id, parent_fork_id, forked_at_seq, mutation_op, mutation_payload_json, " +
            "resulting_contract_sha, diff_summary_json, created_at FROM spec_forks WHERE run_id = ? " +
            "ORDER BY created_at DESC, forked_at_seq DESC, fork_id DESC LIMIT 1",
        )
        .get(runId) as SpecForkRow | undefined;
      const totalsRow = database
        .prepare(
          "SELECT (SELECT COUNT(*) FROM council_sessions WHERE run_id = ?) AS sessions, " +
            "(SELECT COUNT(*) FROM spec_documents WHERE run_id = ?) AS specs, " +
            "(SELECT COUNT(*) FROM spec_forks WHERE run_id = ?) AS forks",
        )
        .get(runId, runId, runId) as {
          sessions: number;
          specs: number;
          forks: number;
        };
      const latestSpecRow = readLatestSpecDocumentRow(database, runId);
      const statsRow = database
        .prepare(
          "SELECT COUNT(*) AS total_entries, COALESCE(SUM(input_tokens), 0) AS total_input_tokens, " +
            "COALESCE(SUM(output_tokens), 0) AS total_output_tokens FROM llm_prefix_cache " +
            "WHERE model_id NOT IN ('__spec_baseline__', '__tdd_attempt__')",
        )
        .get() as {
          total_entries: number;
          total_input_tokens: number;
          total_output_tokens: number;
        };
      const prefixCacheStats: PrefixCacheStats = {
        totalEntries: statsRow.total_entries,
        totalInputTokens: statsRow.total_input_tokens,
        totalOutputTokens: statsRow.total_output_tokens,
      };
      const output = specGetRunArtifactsOutputSchema.parse({
        runId,
        sessions: aggregatedSessionRows.map(toCouncilSessionSummary),
        latestCouncilSessions: aggregatedLatestCouncilSessionRows.map(toCouncilSessionSummary),
        latestSpec: latestSpecRow === null ? null : toSpecDocumentRecord(latestSpecRow),
        specs: specRows.map(toSpecDocumentRecord),
        forks: forkRows.map(toSpecForkRecord),
        latestFork: latestForkRow === undefined ? null : toSpecForkRecord(latestForkRow),
        totals: {
          sessions: totalsRow.sessions,
          specs: totalsRow.specs,
          forks: totalsRow.forks,
        },
        prefixCacheStats,
        gateStatus: evaluateRunGateStatus({
          getRunMeta,
          getLatestSpecDocument,
          listDagNodeSecurityStates,
          listSpecForks,
          findLatestSpecForkForCompiledContract,
          getSpecPublicationState,
          getSpecBaselineCommit,
          getSpecExpectedRegressionChecks,
          getSpecLatestTddAttemptMeta,
          hasPassingDfaEvidence,
        }, runId),
      });
      logger.debug("getRunSpecArtifacts", "Run spec artifacts loaded", {
        runId,
        sessionCount: output.sessions.length,
        specCount: output.specs.length,
        forkCount: output.forks.length,
        prefixCacheEntries: output.prefixCacheStats.totalEntries,
      });
      return output;
    } catch (error) {
      logSqlError("getRunSpecArtifacts", "Failed to load run spec artifacts", error, { runId });
      throw error;
    }
  }

  return {
    migrate,
    saveCouncilSessionWithEntries,
    insertSpecDocument,
    deleteSpecDocument,
    getSpecDocument,
    getLatestSpecDocument,
    updateSpecCriticVerdict,
    updateSpecTddLock,
    updateSpecTddLockIfCurrent,
    insertSpecFork,
    getSpecFork,
    listSpecForks,
    findLatestSpecForkForCompiledContract,
    getLatestCouncilSession,
    getRunMeta,
    bindRunWorkspaceIfUnset,
    listDagNodeSecurityStates,
    hasPassingDfaEvidence,
    evaluateFeatureExecutionGate,
    getPrefixCache,
    putPrefixCache,
    saveSpecBaselineCommit,
    getSpecBaselineCommit,
    markSpecPublished,
    getSpecPublicationState,
    registerTddAttempt,
    getSpecExpectedRegressionChecks,
    getSpecLatestTddAttemptMeta,
    getRunSpecArtifacts,
  };
}
