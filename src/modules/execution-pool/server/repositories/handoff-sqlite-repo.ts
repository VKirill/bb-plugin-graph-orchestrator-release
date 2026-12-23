import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  handoffPipelineRecordSchema,
  handoffSidebarThreadBadgeSchema,
  handoffStageSchema,
  handoffStageThreadRecordSchema,
  type HandoffClosingHistoryEntry,
  type HandoffHumanStopReason,
  type HandoffLiveCheck,
  type HandoffMergeLane,
  type HandoffPipelineRecord,
  type HandoffPipelineStatus,
  type HandoffQualityLoopMode,
  type HandoffRouteKind,
  type HandoffSetAside,
  type HandoffRoutePlan,
  type HandoffSidebarThreadBadge,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffStageThreadStatus,
  type HandoffVerdictStatus,
  type HandoffOwnerAnswer,
  type HandoffOwnerStop,
  type HandoffWaveTask,
  type HandoffWorkType,
  OUTCOME_MAX_CHARS,
  OWNER_NEED_MAX_CHARS,
  hasEnded,
} from "@/src/contracts/handoff-schemas";
import type { SectionOrProject, SectionPlace } from "@/src/contracts/section-schemas";
import { STAGE_FORM_VERSION, stageResultInputSchema, type StageResult } from "@/src/contracts/stage-result-schemas";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import {
  DISTILLER_MIGRATION_STATEMENTS,
  MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  MEMORY_HUB_MIGRATION_STATEMENTS,
} from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { type RunPullRequest, runPullRequestSchema, type RunWorkspace, runRevertSchema, type ReviewChange, type RunRevert, type RunWorkspaceInput } from "@/src/contracts/run-workspace-schemas";
import { isSameStageWork, retryNumberOf, idOfEarlierStage } from "@/src/contracts/stage-keys";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { keyOfSection } from "@/src/shared/sections";
import type { RunsBySection } from "../../models/project-notes";
import { HANDOFF_V160_MIGRATION_STATEMENTS } from "./autonomy-ledger-sqlite-repo";
import {
  DAG_SQLITE_MIGRATION_STATEMENTS,
  EXECUTION_POOL_MIGRATION_STATEMENTS,
  REVIEW_GATE_MIGRATION_STATEMENTS,
  SPEC_PLANNER_MIGRATION_STATEMENTS,
} from "@/src/shared/earlier-tables";

export const HANDOFF_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_pipelines (pipeline_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, environment_id TEXT, workspace_root TEXT, host_id TEXT, parent_thread_id TEXT, route_kind TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, quality_loop_mode TEXT NOT NULL, max_fix_rounds INTEGER NOT NULL, auto_escalate_failures INTEGER NOT NULL, max_parallel_workers INTEGER NOT NULL, pilot_first_required INTEGER NOT NULL, allow_green_auto_advance INTEGER NOT NULL, stage TEXT NOT NULL, status TEXT NOT NULL, fix_round INTEGER NOT NULL, current_wave_index INTEGER NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS handoff_stage_threads (stage_thread_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, stage TEXT NOT NULL, stage_key TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE, role TEXT NOT NULL, model_role TEXT NOT NULL, provider_id TEXT, model TEXT, wave_index INTEGER, node_id TEXT, status TEXT NOT NULL, verdict TEXT, merge_lane TEXT, summary TEXT, blockers_json TEXT NOT NULL, wave_tasks_json TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, UNIQUE(pipeline_id, stage_key))",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_project_status ON handoff_pipelines (project_id, status, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_pipelines_run ON handoff_pipelines (run_id)",
  "CREATE INDEX IF NOT EXISTS idx_handoff_stage_threads_pipeline_stage ON handoff_stage_threads (pipeline_id, stage, status)",
  "ALTER TABLE handoff_pipelines ADD COLUMN work_type TEXT NOT NULL DEFAULT 'backend'",
];

export const HANDOFF_TWO_TIER_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN coder_fix_attempts INTEGER",
  "ALTER TABLE handoff_pipelines ADD COLUMN fixer_escalation_attempts INTEGER",
];

export const HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS: readonly string[] = [
  "ALTER TABLE handoff_pipelines ADD COLUMN parallel_research_enabled INTEGER",
];

export const HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_notice_outbox (outbox_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, event_key TEXT NOT NULL, parent_thread_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, level TEXT NOT NULL, attempts INTEGER NOT NULL, first_attempt_at INTEGER NOT NULL, last_attempt_at INTEGER, delivered_at INTEGER, delivery_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(pipeline_id, event_key))",
];

export const HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX = "notice_outbox_retry_stopped:";

// v1.9.0: a spawn intent is journaled before spawnRoleThread runs and removed once its stage
// record exists. If the spawn throws (or the process dies) in between, reconcile replays the
// exact intent with the same threadKey instead of re-deriving it from older stage records.
export const HANDOFF_PENDING_SPAWN_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_pending_spawns (pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, stage_key TEXT NOT NULL, stage TEXT NOT NULL, spec_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (pipeline_id, stage_key))",
];

/** The form an agent handed in, kept until its chat ends. A refused form leaves only the count. */
export const HANDOFF_STAGE_RESULT_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_stage_results (thread_id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, result_json TEXT, refusals INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)",
];

/** Reviewers whose answers were not used and whose rows are gone. */
export const HANDOFF_DROPPED_CHATS_MIGRATION_STATEMENTS: readonly string[] = [
  "CREATE TABLE IF NOT EXISTS handoff_dropped_chats (pipeline_id TEXT NOT NULL REFERENCES handoff_pipelines(pipeline_id) ON DELETE CASCADE, stage_key TEXT NOT NULL, thread_id TEXT NOT NULL, PRIMARY KEY (pipeline_id, stage_key))",
];

export interface StoredStageResult {
  result: StageResult | null;
  refusals: number;
}

export interface HandoffPendingSpawnRecord {
  pipelineId: string;
  stage: HandoffStage;
  stageKey: string;
  spec: unknown;
  createdAt: number;
}

export interface HandoffSqliteRepoOptions {
  db?: Database.Database;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface CreateHandoffPipelineInput {
  runId: string;
  projectId: string;
  environmentId: string | null;
  workspaceRoot: string | null;
  hostId: string | null;
  /** Whose settings and memory hold. Without it the run counts for the folder it was started in. */
  section?: SectionPlace | null;
  parentThreadId: string | null;
  routeKind: HandoffRouteKind;
  workType?: HandoffWorkType;
  title: string;
  goal: string;
  ownerWords?: string | null;
  milestone?: string | null;
  qualityLoopMode: HandoffQualityLoopMode;
  maxFixRounds: number;
  coderFixAttempts?: number;
  fixerEscalationAttempts?: number;
  autoEscalateFailures: number;
  maxParallelWorkers: number;
  pilotFirstRequired: boolean;
  parallelResearchEnabled?: boolean;
  riskTier?: "low" | "medium" | "high";
  quickLoopEligible?: boolean;
  allowGreenAutoAdvance: boolean;
  stage: HandoffStage;
  waveTasks: HandoffWaveTask[];
  runWorkspace?: RunWorkspaceInput | null;
  routePlan?: HandoffRoutePlan | null;
}

export interface UpdateHandoffPipelineStateInput {
  pipelineId: string;
  stage?: HandoffStage;
  status?: HandoffPipelineStatus;
  fixRound?: number;
  currentWaveIndex?: number;
  closingRound?: number;
  closingHistory?: HandoffClosingHistoryEntry[];
  infrastructureWaits?: HandoffPipelineRecord["infrastructureWaits"];
  infrastructureInterruptionCounts?: HandoffPipelineRecord["infrastructureInterruptionCounts"];
  humanStopReason?: HandoffHumanStopReason | null;
  ownerNeed?: string | null;
  waveTasks?: HandoffWaveTask[];
  setAside?: HandoffSetAside[];
  error?: string | null;
  completedAt?: number | null;
}

export interface InsertHandoffStageThreadInput {
  pipelineId: string;
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
  role: string;
  modelRole: string;
  providerId?: string | null;
  model?: string | null;
  waveIndex?: number | null;
  nodeId?: string | null;
  /** Left out for a new chat, which gets the form of today; null for one that may have begun before the last update. */
  formVersion?: number | null;
}

export interface CompleteHandoffStageThreadInput {
  threadId: string;
  status: Exclude<HandoffStageThreadStatus, "running">;
  verdict?: HandoffVerdictStatus | null;
  mergeLane?: HandoffMergeLane | null;
  summary?: string | null;
  blockers?: string[];
  waveTasks?: HandoffWaveTask[];
  ownerStop?: HandoffOwnerStop | null;
  error?: string | null;
}

export interface ListHandoffPipelinesInput {
  projectId?: string;
  status?: HandoffPipelineStatus;
  waitsForRelease?: true;
  limit?: number;
  offset?: number;
}

export type HandoffNoticeLevel = "info" | "warn" | "error";

export interface HandoffNoticeOutboxRecord {
  outboxId: string;
  pipelineId: string;
  eventKey: string;
  parentThreadId: string;
  title: string;
  body: string;
  level: HandoffNoticeLevel;
  attempts: number;
  firstAttemptAt: number;
  lastAttemptAt: number | null;
  deliveredAt: number | null;
  deliveryError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertHandoffNoticeOutboxInput {
  pipelineId: string;
  eventKey: string;
  parentThreadId: string;
  title: string;
  body: string;
  level: HandoffNoticeLevel;
  attempts?: number;
  deliveryError?: string | null;
}

export interface RecordHandoffNoticeOutboxAttemptInput {
  outboxId: string;
  delivered: boolean;
  error?: string | null;
}

export interface HandoffSpawnRecoveryState {
  stage: HandoffStage;
  attempts: number;
  firstAttemptAt: number;
  lastAttemptAt: number | null;
  lastError: string | null;
}

export interface RecordHandoffSpawnRecoveryFailureInput {
  pipelineId: string;
  stage: HandoffStage;
  error: string;
}

export interface HandoffSqliteRepo {
  migrate(): void;
  createPipeline(input: CreateHandoffPipelineInput): HandoffPipelineRecord;
  getPipelineByRunId(runId: string): HandoffPipelineRecord | null;
  getPipelineById(pipelineId: string): HandoffPipelineRecord | null;
  listPipelines(input?: ListHandoffPipelinesInput): HandoffPipelineRecord[];
  updatePipelineState(input: UpdateHandoffPipelineStateInput): HandoffPipelineRecord | null;
  /**
   * The run when this is news, null when its revert was recorded before or the project has no such run: a copy of a
   * project has the same history, but what is undone there still stands here.
   */
  recordRevert(projectId: string, runId: string, revert: RunRevert): HandoffPipelineRecord | null;
  saveLiveChecks(pipelineId: string, checks: readonly HandoffLiveCheck[]): void;
  saveOutcome(pipelineId: string, outcome: string): void;
  /**
   * Null takes it back. A later run on the same branch adds its commits to the same pull request, so the work of the
   * earlier one goes out together with it and no longer waits by itself.
   */
  savePullRequest(pipelineId: string, pullRequest: RunPullRequest | null): void;
  /**
   * Its work is delivered, and its folder is taken away next. With the same write the question of the owner is over: the yes
   * was given and carried out, and a run that waits for nobody is ended by the next look at it when the hub stops now.
   */
  noteDelivered(pipelineId: string): void;
  /** Its pull request is released, and this is looked at from now on. One write: a released run is never asked for its looks again. */
  noteRelease(pipelineId: string, releasedAt: number, checks: readonly HandoffLiveCheck[]): void;
  /** The time of the last change stays: buttons that were shown before a refused answer still fit the run. */
  saveOwnerAnswers(pipelineId: string, answers: readonly HandoffOwnerAnswer[]): void;
  /** Finished runs whose result the program still looks for on the running product. */
  listRunsWaitingForLiveChecks(): HandoffPipelineRecord[];
  /** Every run that has not ended, of one chat or one project when it is named. */
  listUnfinishedRuns(of?: { parentThreadId?: string; projectId?: string }): HandoffPipelineRecord[];
  /**
   * Every run of a project that claims a step of its plan, however old: one that has not ended, one whose pull request the
   * owner has not released, and one that was to complete a milestone. Work that was undone later claims nothing.
   */
  listClaims(projectId: string): HandoffPipelineRecord[];
  /** Every run whose own copy is still on a machine. */
  listRunsWithCopy(projectId?: string): HandoffPipelineRecord[];
  /** What earlier runs left is read by these: a section never reads what only runs elsewhere wrote. */
  runsBySection(section: SectionOrProject): RunsBySection;
  /** Runs of a machine whose section nobody has asked for yet. */
  listRunsWithoutSection(projectId: string, hostId: string): HandoffPipelineRecord[];
  noteSection(pipelineId: string, section: SectionPlace): void;
  /** The runs that ended last, whenever they began. */
  listLastFinishedRuns(input: { projectId?: string; notRuns?: readonly string[]; limit: number }): HandoffPipelineRecord[];
  markRunWorkspaceRemoved(pipelineId: string): HandoffPipelineRecord | null;
  setReviewChange(pipelineId: string, change: ReviewChange | null): void;
  storeReadingCopy(pipelineId: string, copy: RunWorkspace["readingCopy"]): void;
  insertStageThreadSync(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord;
  restartStageThreadAttempt(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord;
  findStageThreadByThreadId(threadId: string): HandoffStageThreadRecord | null;
  /** Gives the chat of a finished stage to another one. The finished row keeps its answer under an id of its own. */
  handChatOver(threadId: string, next: InsertHandoffStageThreadInput): HandoffStageThreadRecord;
  /** Undoes a handover whose task the chat did not take. */
  takeChatBack(threadId: string, stageKey: string): void;
  listStageThreads(pipelineId: string): HandoffStageThreadRecord[];
  completeStageThread(input: CompleteHandoffStageThreadInput): HandoffStageThreadRecord | null;
  /** Forgets an agent whose answer must not count, with everything it handed in. */
  dropStageThread(threadId: string): void;
  /** The latest chat dropped for each stage key: its key in BB still leads to it. */
  listDroppedChats(pipelineId: string): Map<string, string>;
  getSidebarBadgesByThreadIds(threadIds: readonly string[]): Record<string, HandoffSidebarThreadBadge | null>;
  getSpawnRecoveryState(pipelineId: string, stage: HandoffStage): HandoffSpawnRecoveryState | null;
  recordSpawnRecoveryFailure(input: RecordHandoffSpawnRecoveryFailureInput): HandoffSpawnRecoveryState;
  clearSpawnRecoveryState(pipelineId: string, stage?: HandoffStage): void;
  recordPendingSpawn(input: { pipelineId: string; stage: HandoffStage; stageKey: string; spec: unknown }): void;
  clearPendingSpawn(pipelineId: string, stageKey?: string): void;
  listPendingSpawns(pipelineId: string): HandoffPendingSpawnRecord[];
  /** The owner has answered: what the ended agents of this run asked for must not stop it again. */
  settleOwnerStops(pipelineId: string): void;
  /** Whether the answer of this chat would still be used. */
  takesStageResult(threadId: string): boolean;
  /**
   * `result: null` notes a refused form; an earlier accepted one no longer counts then. Only a refusal of the
   * content counts towards letting a large plan through, a misshapen form does not.
   */
  saveStageResult(input: { threadId: string; pipelineId: string; result: StageResult | null; misshapen?: boolean }): void;
  readStageResult(threadId: string): StoredStageResult;
  upsertNoticeOutbox(input: UpsertHandoffNoticeOutboxInput): HandoffNoticeOutboxRecord;
  listUndeliveredNoticeOutbox(input?: { limit?: number; offset?: number }): HandoffNoticeOutboxRecord[];
  recordNoticeOutboxAttempt(input: RecordHandoffNoticeOutboxAttemptInput): HandoffNoticeOutboxRecord | null;
  markNoticeOutboxDelivered(input: { pipelineId: string; eventKey: string; body?: string }): void;
  markNoticeOutboxStopped(input: { outboxId: string; error: string }): void;
}

interface HandoffPipelineRow {
  pipeline_id: string;
  run_id: string;
  project_id: string;
  environment_id: string | null;
  workspace_root: string | null;
  host_id: string | null;
  parent_thread_id: string | null;
  route_kind: string;
  work_type: string;
  title: string;
  goal: string;
  owner_words: string | null;
  quality_loop_mode: string;
  max_fix_rounds: number;
  coder_fix_attempts: number | null;
  fixer_escalation_attempts: number | null;
  auto_escalate_failures: number;
  max_parallel_workers: number;
  pilot_first_required: number;
  parallel_research_enabled: number | null;
  risk_tier: string | null;
  quick_loop_eligible: number | null;
  allow_green_auto_advance: number;
  stage: string;
  status: string;
  fix_round: number;
  current_wave_index: number;
  closing_round: number | null;
  closing_history_json: string | null;
  infrastructure_waits_json: string | null;
  infrastructure_interruption_counts_json: string | null;
  spawn_recovery_stage: string | null;
  failed_stage: string | null;
  spawn_recovery_attempts: number | null;
  spawn_recovery_first_attempt_at: number | null;
  spawn_recovery_last_attempt_at: number | null;
  spawn_recovery_last_error: string | null;
  human_stop_reason: string | null;
  owner_need: string | null;
  owner_answers_json: string | null;
  wave_tasks_json: string;
  section_folder: string | null;
  section_top: string | null;
  run_workspace_json: string | null;
  review_change_json: string | null;
  route_plan_json: string | null;
  set_aside_json: string | null;
  revert_json: string | null;
  live_checks_json: string | null;
  outcome: string | null;
  pull_request_json: string | null;
  milestone: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface HandoffStageThreadRow {
  stage_thread_id: string;
  pipeline_id: string;
  stage: string;
  stage_key: string;
  thread_id: string;
  role: string;
  model_role: string;
  provider_id: string | null;
  model: string | null;
  wave_index: number | null;
  node_id: string | null;
  status: string;
  verdict: string | null;
  merge_lane: string | null;
  summary: string | null;
  blockers_json: string;
  wave_tasks_json: string;
  owner_stop_json: string | null;
  form_version: number | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface HandoffNoticeOutboxRow {
  outbox_id: string;
  pipeline_id: string;
  event_key: string;
  parent_thread_id: string;
  title: string;
  body: string;
  level: string;
  attempts: number;
  first_attempt_at: number;
  last_attempt_at: number | null;
  delivered_at: number | null;
  delivery_error: string | null;
  created_at: number;
  updated_at: number;
}

function parseJsonArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return {};
  }
  return {};
}

function stringifyJsonArray(value: readonly unknown[]): string {
  return JSON.stringify(value);
}

function boundedSchemaText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars - 1).trimEnd() + "…";
}

function sanitizeOwnerNeedForStorage(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : boundedSchemaText(trimmed, OWNER_NEED_MAX_CHARS);
}

function sanitizeClosingHistoryForStorage(
  entries: readonly HandoffClosingHistoryEntry[],
): HandoffClosingHistoryEntry[] {
  return entries.slice(-40).map((entry) => ({
    round: entry.round,
    openItems: entry.openItems
      .map((item) => item.trim())
      .filter((item) => item !== "")
      .slice(0, 80)
      .map((item) => boundedSchemaText(item, 2000)),
    ...(entry.originStage === undefined ? {} : { originStage: entry.originStage }),
    ...(entry.originNodeId === undefined
      ? {}
      : { originNodeId: boundedSchemaText(entry.originNodeId, 160) }),
  }));
}

function formVersionOf({ formVersion }: InsertHandoffStageThreadInput): number | null {
  return formVersion === undefined ? STAGE_FORM_VERSION : formVersion;
}

function hasLaterRetryStageThread(
  database: Database.Database,
  existing: HandoffStageThreadRow,
): boolean {
  const rows = database
    .prepare("SELECT stage_key FROM handoff_stage_threads WHERE pipeline_id = ?")
    .all(existing.pipeline_id) as Array<{ stage_key: string }>;
  return rows.some((row) =>
    isSameStageWork(row.stage_key, existing.stage_key) && retryNumberOf(row.stage_key) > retryNumberOf(existing.stage_key));
}

/**
 * Once a fixer or the judge has started from a round of reviews, that round is closed: a late answer would change
 * the findings they were given, and with them every number. The reviewer looks at the next round again.
 */
function runMovedOnFromReview(database: Database.Database, existing: HandoffStageThreadRow): boolean {
  return existing.stage === "review_fanout" && database
    .prepare("SELECT 1 FROM handoff_stage_threads WHERE pipeline_id = ? AND stage <> 'review_fanout' AND created_at > ? LIMIT 1")
    .get(existing.pipeline_id, existing.created_at) !== undefined;
}

/** A chat that was given up may still answer, unless a newer one took its place. */
function takesLateResult(database: Database.Database, existing: HandoffStageThreadRow): boolean {
  return existing.status === "failed" &&
    !hasLaterRetryStageThread(database, existing) &&
    !runMovedOnFromReview(database, existing);
}

function toPipelineRecord(row: HandoffPipelineRow): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: row.pipeline_id,
    runId: row.run_id,
    projectId: row.project_id,
    environmentId: row.environment_id,
    workspaceRoot: row.workspace_root,
    hostId: row.host_id,
    parentThreadId: row.parent_thread_id,
    routeKind: row.route_kind,
    workType: row.work_type,
    title: row.title,
    goal: row.goal,
    ownerWords: row.owner_words,
    qualityLoopMode: row.quality_loop_mode,
    maxFixRounds: row.max_fix_rounds,
    ...(typeof row.coder_fix_attempts === "number" ? { coderFixAttempts: row.coder_fix_attempts } : {}),
    ...(typeof row.fixer_escalation_attempts === "number"
      ? { fixerEscalationAttempts: row.fixer_escalation_attempts }
      : {}),
    autoEscalateFailures: row.auto_escalate_failures,
    maxParallelWorkers: row.max_parallel_workers,
    pilotFirstRequired: row.pilot_first_required !== 0,
    ...(typeof row.parallel_research_enabled === "number"
      ? { parallelResearchEnabled: row.parallel_research_enabled !== 0 }
      : {}),
    ...(row.risk_tier === "low" || row.risk_tier === "medium" || row.risk_tier === "high"
      ? { riskTier: row.risk_tier }
      : {}),
    ...(typeof row.quick_loop_eligible === "number"
      ? { quickLoopEligible: row.quick_loop_eligible !== 0 }
      : {}),
    allowGreenAutoAdvance: row.allow_green_auto_advance !== 0,
    stage: row.stage,
    failedStage: row.failed_stage ?? null,
    status: row.status,
    fixRound: row.fix_round,
    currentWaveIndex: row.current_wave_index,
    closingRound: row.closing_round ?? 0,
    closingHistory: parseJsonArray(row.closing_history_json ?? "[]"),
    infrastructureWaits: parseJsonObject(row.infrastructure_waits_json ?? "{}"),
    infrastructureInterruptionCounts: parseJsonObject(row.infrastructure_interruption_counts_json ?? "{}"),
    // Finished work asks nothing. The question that was open before the last yes stayed beside it up to v1.21.1, and an agent
    // read that approval is still missing.
    humanStopReason: row.status === "completed" ? null : row.human_stop_reason,
    ownerNeed: row.status === "completed" ? null : row.owner_need,
    ownerAnswers: parseJsonArray(row.owner_answers_json ?? "[]"),
    section: row.section_folder === null ? null : { folder: row.section_folder, top: row.section_top },
    runWorkspace: row.run_workspace_json === null ? null : JSON.parse(row.run_workspace_json) as unknown,
    reviewChange: row.review_change_json === null ? null : JSON.parse(row.review_change_json) as unknown,
    routePlan: row.route_plan_json === null ? null : JSON.parse(row.route_plan_json) as unknown,
    waveTasks: parseJsonArray(row.wave_tasks_json),
    setAside: parseJsonArray(row.set_aside_json ?? "[]"),
    revert: row.revert_json === null ? null : JSON.parse(row.revert_json) as unknown,
    liveChecks: parseJsonArray(row.live_checks_json ?? "[]"),
    outcome: row.outcome,
    pullRequest: row.pull_request_json === null ? null : JSON.parse(row.pull_request_json) as unknown,
    milestone: row.milestone,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function toStageThreadRecord(row: HandoffStageThreadRow): HandoffStageThreadRecord {
  return handoffStageThreadRecordSchema.parse({
    stageThreadId: row.stage_thread_id,
    pipelineId: row.pipeline_id,
    stage: row.stage,
    stageKey: row.stage_key,
    threadId: row.thread_id,
    role: row.role,
    modelRole: row.model_role,
    providerId: row.provider_id,
    model: row.model,
    waveIndex: row.wave_index,
    nodeId: row.node_id,
    status: row.status,
    verdict: row.verdict,
    mergeLane: row.merge_lane,
    summary: row.summary,
    blockers: parseJsonArray(row.blockers_json),
    waveTasks: parseJsonArray(row.wave_tasks_json),
    ownerStop: row.owner_stop_json === null ? null : JSON.parse(row.owner_stop_json) as unknown,
    formVersion: row.form_version,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  });
}

function toNoticeOutboxRecord(row: HandoffNoticeOutboxRow): HandoffNoticeOutboxRecord {
  return {
    outboxId: row.outbox_id,
    pipelineId: row.pipeline_id,
    eventKey: row.event_key,
    parentThreadId: row.parent_thread_id,
    title: row.title,
    body: row.body,
    level: row.level === "error" || row.level === "warn" ? row.level : "info",
    attempts: row.attempts,
    firstAttemptAt: row.first_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    deliveredAt: row.delivered_at,
    deliveryError: row.delivery_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const WAITS_FOR_RELEASE = "status = 'completed' AND pull_request_json IS NOT NULL AND json_extract(pull_request_json, '$.releasedAt') IS NULL";

function pipelineSelectColumns(): string {
  return "pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, parent_thread_id, " +
    "route_kind, work_type, title, goal, owner_words, quality_loop_mode, max_fix_rounds, coder_fix_attempts, " +
    "fixer_escalation_attempts, auto_escalate_failures, " +
    "max_parallel_workers, pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, stage, status, fix_round, " +
    "current_wave_index, failed_stage, closing_round, closing_history_json, infrastructure_waits_json, infrastructure_interruption_counts_json, " +
    "spawn_recovery_stage, spawn_recovery_attempts, spawn_recovery_first_attempt_at, spawn_recovery_last_attempt_at, spawn_recovery_last_error, " +
    "human_stop_reason, owner_need, owner_answers_json, wave_tasks_json, section_folder, section_top, run_workspace_json, review_change_json, route_plan_json, set_aside_json, revert_json, live_checks_json, outcome, pull_request_json, milestone, error, created_at, updated_at, completed_at";
}

function stageThreadSelectColumns(): string {
  return "stage_thread_id, pipeline_id, stage, stage_key, thread_id, role, model_role, provider_id, model, " +
    "wave_index, node_id, status, verdict, merge_lane, summary, blockers_json, wave_tasks_json, owner_stop_json, form_version, error, " +
    "created_at, updated_at, completed_at";
}

function readPipelineRow(
  database: Database.Database,
  field: "pipeline_id" | "run_id",
  value: string,
): HandoffPipelineRow | null {
  const row = database
    .prepare("SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines WHERE " + field + " = ?")
    .get(value) as HandoffPipelineRow | undefined;
  return row === undefined ? null : row;
}

function readStageThreadRow(
  database: Database.Database,
  threadId: string,
): HandoffStageThreadRow | null {
  const row = database
    .prepare("SELECT " + stageThreadSelectColumns() + " FROM handoff_stage_threads WHERE thread_id = ?")
    .get(threadId) as HandoffStageThreadRow | undefined;
  return row === undefined ? null : row;
}

function readNoticeOutboxRow(
  database: Database.Database,
  outboxId: string,
): HandoffNoticeOutboxRow | null {
  const row = database
    .prepare("SELECT * FROM handoff_notice_outbox WHERE outbox_id = ?")
    .get(outboxId) as HandoffNoticeOutboxRow | undefined;
  return row === undefined ? null : row;
}

function readNoticeOutboxRowByKey(
  database: Database.Database,
  pipelineId: string,
  eventKey: string,
): HandoffNoticeOutboxRow | null {
  const row = database
    .prepare("SELECT * FROM handoff_notice_outbox WHERE pipeline_id = ? AND event_key = ?")
    .get(pipelineId, eventKey) as HandoffNoticeOutboxRow | undefined;
  return row === undefined ? null : row;
}

export function createHandoffSqliteRepo(
  bb: BbPluginApi,
  options?: HandoffSqliteRepoOptions,
): HandoffSqliteRepo {
  const logger = options?.logger ?? createLogger("HandoffSqliteRepo");
  const nowFn = options?.nowFn ?? (() => Date.now());
  let db: Database.Database | null = options?.db ?? null;

  let pipelineColumnsEnsured = false;
  let noticeOutboxSchemaEnsured = false;

  function ensureDb(): Database.Database {
    if (db === null) {
      db = bb.storage.database();
    }
    db.pragma("foreign_keys = ON");
    if (!noticeOutboxSchemaEnsured) {
      db.exec(HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS[0]!);
      try {
        db.exec(HANDOFF_PENDING_SPAWN_MIGRATION_STATEMENTS[0]!);
        db.exec(HANDOFF_STAGE_RESULT_MIGRATION_STATEMENTS[0]!);
        db.exec(HANDOFF_DROPPED_CHATS_MIGRATION_STATEMENTS[0]!);
      } catch {
        // handoff_pipelines may not exist before migrate(); migrate() creates the table then.
      }
      noticeOutboxSchemaEnsured = true;
    }
    if (!pipelineColumnsEnsured) {
      try {
        const cols = db.prepare("PRAGMA table_info(handoff_pipelines)").all() as Array<{ name: string }>;
        if (cols.length > 0) {
          const names = new Set(cols.map((c) => c.name));
          if (!names.has("risk_tier")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN risk_tier TEXT");
          }
          if (!names.has("quick_loop_eligible")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN quick_loop_eligible INTEGER");
          }
          // v1.9.0 closing-round state is conditional because SQLite has no ADD COLUMN IF NOT EXISTS.
          // These ALTERs are additive only; shipped migration statements remain unchanged.
          if (!names.has("closing_round")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN closing_round INTEGER NOT NULL DEFAULT 0");
          }
          if (!names.has("closing_history_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN closing_history_json TEXT NOT NULL DEFAULT '[]'");
          }
          if (!names.has("human_stop_reason")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN human_stop_reason TEXT");
          }
          if (!names.has("owner_need")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN owner_need TEXT");
          }
          if (!names.has("infrastructure_waits_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN infrastructure_waits_json TEXT NOT NULL DEFAULT '{}'");
          }
          if (!names.has("infrastructure_interruption_counts_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN infrastructure_interruption_counts_json TEXT NOT NULL DEFAULT '{}'");
          }
          if (!names.has("milestone")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN milestone TEXT");
          }
          if (!names.has("failed_stage")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN failed_stage TEXT");
          }
          if (!names.has("spawn_recovery_stage")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN spawn_recovery_stage TEXT");
          }
          if (!names.has("spawn_recovery_attempts")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN spawn_recovery_attempts INTEGER NOT NULL DEFAULT 0");
          }
          if (!names.has("spawn_recovery_first_attempt_at")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN spawn_recovery_first_attempt_at INTEGER");
          }
          if (!names.has("spawn_recovery_last_attempt_at")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN spawn_recovery_last_attempt_at INTEGER");
          }
          if (!names.has("spawn_recovery_last_error")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN spawn_recovery_last_error TEXT");
          }
          if (!names.has("run_workspace_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN run_workspace_json TEXT");
          }
          if (!names.has("review_change_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN review_change_json TEXT");
          }
          if (!names.has("route_plan_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN route_plan_json TEXT");
          }
          if (!names.has("set_aside_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN set_aside_json TEXT");
          }
          if (!names.has("revert_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN revert_json TEXT");
          }
          if (!names.has("owner_words")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN owner_words TEXT");
          }
          if (!names.has("owner_answers_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN owner_answers_json TEXT");
          }
          if (!names.has("live_checks_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN live_checks_json TEXT");
          }
          if (!names.has("outcome")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN outcome TEXT");
          }
          if (!names.has("section_folder")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN section_folder TEXT");
          }
          if (!names.has("section_top")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN section_top TEXT");
          }
          if (!names.has("pull_request_json")) {
            db.exec("ALTER TABLE handoff_pipelines ADD COLUMN pull_request_json TEXT");
          }
          const stageColumns = db.prepare("PRAGMA table_info(handoff_stage_threads)").all() as Array<{ name: string }>;
          if (stageColumns.length > 0 && !stageColumns.some((column) => column.name === "owner_stop_json")) {
            db.exec("ALTER TABLE handoff_stage_threads ADD COLUMN owner_stop_json TEXT");
          }
          if (stageColumns.length > 0 && !stageColumns.some((column) => column.name === "form_version")) {
            db.exec("ALTER TABLE handoff_stage_threads ADD COLUMN form_version INTEGER");
          }
          pipelineColumnsEnsured = true;
        }
      } catch {
        // Table may not exist yet before migrate() runs.
      }
    }
    return db;
  }

  function migrate(): void {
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
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
      ...HANDOFF_V160_MIGRATION_STATEMENTS,
      ...HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
      ...HANDOFF_PENDING_SPAWN_MIGRATION_STATEMENTS,
      ...HANDOFF_STAGE_RESULT_MIGRATION_STATEMENTS,
      ...HANDOFF_DROPPED_CHATS_MIGRATION_STATEMENTS,
    ];
    bb.storage.migrate(target, statements);
    logger.info("migrate", "Handoff SQLite migrations applied", {
      handoffStatementCount: HANDOFF_MIGRATION_STATEMENTS.length,
    });
  }

  function createPipeline(input: CreateHandoffPipelineInput): HandoffPipelineRecord {
    const database = ensureDb();
    const now = nowFn();
    const pipelineId = "hp_" + randomUUID();
    const insert = database.transaction(() => {
      database.prepare(
        "INSERT INTO handoff_pipelines (pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, " +
          "parent_thread_id, route_kind, work_type, title, goal, owner_words, quality_loop_mode, max_fix_rounds, " +
          "coder_fix_attempts, fixer_escalation_attempts, auto_escalate_failures, " +
          "max_parallel_workers, pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, stage, status, fix_round, " +
          "current_wave_index, wave_tasks_json, section_folder, section_top, run_workspace_json, route_plan_json, error, created_at, updated_at, completed_at) VALUES " +
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 0, 0, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)",
      ).run(
        pipelineId,
        input.runId,
        input.projectId,
        input.environmentId,
        input.workspaceRoot,
        input.hostId,
        input.parentThreadId,
        input.routeKind,
        input.workType ?? "backend",
        input.title,
        input.goal,
        input.ownerWords ?? null,
        input.qualityLoopMode,
        input.maxFixRounds,
        input.coderFixAttempts ?? null,
        input.fixerEscalationAttempts ?? null,
        input.autoEscalateFailures,
        input.maxParallelWorkers,
        input.pilotFirstRequired ? 1 : 0,
        input.parallelResearchEnabled === undefined ? null : input.parallelResearchEnabled ? 1 : 0,
        input.riskTier ?? null,
        input.quickLoopEligible === undefined ? null : input.quickLoopEligible ? 1 : 0,
        input.allowGreenAutoAdvance ? 1 : 0,
        input.stage,
        stringifyJsonArray(input.waveTasks),
        input.section?.folder ?? null,
        input.section?.top ?? null,
        (input.runWorkspace ?? null) === null ? null : JSON.stringify(input.runWorkspace),
        (input.routePlan ?? null) === null ? null : JSON.stringify(input.routePlan),
        now,
        now,
      );
      if (input.milestone) database.prepare("UPDATE handoff_pipelines SET milestone = ? WHERE pipeline_id = ?").run(input.milestone, pipelineId);
      const row = readPipelineRow(database, "pipeline_id", pipelineId);
      if (row === null) {
        throw new Error("handoff_pipeline_insert_missing");
      }
      // Read back before the commit: one row that cannot be read would break every list of runs.
      return toPipelineRecord(row);
    });
    return insert();
  }

  function getPipelineByRunId(runId: string): HandoffPipelineRecord | null {
    const row = readPipelineRow(ensureDb(), "run_id", runId);
    return row === null ? null : toPipelineRecord(row);
  }

  function getPipelineById(pipelineId: string): HandoffPipelineRecord | null {
    const row = readPipelineRow(ensureDb(), "pipeline_id", pipelineId);
    return row === null ? null : toPipelineRecord(row);
  }

  function listPipelines(input?: ListHandoffPipelinesInput): HandoffPipelineRecord[] {
    const database = ensureDb();
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (input?.projectId !== undefined) {
      clauses.push("project_id = ?");
      values.push(input.projectId);
    }
    if (input?.status !== undefined) {
      clauses.push("status = ?");
      values.push(input.status);
    }
    if (input?.waitsForRelease === true) {
      clauses.push(WAITS_FOR_RELEASE);
    }
    const whereSql = clauses.length === 0 ? "" : " WHERE " + clauses.join(" AND ");
    const limit = input?.limit ?? 50;
    const offset = Math.max(0, input?.offset ?? 0);
    // A run may wait for days and end after many younger ones. A list of ended runs is cut by when they ended.
    const age = input?.status !== undefined && hasEnded(input.status) ? "COALESCE(completed_at, updated_at)" : "created_at";
    const rows = database
      .prepare(
        "SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines" + whereSql +
          " ORDER BY " + age + " DESC, pipeline_id DESC LIMIT ? OFFSET ?",
      )
      .all(...values, limit, offset) as HandoffPipelineRow[];
    return readable(rows);
  }

  function updatePipelineState(input: UpdateHandoffPipelineStateInput): HandoffPipelineRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const assignments: string[] = ["updated_at = ?"];
    const values: Array<string | number | null> = [now];
    if (input.stage !== undefined) {
      assignments.push("stage = ?");
      values.push(input.stage);
    }
    if (input.stage === "failed") {
      // SQLite evaluates every SET expression against the old row, so this keeps the stage left behind.
      assignments.push("failed_stage = CASE WHEN stage = 'failed' THEN failed_stage ELSE stage END");
    }
    if (input.status !== undefined) {
      assignments.push("status = ?");
      values.push(input.status);
    }
    if (input.fixRound !== undefined) {
      assignments.push("fix_round = ?");
      values.push(input.fixRound);
    }
    if (input.currentWaveIndex !== undefined) {
      assignments.push("current_wave_index = ?");
      values.push(input.currentWaveIndex);
    }
    if (input.closingRound !== undefined) {
      assignments.push("closing_round = ?");
      values.push(input.closingRound);
    }
    if (input.closingHistory !== undefined) {
      assignments.push("closing_history_json = ?");
      values.push(stringifyJsonArray(sanitizeClosingHistoryForStorage(input.closingHistory)));
    }
    if (input.infrastructureWaits !== undefined) {
      assignments.push("infrastructure_waits_json = ?");
      values.push(JSON.stringify(input.infrastructureWaits));
    }
    if (input.infrastructureInterruptionCounts !== undefined) {
      assignments.push("infrastructure_interruption_counts_json = ?");
      values.push(JSON.stringify(input.infrastructureInterruptionCounts));
    }
    if (input.humanStopReason !== undefined) {
      assignments.push("human_stop_reason = ?");
      values.push(input.humanStopReason);
    }
    if (input.ownerNeed !== undefined) {
      assignments.push("owner_need = ?");
      values.push(sanitizeOwnerNeedForStorage(input.ownerNeed));
    }
    if (input.waveTasks !== undefined) {
      assignments.push("wave_tasks_json = ?");
      values.push(stringifyJsonArray(input.waveTasks));
    }
    if (input.setAside !== undefined) {
      assignments.push("set_aside_json = ?");
      values.push(JSON.stringify(input.setAside));
    }
    if (input.error !== undefined) {
      assignments.push("error = ?");
      values.push(input.error);
    }
    if (input.completedAt !== undefined) {
      assignments.push("completed_at = ?");
      values.push(input.completedAt);
    } else if (input.status !== undefined && hasEnded(input.status)) {
      assignments.push("completed_at = ?");
      values.push(now);
    }
    const update = database.transaction(() => {
      database.prepare(
        // Closed is final: a step that was under way must not bring the run back.
        "UPDATE handoff_pipelines SET " + assignments.join(", ") + " WHERE pipeline_id = ? AND status <> 'closed'",
      ).run(...values, input.pipelineId);
    });
    update();
    return getPipelineById(input.pipelineId);
  }

  function recordRevert(projectId: string, runId: string, revert: RunRevert): HandoffPipelineRecord | null {
    // The time of the last change stays: a run that ended long ago did not go on.
    const { changes } = ensureDb()
      .prepare("UPDATE handoff_pipelines SET revert_json = ? WHERE run_id = ? AND project_id = ? AND revert_json IS NULL")
      .run(JSON.stringify(runRevertSchema.parse(revert)), runId, projectId);
    return changes === 0 ? null : getPipelineByRunId(runId);
  }

  function saveLiveChecks(pipelineId: string, checks: readonly HandoffLiveCheck[]): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET live_checks_json = ? WHERE pipeline_id = ?").run(JSON.stringify(checks), pipelineId);
  }

  function saveOutcome(pipelineId: string, outcome: string): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET outcome = ? WHERE pipeline_id = ?").run(boundedSchemaText(outcome, OUTCOME_MAX_CHARS), pipelineId);
  }

  function savePullRequest(pipelineId: string, pullRequest: RunPullRequest | null): void {
    const database = ensureDb();
    database.transaction(() => {
      if (pullRequest !== null) {
        database.prepare(
          "UPDATE handoff_pipelines SET pull_request_json = NULL WHERE pipeline_id <> ? " +
            "AND json_extract(pull_request_json, '$.url') = ? AND json_extract(pull_request_json, '$.releasedAt') IS NULL",
        ).run(pipelineId, pullRequest.url);
      }
      database.prepare("UPDATE handoff_pipelines SET pull_request_json = ? WHERE pipeline_id = ?")
        .run(pullRequest === null ? null : JSON.stringify(runPullRequestSchema.parse(pullRequest)), pipelineId);
    })();
  }

  function noteDelivered(pipelineId: string): void {
    const now = nowFn();
    ensureDb().prepare(
      "UPDATE handoff_pipelines SET run_workspace_json = json_set(run_workspace_json, '$.deliveredAt', ?), " +
        "status = 'running', human_stop_reason = NULL, owner_need = NULL, updated_at = ? WHERE pipeline_id = ? AND status <> 'closed'",
    ).run(now, now, pipelineId);
  }

  function noteRelease(pipelineId: string, releasedAt: number, checks: readonly HandoffLiveCheck[]): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET pull_request_json = json_set(pull_request_json, '$.releasedAt', ?), live_checks_json = ? WHERE pipeline_id = ?")
      .run(releasedAt, JSON.stringify(checks), pipelineId);
  }

  function saveOwnerAnswers(pipelineId: string, answers: readonly HandoffOwnerAnswer[]): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET owner_answers_json = ? WHERE pipeline_id = ?").run(JSON.stringify(answers), pipelineId);
  }

  const namedUnreadable = new Set<string>();

  /** One run that cannot be read hides no other: every screen and every sweep reads a list of them. */
  function readable(rows: readonly HandoffPipelineRow[]): HandoffPipelineRecord[] {
    return rows.flatMap((row) => {
      try {
        return [toPipelineRecord(row)];
      } catch (error) {
        // The sweep comes by every minute.
        if (!namedUnreadable.has(row.run_id)) logger.warn("list", "A stored run cannot be read", { runId: row.run_id, error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
        namedUnreadable.add(row.run_id);
        return [];
      }
    });
  }

  function pipelinesWhere(condition: string, values: ReadonlyArray<string | number>, order = "created_at ASC, pipeline_id ASC"): HandoffPipelineRecord[] {
    const rows = ensureDb().prepare("SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines WHERE " + condition + " ORDER BY " + order)
      .all(...values) as HandoffPipelineRow[];
    return readable(rows);
  }

  function listUnfinishedRuns({ parentThreadId, projectId }: { parentThreadId?: string; projectId?: string } = {}): HandoffPipelineRecord[] {
    return pipelinesWhere(
      "status IN ('running', 'paused', 'awaiting_human')" + (parentThreadId === undefined ? "" : " AND parent_thread_id = ?") +
        (projectId === undefined ? "" : " AND project_id = ?"),
      [parentThreadId, projectId].filter((value) => value !== undefined),
    );
  }

  function listClaims(projectId: string): HandoffPipelineRecord[] {
    return pipelinesWhere(
      "project_id = ? AND (status IN ('running', 'paused', 'awaiting_human') OR (" + WAITS_FOR_RELEASE + ") " +
        "OR (status = 'completed' AND milestone IS NOT NULL AND revert_json IS NULL))",
      [projectId],
    );
  }

  function listRunsWithCopy(projectId?: string): HandoffPipelineRecord[] {
    return pipelinesWhere(
      "json_extract(run_workspace_json, '$.mode') = 'own' AND json_extract(run_workspace_json, '$.removedAt') IS NULL" +
        (projectId === undefined ? "" : " AND project_id = ?"),
      projectId === undefined ? [] : [projectId],
    );
  }

  function runsBySection(section: SectionOrProject): RunsBySection {
    if (section.folder === null) return { elsewhere: [], firstEndedHereAt: null };
    const rows = ensureDb().prepare(
      "SELECT run_id, host_id, section_folder, CASE WHEN status IN ('completed', 'failed') THEN completed_at END AS ended_at FROM handoff_pipelines " +
        "WHERE project_id = ? AND host_id IS NOT NULL",
    ).all(section.projectId) as { run_id: string; host_id: string; section_folder: string | null; ended_at: number | null }[];
    /** Null for a run of this machine that nobody has traced yet. One of another machine was elsewhere, whatever its folder. */
    const isHere = ({ host_id: hostId, section_folder: folder }: typeof rows[number]): boolean | null =>
      hostId !== section.hostId ? false : folder === null ? null : keyOfSection({ hostId, folder }) === keyOfSection(section);
    const ends = rows.filter((row) => isHere(row) === true).flatMap(({ ended_at: at }) => at ?? []);
    return { elsewhere: rows.filter((row) => isHere(row) === false).map(({ run_id: runId }) => runId), firstEndedHereAt: ends.length === 0 ? null : Math.min(...ends) };
  }

  function listRunsWithoutSection(projectId: string, hostId: string): HandoffPipelineRecord[] {
    return pipelinesWhere("project_id = ? AND host_id = ? AND section_folder IS NULL", [projectId, hostId]);
  }

  function noteSection(pipelineId: string, { folder, top }: SectionPlace): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET section_folder = ?, section_top = ? WHERE pipeline_id = ?").run(folder, top, pipelineId);
  }

  function listLastFinishedRuns({ projectId, notRuns, limit }: { projectId?: string; notRuns?: readonly string[]; limit: number }): HandoffPipelineRecord[] {
    return pipelinesWhere(
      "status IN ('completed', 'failed')" + (projectId === undefined ? "" : " AND project_id = ?") +
        (notRuns === undefined ? "" : " AND run_id NOT IN (SELECT value FROM json_each(?))"),
      [...(projectId === undefined ? [] : [projectId]), ...(notRuns === undefined ? [] : [JSON.stringify(notRuns)]), limit],
      "COALESCE(completed_at, created_at) DESC, pipeline_id DESC LIMIT ?",
    );
  }

  function listRunsWaitingForLiveChecks(): HandoffPipelineRecord[] {
    // Quotes inside a text are escaped in JSON, so this finds only the field itself.
    const rows = ensureDb()
      .prepare(
        "SELECT " + pipelineSelectColumns() + " FROM handoff_pipelines WHERE status = 'completed' " +
          "AND live_checks_json LIKE '%\"state\":\"waiting\"%' ORDER BY completed_at",
      )
      .all() as HandoffPipelineRow[];
    return readable(rows);
  }

  function insertStageThreadSync(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord {
    const database = ensureDb();
    const now = nowFn();
    const stageThreadId = "hst_" + randomUUID();
    const insert = database.transaction(() => {
      database.prepare(
        "INSERT INTO handoff_stage_threads (stage_thread_id, pipeline_id, stage, stage_key, thread_id, role, model_role, " +
          "provider_id, model, wave_index, node_id, status, verdict, merge_lane, summary, blockers_json, wave_tasks_json, " +
          "form_version, error, created_at, updated_at, completed_at) VALUES " +
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, '[]', '[]', ?, NULL, ?, ?, NULL)",
      ).run(
        stageThreadId,
        input.pipelineId,
        input.stage,
        input.stageKey,
        input.threadId,
        input.role,
        input.modelRole,
        input.providerId ?? null,
        input.model ?? null,
        input.waveIndex ?? null,
        input.nodeId ?? null,
        formVersionOf(input),
        now,
        now,
      );
    });
    insert();
    const row = readStageThreadRow(database, input.threadId);
    if (row === null) {
      throw new Error("handoff_stage_thread_insert_missing");
    }
    return toStageThreadRecord(row);
  }

  function restartStageThreadAttempt(input: InsertHandoffStageThreadInput): HandoffStageThreadRecord {
    const database = ensureDb();
    const existing = database
      .prepare(
        "SELECT " + stageThreadSelectColumns() + " FROM handoff_stage_threads WHERE pipeline_id = ? AND stage_key = ?",
      )
      .get(input.pipelineId, input.stageKey) as HandoffStageThreadRow | undefined;
    if (existing === undefined) {
      return insertStageThreadSync(input);
    }
    if (existing.status === "running") {
      if (existing.thread_id === input.threadId) {
        return toStageThreadRecord(existing);
      }
      throw new Error("handoff_stage_thread_restart_while_running");
    }
    const now = nowFn();
    // BB may hand out the same chat again; the form of its earlier attempt is no answer to the new one.
    database.prepare("DELETE FROM handoff_stage_results WHERE thread_id = ?").run(input.threadId);
    database.prepare(
      "UPDATE handoff_stage_threads SET thread_id = ?, role = ?, model_role = ?, provider_id = ?, model = ?, " +
        "wave_index = ?, node_id = ?, form_version = ?, status = 'running', verdict = NULL, merge_lane = NULL, summary = NULL, " +
        "blockers_json = '[]', wave_tasks_json = '[]', owner_stop_json = NULL, error = NULL, created_at = ?, updated_at = ?, completed_at = NULL " +
        "WHERE stage_thread_id = ?",
    ).run(
      input.threadId,
      input.role,
      input.modelRole,
      input.providerId ?? null,
      input.model ?? null,
      input.waveIndex ?? null,
      input.nodeId ?? null,
      formVersionOf(input),
      now,
      now,
      existing.stage_thread_id,
    );
    const row = readStageThreadRow(database, input.threadId);
    if (row === null) {
      throw new Error("handoff_stage_thread_restart_missing");
    }
    return toStageThreadRecord(row);
  }

  function findStageThreadByThreadId(threadId: string): HandoffStageThreadRecord | null {
    const row = readStageThreadRow(ensureDb(), threadId);
    return row === null ? null : toStageThreadRecord(row);
  }

  function handChatOver(threadId: string, next: InsertHandoffStageThreadInput): HandoffStageThreadRecord {
    const database = ensureDb();
    return database.transaction(() => {
      const earlier = readStageThreadRow(database, threadId);
      if (earlier === null || earlier.status === "running") throw new Error("handoff_stage_chat_in_use");
      const id = idOfEarlierStage(threadId, earlier.stage_key);
      database.prepare("UPDATE handoff_stage_threads SET thread_id = ? WHERE stage_thread_id = ?").run(id, earlier.stage_thread_id);
      database.prepare("UPDATE handoff_stage_results SET thread_id = ? WHERE thread_id = ?").run(id, threadId);
      return insertStageThreadSync({ ...next, threadId, formVersion: earlier.form_version });
    })();
  }

  function takeChatBack(threadId: string, stageKey: string): void {
    const database = ensureDb();
    database.transaction(() => {
      database.prepare("DELETE FROM handoff_stage_threads WHERE thread_id = ? AND stage_key = ?").run(threadId, stageKey);
      const earlier = database.prepare("SELECT thread_id AS id FROM handoff_stage_threads WHERE thread_id LIKE ? ESCAPE '\\' ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(threadId.replace(/[%_\\]/g, "\\$&") + "#%") as { id: string } | undefined;
      if (earlier === undefined) return;
      database.prepare("UPDATE handoff_stage_threads SET thread_id = ? WHERE thread_id = ?").run(threadId, earlier.id);
      database.prepare("UPDATE handoff_stage_results SET thread_id = ? WHERE thread_id = ?").run(threadId, earlier.id);
    })();
  }

  function listStageThreads(pipelineId: string): HandoffStageThreadRecord[] {
    const rows = ensureDb()
      .prepare(
        "SELECT " + stageThreadSelectColumns() + " FROM handoff_stage_threads WHERE pipeline_id = ? " +
          "ORDER BY created_at ASC, rowid ASC",
      )
      .all(pipelineId) as HandoffStageThreadRow[];
    return rows.map(toStageThreadRecord);
  }

  function completeStageThread(input: CompleteHandoffStageThreadInput): HandoffStageThreadRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const complete = database.transaction(() => {
      const existing = readStageThreadRow(database, input.threadId);
      if (existing === null) {
        return;
      }
      const acceptsLateResult = input.status === "completed" && takesLateResult(database, existing);
      if (existing.status !== "running" && !acceptsLateResult) {
        return;
      }
      database.prepare(
        "UPDATE handoff_stage_threads SET status = ?, verdict = ?, merge_lane = ?, summary = ?, blockers_json = ?, " +
          "wave_tasks_json = ?, owner_stop_json = ?, error = ?, updated_at = ?, completed_at = ? WHERE thread_id = ? " +
          "AND (status = 'running' OR (status = 'failed' AND ? = 1))",
      ).run(
        input.status,
        input.verdict ?? null,
        input.mergeLane ?? null,
        input.summary ?? null,
        stringifyJsonArray(input.blockers ?? []),
        stringifyJsonArray(input.waveTasks ?? []),
        (input.ownerStop ?? null) === null ? null : JSON.stringify(input.ownerStop),
        input.error ?? null,
        now,
        now,
        input.threadId,
        acceptsLateResult ? 1 : 0,
      );
    });
    complete();
    return findStageThreadByThreadId(input.threadId);
  }

  function getSidebarBadgesByThreadIds(
    threadIds: readonly string[],
  ): Record<string, HandoffSidebarThreadBadge | null> {
    const result: Record<string, HandoffSidebarThreadBadge | null> = {};
    const uniqueIds: string[] = [];
    for (const rawId of threadIds) {
      const trimmed = rawId.trim();
      if (trimmed !== "" && !(trimmed in result)) {
        result[trimmed] = null;
        uniqueIds.push(trimmed);
      }
    }
    if (uniqueIds.length === 0) {
      return result;
    }

    const database = ensureDb();
    const placeholders = uniqueIds.map(() => "?").join(", ");

    // 1. Direct stage threads (worker/reviewer/editor child threads)
    interface StageJoinRow {
      thread_id: string;
      role: string;
      run_id: string;
      title: string;
      route_kind: string;
      work_type: string;
      stage: string;
      status: string;
      updated_at: number;
    }
    const stageRows = database
      .prepare(
        "SELECT st.thread_id, st.role, p.run_id, p.title, p.route_kind, p.work_type, st.stage, p.status, p.updated_at " +
          "FROM handoff_stage_threads st JOIN handoff_pipelines p ON p.pipeline_id = st.pipeline_id " +
          "WHERE st.thread_id IN (" + placeholders + ") ORDER BY p.updated_at DESC",
      )
      .all(...uniqueIds) as StageJoinRow[];

    for (const row of stageRows) {
      if (result[row.thread_id] === null) {
        result[row.thread_id] = handoffSidebarThreadBadgeSchema.parse({
          runId: row.run_id,
          title: row.title,
          routeKind: row.route_kind,
          workType: row.work_type,
          stage: row.stage,
          status: row.status,
          role: row.role,
          isStageThread: true,
        });
      }
    }

    // 2. Parent threads (owner conversation threads owning a pipeline; active pipelines take precedence)
    interface ParentPipelineRow {
      parent_thread_id: string;
      run_id: string;
      title: string;
      route_kind: string;
      work_type: string;
      stage: string;
      status: string;
      updated_at: number;
    }
    const parentRows = database
      .prepare(
        "SELECT parent_thread_id, run_id, title, route_kind, work_type, stage, status, updated_at " +
          "FROM handoff_pipelines WHERE parent_thread_id IN (" + placeholders + ") " +
          "ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'awaiting_human' THEN 1 WHEN 'paused' THEN 2 ELSE 3 END ASC, updated_at DESC",
      )
      .all(...uniqueIds) as ParentPipelineRow[];

    for (const row of parentRows) {
      if (result[row.parent_thread_id] === null) {
        result[row.parent_thread_id] = handoffSidebarThreadBadgeSchema.parse({
          runId: row.run_id,
          title: row.title,
          routeKind: row.route_kind,
          workType: row.work_type,
          stage: row.stage,
          status: row.status,
          role: null,
          isStageThread: false,
        });
      }
    }

    return result;
  }

  function dropStageThread(threadId: string): void {
    const database = ensureDb();
    database.transaction(() => {
      database.prepare(
        "INSERT OR REPLACE INTO handoff_dropped_chats (pipeline_id, stage_key, thread_id) " +
          "SELECT pipeline_id, stage_key, thread_id FROM handoff_stage_threads WHERE thread_id = ?",
      ).run(threadId);
      database.prepare("DELETE FROM handoff_stage_results WHERE thread_id = ?").run(threadId);
      database.prepare("DELETE FROM handoff_stage_threads WHERE thread_id = ?").run(threadId);
    })();
  }

  function listDroppedChats(pipelineId: string): Map<string, string> {
    const rows = ensureDb().prepare("SELECT stage_key, thread_id FROM handoff_dropped_chats WHERE pipeline_id = ?").all(pipelineId) as
      Array<{ stage_key: string; thread_id: string }>;
    return new Map(rows.map((row) => [row.stage_key, row.thread_id]));
  }

  function setReviewChange(pipelineId: string, change: ReviewChange | null): void {
    ensureDb().prepare("UPDATE handoff_pipelines SET review_change_json = ? WHERE pipeline_id = ?")
      .run(change === null ? null : JSON.stringify(change), pipelineId);
  }

  function changeRunWorkspace(pipelineId: string, change: Partial<RunWorkspace>): HandoffPipelineRecord | null {
    const database = ensureDb();
    const existing = getPipelineById(pipelineId);
    const runWorkspace = existing?.runWorkspace ?? null;
    if (runWorkspace === null) return existing;
    database.prepare("UPDATE handoff_pipelines SET run_workspace_json = ? WHERE pipeline_id = ?")
      .run(JSON.stringify({ ...runWorkspace, ...change }), pipelineId);
    return getPipelineById(pipelineId);
  }

  function markRunWorkspaceRemoved(pipelineId: string): HandoffPipelineRecord | null {
    return changeRunWorkspace(pipelineId, { removedAt: nowFn() });
  }

  function storeReadingCopy(pipelineId: string, readingCopy: RunWorkspace["readingCopy"]): void {
    changeRunWorkspace(pipelineId, { readingCopy });
  }

  function spawnRecoveryStateFromRow(
    row: HandoffPipelineRow | null,
    stage: HandoffStage,
  ): HandoffSpawnRecoveryState | null {
    if (
      row === null ||
      row.spawn_recovery_stage !== stage ||
      row.spawn_recovery_first_attempt_at === null ||
      (row.spawn_recovery_attempts ?? 0) <= 0
    ) {
      return null;
    }
    return {
      stage,
      attempts: row.spawn_recovery_attempts ?? 0,
      firstAttemptAt: row.spawn_recovery_first_attempt_at,
      lastAttemptAt: row.spawn_recovery_last_attempt_at,
      lastError: row.spawn_recovery_last_error,
    };
  }

  function getSpawnRecoveryState(pipelineId: string, stage: HandoffStage): HandoffSpawnRecoveryState | null {
    return spawnRecoveryStateFromRow(readPipelineRow(ensureDb(), "pipeline_id", pipelineId), stage);
  }

  function recordSpawnRecoveryFailure(
    input: RecordHandoffSpawnRecoveryFailureInput,
  ): HandoffSpawnRecoveryState {
    const database = ensureDb();
    const existing = readPipelineRow(database, "pipeline_id", input.pipelineId);
    if (existing === null) {
      throw new Error("handoff_pipeline_missing");
    }
    const prior = spawnRecoveryStateFromRow(existing, input.stage);
    const now = nowFn();
    const attempts = (prior?.attempts ?? 0) + 1;
    const firstAttemptAt = prior?.firstAttemptAt ?? now;
    database.prepare(
      "UPDATE handoff_pipelines SET spawn_recovery_stage = ?, spawn_recovery_attempts = ?, " +
        "spawn_recovery_first_attempt_at = ?, spawn_recovery_last_attempt_at = ?, spawn_recovery_last_error = ?, updated_at = ? " +
        "WHERE pipeline_id = ?",
    ).run(input.stage, attempts, firstAttemptAt, now, input.error, now, input.pipelineId);
    return {
      stage: input.stage,
      attempts,
      firstAttemptAt,
      lastAttemptAt: now,
      lastError: input.error,
    };
  }

  function clearSpawnRecoveryState(pipelineId: string, stage?: HandoffStage): void {
    const database = ensureDb();
    if (stage === undefined) {
      database.prepare(
        "UPDATE handoff_pipelines SET spawn_recovery_stage = NULL, spawn_recovery_attempts = 0, " +
          "spawn_recovery_first_attempt_at = NULL, spawn_recovery_last_attempt_at = NULL, spawn_recovery_last_error = NULL " +
          "WHERE pipeline_id = ?",
      ).run(pipelineId);
      return;
    }
    database.prepare(
      "UPDATE handoff_pipelines SET spawn_recovery_stage = NULL, spawn_recovery_attempts = 0, " +
        "spawn_recovery_first_attempt_at = NULL, spawn_recovery_last_attempt_at = NULL, spawn_recovery_last_error = NULL " +
        "WHERE pipeline_id = ? AND spawn_recovery_stage = ?",
    ).run(pipelineId, stage);
  }

  function recordPendingSpawn(input: { pipelineId: string; stage: HandoffStage; stageKey: string; spec: unknown }): void {
    ensureDb().prepare(
      "INSERT INTO handoff_pending_spawns (pipeline_id, stage_key, stage, spec_json, created_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(pipeline_id, stage_key) DO UPDATE SET stage = excluded.stage, spec_json = excluded.spec_json, created_at = excluded.created_at",
    ).run(input.pipelineId, input.stageKey, input.stage, JSON.stringify(input.spec ?? null), nowFn());
  }

  function clearPendingSpawn(pipelineId: string, stageKey?: string): void {
    const database = ensureDb();
    if (stageKey === undefined) {
      database.prepare("DELETE FROM handoff_pending_spawns WHERE pipeline_id = ?").run(pipelineId);
      return;
    }
    database.prepare("DELETE FROM handoff_pending_spawns WHERE pipeline_id = ? AND stage_key = ?").run(pipelineId, stageKey);
  }

  function listPendingSpawns(pipelineId: string): HandoffPendingSpawnRecord[] {
    const rows = ensureDb()
      .prepare(
        "SELECT pipeline_id, stage_key, stage, spec_json, created_at FROM handoff_pending_spawns " +
          "WHERE pipeline_id = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(pipelineId) as Array<{
        pipeline_id: string;
        stage_key: string;
        stage: string;
        spec_json: string;
        created_at: number;
      }>;
    const records: HandoffPendingSpawnRecord[] = [];
    for (const row of rows) {
      const stage = handoffStageSchema.safeParse(row.stage);
      if (!stage.success) {
        continue;
      }
      let spec: unknown = null;
      try {
        spec = JSON.parse(row.spec_json) as unknown;
      } catch {
        spec = null;
      }
      records.push({
        pipelineId: row.pipeline_id,
        stage: stage.data,
        stageKey: row.stage_key,
        spec,
        createdAt: row.created_at,
      });
    }
    return records;
  }

  function settleOwnerStops(pipelineId: string): void {
    // What was asked stays: it tells the questions the owner has heard from findings nobody showed. Another reason to
    // stop was no question, whatever the agent wrote beside it.
    ensureDb().prepare(
      "UPDATE handoff_stage_threads SET owner_stop_json = json_object('reason', 'none', 'need', " +
        "CASE WHEN json_extract(owner_stop_json, '$.reason') IN ('owner_input', 'no_go', 'none') THEN json_extract(owner_stop_json, '$.need') END) " +
        "WHERE pipeline_id = ? AND status <> 'running' AND COALESCE(verdict, '') <> 'pass'",
    ).run(pipelineId);
  }

  function takesStageResult(threadId: string): boolean {
    const database = ensureDb();
    const row = readStageThreadRow(database, threadId);
    return row !== null && (row.status === "running" || takesLateResult(database, row));
  }

  function saveStageResult(input: { threadId: string; pipelineId: string; result: StageResult | null; misshapen?: boolean }): void {
    const refused = input.result === null && input.misshapen !== true ? 1 : 0;
    ensureDb().prepare(
      "INSERT INTO handoff_stage_results (thread_id, pipeline_id, result_json, refusals, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET result_json = excluded.result_json, " +
        "refusals = handoff_stage_results.refusals + excluded.refusals, updated_at = excluded.updated_at",
    ).run(input.threadId, input.pipelineId, input.result === null ? null : JSON.stringify(input.result), refused, nowFn());
  }

  function readStageResult(threadId: string): StoredStageResult {
    const row = ensureDb()
      .prepare("SELECT result_json, refusals FROM handoff_stage_results WHERE thread_id = ?")
      .get(threadId) as { result_json: string | null; refusals: number } | undefined;
    if (row === undefined) return { result: null, refusals: 0 };
    let raw: unknown = null;
    try {
      raw = row.result_json === null ? null : JSON.parse(row.result_json);
    } catch {
      raw = null;
    }
    const parsed = stageResultInputSchema.safeParse(raw);
    return { result: parsed.success ? parsed.data : null, refusals: row.refusals };
  }

  function upsertNoticeOutbox(input: UpsertHandoffNoticeOutboxInput): HandoffNoticeOutboxRecord {
    const database = ensureDb();
    const now = nowFn();
    const attempts = Math.max(0, input.attempts ?? 0);
    const write = database.transaction(() => {
      const familyRows = (database
        .prepare("SELECT * FROM handoff_notice_outbox WHERE pipeline_id = ?")
        .all(input.pipelineId) as HandoffNoticeOutboxRow[])
        .filter((row) =>
          row.event_key === input.eventKey ||
          row.event_key.startsWith(input.eventKey + ":occurrence-"));
      const baseRow = familyRows.find((row) => row.event_key === input.eventKey);
      let eventKey = input.eventKey;
      if (baseRow !== undefined && baseRow.delivered_at === null) {
        let occurrence = 2;
        while (familyRows.some((row) => row.event_key === input.eventKey + ":occurrence-" + String(occurrence))) {
          occurrence += 1;
        }
        eventKey = input.eventKey + ":occurrence-" + String(occurrence);
      }
      database.prepare(
        "INSERT INTO handoff_notice_outbox (outbox_id, pipeline_id, event_key, parent_thread_id, title, body, level, " +
          "attempts, first_attempt_at, last_attempt_at, delivered_at, delivery_error, created_at, updated_at) VALUES " +
          "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?) " +
          "ON CONFLICT(pipeline_id, event_key) DO UPDATE SET " +
          "parent_thread_id = excluded.parent_thread_id, title = excluded.title, body = excluded.body, level = excluded.level, " +
          "attempts = CASE WHEN handoff_notice_outbox.delivered_at IS NULL " +
          "THEN handoff_notice_outbox.attempts + excluded.attempts ELSE excluded.attempts END, " +
          "first_attempt_at = CASE WHEN handoff_notice_outbox.delivered_at IS NULL " +
          "THEN handoff_notice_outbox.first_attempt_at ELSE excluded.first_attempt_at END, " +
          "last_attempt_at = excluded.last_attempt_at, delivered_at = NULL, " +
          "delivery_error = excluded.delivery_error, updated_at = excluded.updated_at",
      ).run(
        "hno_" + randomUUID(),
        input.pipelineId,
        eventKey,
        input.parentThreadId,
        input.title,
        input.body,
        input.level,
        attempts,
        now,
        attempts > 0 ? now : null,
        input.deliveryError ?? null,
        now,
        now,
      );
      return eventKey;
    });
    const eventKey = write();
    const row = readNoticeOutboxRowByKey(database, input.pipelineId, eventKey);
    if (row === null) {
      throw new Error("handoff_notice_outbox_insert_missing");
    }
    return toNoticeOutboxRecord(row);
  }

  function listUndeliveredNoticeOutbox(input?: { limit?: number; offset?: number }): HandoffNoticeOutboxRecord[] {
    const rows = ensureDb()
      .prepare(
        "SELECT * FROM handoff_notice_outbox WHERE delivered_at IS NULL " +
          "AND (delivery_error IS NULL OR substr(delivery_error, 1, ?) != ?) " +
          "ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?",
      )
      .all(
        HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX.length,
        HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX,
        input?.limit ?? 100,
        Math.max(0, input?.offset ?? 0),
      ) as HandoffNoticeOutboxRow[];
    return rows.map(toNoticeOutboxRecord);
  }

  function recordNoticeOutboxAttempt(
    input: RecordHandoffNoticeOutboxAttemptInput,
  ): HandoffNoticeOutboxRecord | null {
    const database = ensureDb();
    const now = nowFn();
    const existing = readNoticeOutboxRow(database, input.outboxId);
    if (existing === null) {
      return null;
    }
    if (existing.delivered_at !== null) {
      return toNoticeOutboxRecord(existing);
    }
    database.prepare(
      "UPDATE handoff_notice_outbox SET attempts = attempts + 1, last_attempt_at = ?, delivered_at = ?, " +
        "delivery_error = ?, updated_at = ? WHERE outbox_id = ?",
    ).run(
      now,
      input.delivered ? now : null,
      input.delivered ? null : input.error ?? null,
      now,
      input.outboxId,
    );
    const row = readNoticeOutboxRow(database, input.outboxId);
    return row === null ? null : toNoticeOutboxRecord(row);
  }

  function markNoticeOutboxDelivered(input: { pipelineId: string; eventKey: string; body?: string }): void {
    const database = ensureDb();
    const now = nowFn();
    const body = input.body ?? null;
    database.prepare(
      "UPDATE handoff_notice_outbox SET attempts = attempts + 1, last_attempt_at = ?, delivered_at = ?, " +
        "delivery_error = NULL, updated_at = ? WHERE pipeline_id = ? AND event_key = ? AND delivered_at IS NULL " +
        "AND (? IS NULL OR body = ?)",
    ).run(now, now, now, input.pipelineId, input.eventKey, body, body);
  }

  function markNoticeOutboxStopped(input: { outboxId: string; error: string }): void {
    const database = ensureDb();
    const now = nowFn();
    database.prepare(
      "UPDATE handoff_notice_outbox SET delivery_error = ?, updated_at = ? WHERE outbox_id = ? AND delivered_at IS NULL",
    ).run(input.error, now, input.outboxId);
  }

  return {
    migrate,
    createPipeline,
    getPipelineByRunId,
    getPipelineById,
    listPipelines,
    updatePipelineState,
    recordRevert,
    saveLiveChecks,
    saveOutcome,
    savePullRequest,
    noteDelivered,
    noteRelease,
    saveOwnerAnswers,
    listRunsWaitingForLiveChecks,
    listUnfinishedRuns,
    listClaims,
    listRunsWithCopy,
    runsBySection,
    listRunsWithoutSection,
    noteSection,
    listLastFinishedRuns,
    markRunWorkspaceRemoved,
    setReviewChange,
    storeReadingCopy,
    insertStageThreadSync,
    restartStageThreadAttempt,
    findStageThreadByThreadId,
    handChatOver,
    takeChatBack,
    listStageThreads,
    completeStageThread,
    dropStageThread,
    listDroppedChats,
    getSidebarBadgesByThreadIds,
    getSpawnRecoveryState,
    recordSpawnRecoveryFailure,
    clearSpawnRecoveryState,
    recordPendingSpawn,
    clearPendingSpawn,
    listPendingSpawns,
    settleOwnerStops,
    takesStageResult,
    saveStageResult,
    readStageResult,
    upsertNoticeOutbox,
    listUndeliveredNoticeOutbox,
    recordNoticeOutboxAttempt,
    markNoticeOutboxDelivered,
    markNoticeOutboxStopped,
  };
}
