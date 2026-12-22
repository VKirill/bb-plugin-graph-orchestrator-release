import {
  handoffGetStatusInputSchema,
  handoffListPipelinesInputSchema,
  handoffPauseOrResumeInputSchema,
  handoffSidebarThreadStatusesInputSchema,
  handoffStartPipelineInputSchema,
  type HandoffGetStatusCallInput,
  type HandoffGetStatusOutput,
  type HandoffListPipelinesCallInput,
  type HandoffListPipelinesOutput,
  type HandoffPauseOrResumeCallInput,
  type HandoffPauseOrResumeOutput,
  type HandoffInfrastructureInterruptionKind,
  type HandoffInfrastructureWait,
  type HandoffPipelineRecord,
  type HandoffSetAside,
  type HandoffSidebarThreadStatusesCallInput,
  type HandoffSidebarThreadStatusesOutput,
  type HandoffStageThreadRecord,
  type HandoffStartPipelineCallInput,
  type HandoffStartPipelineInput,
  type HandoffStartPipelineOutput,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  analyzeAiSlopRisk,
  buildHandoffPreviewDirective,
  classifyInfrastructureInterruption,
  buildRoutePlan,
  explainRoutePlan,
  cardProblems,
  cardsToWaveTasks,
  closingRoundsUsed,
  DEFAULT_RESEARCH_RAY,
  ENVIRONMENT_BLOCKER_PREFIX,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
  extractHandoffFrictionEntries,
  extractStructuredHandoffVerdict,
  textBeforeHandoffStatus,
  formatNotCheckedLine,
  INFRASTRUCTURE_WAIT_TIMEOUT_MS,
  initialHandoffStageForRoute,
  missingDecisionRecord,
  renderRunPassport,
  runPassportPath,
  MAX_CLOSING_ROUNDS,
  MAX_STAGE_PROMPT_CHARS,
  RESEARCH_REPORT_STORED_CHARS,
  boundResearchReport,
  MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY,
  pathsCardsRelyOn,
  planNextHandoffTransition,
  RESEARCH_FANOUT_RAYS,
  reviewedTreeToKeep,
  riskTierOfRun,
  stageAgentAccess,
  stableHandoffThreadKey,
  stageResultAccepted,
  notedFindings,
  numbersOfNoted,
  stageResultProblems,
  stageResultShapeProblems,
  tasksByFinding,
  verdictOfStageResult,
  numberClosingItems,
  ownerStopOfVerdict,
  readsPlanFile,
  startClosingRound,
  validateHandoffWaveTaskGraph,
  type AiSlopAnalysisResult,
  type GitDeliveryReceipt,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";
import { stageResultInputSchema, type StageResult, type StageResultOutput } from "@/src/contracts/stage-result-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import type { CoreBridgeService, ThreadCompletionSnapshot } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { AutonomyLedgerSqliteRepo } from "../repositories/autonomy-ledger-sqlite-repo";
import {
  HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX,
  type HandoffSqliteRepo,
} from "../repositories/handoff-sqlite-repo";
import {
  classifyDeliveryFailure,
  evaluateDeliveryClosingProgress,
  WORKING_COPY_FAULT_MARKER,
  type DeliveryOperation,
} from "../../models/delivery-recovery";
import { openWork, stoppedWork, type OpenWork } from "../../models/open-work";
import { byFinishDesc, collectRunNotes, describeNotesOnFiles, notesOnFiles, type RunNote } from "../../models/run-notes";
import { hasFilesToTakeOut } from "../../models/set-aside";
import type { PreparedRunWorkspace, PrepareRunWorkspaceInput, RestoredFiles } from "./run-workspace-service";
import type { ExecutionPoolService } from "./execution-pool-service";

export interface HandoffDriverSettings {
  maxParallelWorkers?: number;
  autoEscalateFailures?: number;
  coderFixAttempts?: number;
  fixerEscalationAttempts?: number;
  parentChatNotifications?: "errors-and-human" | "all" | "off";
  parallelResearchEnabled?: boolean;
  slopFreeZones?: readonly string[];
  maxFixRoundsBlockers?: number;
  maxFixRoundsZeroBug?: number;
  allowGreenAutoAdvance?: boolean;
}

export interface HandoffStage0CheckInput {
  pipeline: HandoffPipelineRecord;
  stageKey: string;
  waveIndex: number;
  round: number;
}

export interface HandoffStage0CheckResult {
  ok: boolean;
  summary?: string;
  blockers?: string[];
  error?: string;
  /** The change file written for the reviewers. */
  reviewChange?: ReviewChange | null;
}

export interface HandoffDriverServiceDeps {
  handoffRepo: HandoffSqliteRepo;
  executionPoolService: Pick<ExecutionPoolService, "spawnRoleThread">;
  coreBridgeService: Pick<CoreBridgeService, "notifyThread" | "publishRealtime"> &
    Partial<Pick<CoreBridgeService, "resolveThreadWorkspace" | "inspectThreadCompletion" | "resolveEnvironmentWorkspace">>;
  runStage0Check?: (input: HandoffStage0CheckInput) => Promise<HandoffStage0CheckResult> | HandoffStage0CheckResult;
  resolveProjectContext?: (pipeline: HandoffPipelineRecord) => Promise<string | null>;
  runContentAiDetect?: (text: string) => Promise<AiSlopAnalysisResult>;
  /** Decides where a run works and creates its own working copy, before the run is stored. */
  prepareRunWorkspace?: (input: PrepareRunWorkspaceInput) => Promise<PreparedRunWorkspace>;
  deliverAndCleanup?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    passport?: { path: string; text: string } | null;
  }) => Promise<GitDeliveryReceipt>;
  releaseRunWorkspace?: (pipeline: HandoffPipelineRecord) => Promise<unknown>;
  /** Stores the plan where the stages that judge it can read it in full; throws when that did not work. */
  writePlan?: (pipeline: HandoffPipelineRecord) => Promise<void>;
  /** Takes the files of tasks that left the run out of its copy; throws when that did not work. */
  takeOutTaskFiles?: (pipeline: HandoffPipelineRecord, entry: HandoffSetAside) => Promise<{ branchName: string; files: string[] }>;
  /** Puts the run's own copy back to the checked files; throws when that did not work. */
  restoreReviewedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<RestoredFiles>;
  /** Names the files of the copy that differ from the checked ones and leaves them alone. */
  findUncheckedFiles?: (pipeline: HandoffPipelineRecord, tree: string) => Promise<string[]>;
  verifyPostDelivery?: (input: {
    pipeline: HandoffPipelineRecord;
    deliveryReceipt: GitDeliveryReceipt | null;
  }) => Promise<{ ok: boolean; summary: string }>;
  /** What a delivered run left wrong in AGENTS.md, as one sentence for the owner's chat. */
  checkProjectRules?: (pipeline: HandoffPipelineRecord, commit: string) => Promise<string | null>;
  autonomyLedgerRepo?: AutonomyLedgerSqliteRepo;
  isHostConnected?: (input: {
    hostId: string | null;
    signal?: AbortSignal;
  }) => Promise<boolean | null> | boolean | null;
  probeHost?: (hostId: string, signal?: AbortSignal) => Promise<void>;
  staleThreadTimeoutMs?: number;
  onPipelineSettled?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
    deliveryReceipt?: GitDeliveryReceipt | null;
  }) => Promise<unknown> | unknown;
  getSettings?: () => Promise<HandoffDriverSettings> | HandoffDriverSettings;
  nowFn?: () => number;
  logger?: StructuredLogger;
}

export interface HandoffDriverService {
  startPipeline(input: HandoffStartPipelineCallInput): Promise<HandoffStartPipelineOutput>;
  handleThreadIdle(input: { threadId: string; lastAssistantText: string | null }): Promise<void>;
  /** Takes the form of a stage agent, or says what to correct while the agent still works. */
  submitStageResult(threadId: string, form: unknown): StageResultOutput;
  handleThreadFailed(input: { threadId: string; error: string | null }): Promise<void>;
  handleThreadArchived(input: { threadId: string }): Promise<void>;
  handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }>;
  getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput;
  listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput;
  /** The notes reviewers left in the last `limit` finished runs. */
  listRunNotes(input: { projectId?: string; limit: number }): RunNote[];
  pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput>;
  continuePipeline(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  "continue"(input: { runId: string }): Promise<HandoffPauseOrResumeOutput>;
  getSidebarThreadStatuses(input: HandoffSidebarThreadStatusesCallInput): HandoffSidebarThreadStatusesOutput;
  reconcileRunningPipelines(signal?: AbortSignal): Promise<{ checkedPipelines: number; reconciledThreads: number }>;
}

const DEFAULT_MAX_PARALLEL_WORKERS = 3;
const DEFAULT_AUTO_ESCALATE_FAILURES = 2;
const DEFAULT_MAX_FIX_ROUNDS_BLOCKERS = 2;
const DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG = 5;
const FALLBACK_NO_ACTIVITY_STALL_MS = 120 * 60_000;
const NOTICE_OUTBOX_BASE_RETRY_BACKOFF_MS = 60_000;
const NOTICE_OUTBOX_MAX_RETRY_BACKOFF_MS = 15 * 60_000;
const NOTICE_OUTBOX_MAX_AGE_MS = 48 * 60 * 60_000;
const SPAWN_RECOVERY_MAX_ATTEMPTS = 3;
const UNKNOWN_HOST_RETRY_AFTER_MS = 5 * 60_000;
const SPAWN_RECOVERY_FIRST_RETRY_BACKOFF_MS = 5 * 60_000;
const SPAWN_RECOVERY_LATER_RETRY_BACKOFF_MS = 15 * 60_000;
const STAGE0_INFRASTRUCTURE_WAIT_PREFIX = "stage0_infrastructure_wait:";

/**
 * Checks that could not reach the machine are repeated by the next sweep at first, then after a pause that
 * grows with the wait up to 15 minutes: a full run every minute would keep a troubled machine busy for a day.
 */
export function hostCheckIsDue(
  wait: Pick<HandoffInfrastructureWait, "stage" | "startedAt">, lastAttemptAt: number | null, now: number,
): boolean {
  if (wait.stage !== "stage0_verify" || lastAttemptAt === null) return true;
  const pause = Math.min(15 * 60_000, (lastAttemptAt - wait.startedAt) / 2);
  return now - lastAttemptAt >= pause || now >= wait.startedAt + INFRASTRUCTURE_WAIT_TIMEOUT_MS;
}

function boundedTitle(value: string): string {
  return value.length <= 200 ? value : value.slice(0, 197) + "...";
}

/**
 * Keeps a stage prompt within the spawn limit without silently dropping its tail. The stage mission and
 * structured-output instructions after `</handoff_context>` are always kept; only the context body is cut,
 * and the cut is named in the prompt so the stage never mistakes missing context for missing evidence.
 */
export function boundedPrompt(value: string, maxChars = MAX_STAGE_PROMPT_CHARS): string {
  if (value.length <= maxChars) {
    return value;
  }
  const closingTag = "</handoff_context>";
  const tailStart = value.lastIndexOf(closingTag);
  const tail = tailStart >= 0 ? value.slice(tailStart) : "";
  const noticeFor = (dropped: number): string =>
    "\n[prompt truncated: " + String(dropped) +
    " characters of handoff context omitted to fit the stage prompt limit; stage mission below is complete]\n";
  // Digits of the dropped count only shrink the notice, so sizing it with the full length is safe.
  const reserve = noticeFor(value.length).length;
  if (tail !== "" && tail.length + reserve < maxChars / 2) {
    const headBudget = maxChars - tail.length - reserve;
    return value.slice(0, headBudget) + noticeFor(tailStart - headBudget) + tail;
  }
  const genericReserve = ("\n[prompt truncated: " + String(value.length) + " trailing characters omitted]").length;
  const keep = maxChars - genericReserve;
  return value.slice(0, keep) + "\n[prompt truncated: " + String(value.length - keep) + " trailing characters omitted]";
}

function normalizeError(error: unknown): string {
  return error instanceof Error && error.message !== "" ? error.message : String(error);
}

function evidencePreservingReportSummary(reportText: string, verdictSummary: string | null): string | null {
  const evidence = reportText.trim();
  if (evidence === "") {
    return verdictSummary;
  }
  if (verdictSummary === null || verdictSummary.trim() === "") {
    return evidence;
  }
  return evidence.includes(verdictSummary)
    ? evidence
    : evidence + "\nStructured summary: " + verdictSummary;
}

function isTerminalPipeline(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.status === "completed" || pipeline.status === "failed";
}

function baseStageKeyOf(stageKey: string): string {
  return stageKey.replace(/:retry\d+$/, "");
}

function retrySequenceForStageKey(stageKey: string, baseStageKey: string): number | null {
  if (stageKey === baseStageKey) {
    return 0;
  }
  const prefix = baseStageKey + ":retry";
  if (!stageKey.startsWith(prefix)) {
    return null;
  }
  const suffix = stageKey.slice(prefix.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
}

function hasLaterRetryThread(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): boolean {
  const baseStageKey = baseStageKeyOf(stageKey);
  const currentSequence = retrySequenceForStageKey(stageKey, baseStageKey) ?? 0;
  return stageThreads.some((candidate) => {
    if (candidate.stageKey === stageKey) {
      return false;
    }
    const sequence = retrySequenceForStageKey(candidate.stageKey, baseStageKey);
    return sequence !== null && sequence > currentSequence;
  });
}

interface StallEvaluation {
  inactiveMs: number;
  limitMs: number;
  stalled: boolean;
  activityBasis: "thread-events" | "creation-fallback";
}

function evaluateStageThreadStall(
  snapshot: ThreadCompletionSnapshot,
  stageThread: HandoffStageThreadRecord,
  now: number,
  configuredLimitMs: number | undefined,
): StallEvaluation | null {
  const configured = configuredLimitMs ?? 25 * 60_000;
  if (configured <= 0) {
    return null;
  }
  const lastActivityAt = snapshot.lastActivityAt;
  const hasActivityTimestamp = typeof lastActivityAt === "number" && Number.isFinite(lastActivityAt);
  const usesEventActivity = hasActivityTimestamp || snapshot.activitySignal === "thread-events";
  const referenceAt = hasActivityTimestamp ? lastActivityAt : stageThread.createdAt;
  const limitMs = usesEventActivity ? configured : Math.max(configured, FALLBACK_NO_ACTIVITY_STALL_MS);
  const inactiveMs = Math.max(0, now - referenceAt);
  return {
    inactiveMs,
    limitMs,
    stalled: inactiveMs >= limitMs,
    activityBasis: usesEventActivity ? "thread-events" : "creation-fallback",
  };
}

function isStallCandidateState(state: ThreadCompletionSnapshot["state"]): boolean {
  return state === "running" || state === "stopping" || state === "unknown";
}

type MandatoryNoticeEvent = "completed" | "paused" | "failed" | "needs-owner" | "delivery-failed";
type NotifyParentAction = Extract<HandoffPlannerAction, { type: "notify_parent" }>;

function mandatoryNoticeEventFor(action: NotifyParentAction): MandatoryNoticeEvent | null {
  const title = action.title.toLowerCase();
  if (title === "autonomous handoff completed") {
    return "completed";
  }
  if (title === "autonomous handoff paused") {
    return "paused";
  }
  if (title === "autonomous handoff failed") {
    return "failed";
  }
  if (
    title.includes("delivery") &&
    (title.includes("failed") || title.includes("needs attention") || title.includes("needs owner"))
  ) {
    return "delivery-failed";
  }
  if (
    title === "execution host stayed offline for 24 hours" ||
    title.includes("owner input") ||
    title.includes("owner approval") ||
    title.includes("no-go") ||
    title.includes("needs the owner") ||
    title.includes("stopped without progress")
  ) {
    return "needs-owner";
  }
  return null;
}

function uniqueOpenItems(values: readonly (string | null | undefined)[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (raw === null || raw === undefined) {
      continue;
    }
    const value = raw.replace(/\s+/g, " ").trim();
    if (value === "") {
      continue;
    }
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value.length <= 900 ? value : value.slice(0, 899).trimEnd() + "…");
    }
  }
  return result;
}

function noticeOutboxRetryBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 2);
  return Math.min(
    NOTICE_OUTBOX_MAX_RETRY_BACKOFF_MS,
    NOTICE_OUTBOX_BASE_RETRY_BACKOFF_MS * 2 ** exponent,
  );
}

function spawnRecoveryRetryBackoffMs(attempts: number): number {
  if (attempts <= 0) {
    return 0;
  }
  return attempts === 1
    ? SPAWN_RECOVERY_FIRST_RETRY_BACKOFF_MS
    : SPAWN_RECOVERY_LATER_RETRY_BACKOFF_MS;
}

function fallbackHostConnectedForInterruption(
  kind: HandoffInfrastructureInterruptionKind | undefined,
): boolean {
  return kind === undefined || kind === "bb_server_restart";
}

/** Cards are checked before anything is stored or started, so sending them back costs nothing. */
function refuseCards(input: HandoffStartPipelineInput): { reasonCode: string; message: string } | null {
  const cards = input.cards ?? [];
  if (cards.length === 0) return null;
  if (input.waveTasks !== undefined && input.waveTasks.length > 0) {
    return { reasonCode: "cards_or_wave_tasks", message: "Send either cards or waveTasks, not both. Nothing was started." };
  }
  if (input.routeKind === "research" || input.workType === "content-post") {
    return {
      reasonCode: "cards_not_for_this_route",
      message: "Research and posts are not split into cards. Leave cards out and describe the task in goal. Nothing was started.",
    };
  }
  const problems = [...validateHandoffWaveTaskGraph(cardsToWaveTasks(cards)), ...cardProblems(cards)];
  if (problems.length === 0) return null;
  return {
    reasonCode: "cards_need_changes",
    message: "Nothing was started. Correct the cards and repeat the call:\n" + problems.map((problem) => "- " + problem).join("\n") +
      "\nA card that really cannot be split may say why in sizeException.",
  };
}

export function createHandoffDriverService(deps: HandoffDriverServiceDeps): HandoffDriverService {
  const logger = deps.logger ?? createLogger("HandoffDriverService");
  const handoffRepo = deps.handoffRepo;
  const executionPoolService = deps.executionPoolService;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const operationChains = new Map<string, Promise<void>>();
  const pendingLateResultThreadIds = new Set<string>();
  const activeSyntheticHostThreadIds = new Set<string>();
  const startingRunIds = new Set<string>();

  /**
   * Prefer the current environment binding, including for runs stored with an inherited host.
   * Only unbound runs may fall back to their parent's host.
   */
  async function resolveRunHostId(
    pipeline: HandoffPipelineRecord,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (pipeline.environmentId !== null && typeof coreBridgeService.resolveEnvironmentWorkspace === "function") {
      try {
        const environment = await coreBridgeService.resolveEnvironmentWorkspace({
          environmentId: pipeline.environmentId,
          ...(signal === undefined ? {} : { signal }),
        });
        if (environment.hostId !== null) {
          return environment.hostId;
        }
      } catch (error) {
        logger.debug("hostStatus", "Environment host lookup failed", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    if (pipeline.environmentId !== null || pipeline.hostId !== null) return pipeline.hostId;
    if (pipeline.parentThreadId !== null && typeof coreBridgeService.resolveThreadWorkspace === "function") {
      try {
        const workspace = await coreBridgeService.resolveThreadWorkspace({ threadId: pipeline.parentThreadId });
        if (workspace.hostId !== null) {
          return workspace.hostId;
        }
      } catch (error) {
        logger.debug("hostStatus", "Parent thread host lookup failed", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    return null;
  }

  /** true/false when the run's host status is known; null when it cannot be determined. */
  async function probeRunHostConnected(
    pipeline: HandoffPipelineRecord,
    signal?: AbortSignal,
  ): Promise<boolean | null> {
    const hostId = await resolveRunHostId(pipeline, signal);
    try {
      const probed = await deps.isHostConnected?.({
        hostId,
        ...(signal === undefined ? {} : { signal }),
      });
      if (probed !== null && probed !== undefined) return probed;
      if (hostId !== null && deps.probeHost !== undefined) {
        // Any successful RPC response proves the daemon is serving this host (stock BB 0.52).
        await deps.probeHost(hostId, signal);
        logger.debug("hostStatus", "[FIX:C10] Execution host responded to the stock RPC probe", {
          pipelineId: pipeline.pipelineId, hostId,
        });
        return true;
      }
      return null;
    } catch (error) {
      logger.debug("hostStatus", "[FIX:C10] Host connectivity probe failed", {
        pipelineId: pipeline.pipelineId,
        hostId,
        error: normalizeError(error),
      });
      return false;
    }
  }

  async function resolveHostConnected(
    pipeline: HandoffPipelineRecord,
    kind?: HandoffInfrastructureInterruptionKind,
    signal?: AbortSignal,
    waitStartedAt?: number,
  ): Promise<boolean> {
    const probed = await probeRunHostConnected(pipeline, signal);
    if (probed !== null) {
      return probed;
    }
    // Unknown host status (no host id and no host API): a restart attempt is the only probe
    // left. After a short pause the wait check tries it; repeated interruptions stay bounded.
    if (waitStartedAt !== undefined && nowFn() - waitStartedAt >= UNKNOWN_HOST_RETRY_AFTER_MS) {
      return true;
    }
    return fallbackHostConnectedForInterruption(kind);
  }

  function enqueuePipelineOp<T>(pipelineId: string, operation: () => Promise<T>): Promise<T> {
    const previous = operationChains.get(pipelineId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    operationChains.set(pipelineId, run.then(() => undefined, () => undefined));
    return run;
  }

  function publishPipelineUpdated(pipelineId: string): void {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null) {
      return;
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "handoff.pipeline.updated",
      runId: pipeline.runId,
      pipelineId: pipeline.pipelineId,
      stage: pipeline.stage,
      status: pipeline.status,
      pipeline,
      stageThreads: handoffRepo.listStageThreads(pipelineId),
    });
  }

  async function executeMarkStatus(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "mark_status" }>,
  ): Promise<HandoffPipelineRecord> {
    const storedPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    const storedStage = storedPipeline?.stage ?? pipeline.stage;
    const leavingStage = action.stage !== undefined && action.stage !== storedStage;
    if (
      action.status !== "failed" &&
      (
        leavingStage ||
        (action.status !== undefined && action.status !== "running" && action.status !== "paused")
      )
    ) {
      // A stage change or a stop supersedes any spawn intent of the previous stage.
      // A failure does not: manual.retry replays it.
      handoffRepo.clearPendingSpawn(pipeline.pipelineId);
    }
    let nextInfrastructureWaits = action.infrastructureWaits === undefined
      ? undefined
      : { ...action.infrastructureWaits };
    if (action.status !== "failed" && leavingStage && nextInfrastructureWaits === undefined) {
      const existingWaits = Object.entries(storedPipeline?.infrastructureWaits ?? pipeline.infrastructureWaits ?? {});
      const matchingWaits = existingWaits.filter(([, wait]) => wait.stage === action.stage);
      if (matchingWaits.length < existingWaits.length) {
        nextInfrastructureWaits = Object.fromEntries(matchingWaits);
      }
    }
    const updated = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      ...(action.stage === undefined ? {} : { stage: action.stage }),
      ...(action.status === undefined ? {} : { status: action.status }),
      ...(action.fixRound === undefined ? {} : { fixRound: action.fixRound }),
      ...(action.currentWaveIndex === undefined ? {} : { currentWaveIndex: action.currentWaveIndex }),
      ...(action.closingRound === undefined ? {} : { closingRound: action.closingRound }),
      ...(action.closingHistory === undefined ? {} : { closingHistory: [...action.closingHistory] }),
      ...(nextInfrastructureWaits === undefined ? {} : { infrastructureWaits: nextInfrastructureWaits }),
      ...(action.infrastructureInterruptionCounts === undefined
        ? {}
        : { infrastructureInterruptionCounts: { ...action.infrastructureInterruptionCounts } }),
      ...(action.humanStopReason === undefined ? {} : { humanStopReason: action.humanStopReason }),
      ...(action.ownerNeed === undefined ? {} : { ownerNeed: action.ownerNeed }),
      ...(action.waveTasks === undefined ? {} : { waveTasks: action.waveTasks as HandoffWaveTask[] }),
      ...(action.setAside === undefined ? {} : { setAside: action.setAside }),
      ...(action.error === undefined ? {} : { error: action.error }),
    });
    publishPipelineUpdated(pipeline.pipelineId);
    return updated ?? pipeline;
  }

  /**
   * Nothing may be checked, written or delivered while files of tasks that left the run are still in its copy.
   * The stored branch says that they are out, so a repeated call does only what is still owed.
   */
  async function takeOutSetAside(pipelineId: string): Promise<void> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null || !hasFilesToTakeOut(pipeline)) return;
    if (deps.takeOutTaskFiles === undefined) throw new Error("taking files out of a working copy is not configured");
    const setAside = [...(pipeline.setAside ?? [])];
    for (const [index, entry] of setAside.entries()) {
      if (entry.branchName !== null) continue;
      const { branchName, files } = await deps.takeOutTaskFiles(pipeline, entry);
      setAside[index] = { ...entry, branchName, files: files.slice(0, 1000) };
      handoffRepo.updatePipelineState({ pipelineId, setAside: [...setAside] });
      logger.info("takeOutSetAside", "Files of tasks that left the run are out of its copy", {
        pipelineId, runId: pipeline.runId, tasks: entry.tasks.map(task => task.nodeId), branchName, fileCount: files.length,
      });
    }
    publishPipelineUpdated(pipelineId);
  }

  async function executeSpawnThreads(
    pipeline: HandoffPipelineRecord,
    planned: Extract<HandoffPlannerAction, { type: "spawn_threads" }>,
  ): Promise<void> {
    // The same key would bring back the ended chat, whose old answer is then read as the new one.
    const endedChats = new Map(handoffRepo.listStageThreads(pipeline.pipelineId)
      .filter(record => record.status !== "running").map(record => [record.stageKey, record.threadId]));
    const action = {
      ...planned,
      threads: planned.threads.map(thread => {
        const ended = endedChats.get(thread.stageKey);
        return ended !== undefined && thread.threadKey === stableHandoffThreadKey(pipeline.pipelineId, thread.stageKey)
          ? { ...thread, threadKey: stableHandoffThreadKey(pipeline.pipelineId, thread.stageKey + ":after:" + ended) }
          : thread;
      }),
    };
    // Journal every intent first: if a spawn throws, the not-yet-recorded threads of this
    // action are replayed exactly (same threadKey, same prompt) by the next sweep.
    for (const thread of action.threads) {
      handoffRepo.recordPendingSpawn({
        pipelineId: pipeline.pipelineId,
        stage: action.stage,
        stageKey: thread.stageKey,
        spec: {
          stage: action.stage,
          thread: {
            stageKey: thread.stageKey,
            threadKey: thread.threadKey,
            role: thread.role,
            modelRole: thread.modelRole,
            title: thread.title,
            prompt: thread.prompt,
            waveIndex: thread.waveIndex,
            nodeId: thread.nodeId,
          },
        },
      });
    }
    await takeOutSetAside(pipeline.pipelineId);
    if (readsPlanFile(action.stage, pipeline)) await deps.writePlan?.(pipeline);
    for (const thread of action.threads) {
      const outcome = await executionPoolService.spawnRoleThread({
        projectId: pipeline.projectId,
        ...(pipeline.environmentId === null ? {} : { environmentId: pipeline.environmentId }),
        ...(pipeline.parentThreadId === null ? {} : { parentThreadId: pipeline.parentThreadId }),
        role: thread.role,
        modelRole: thread.modelRole,
        threadKey: thread.threadKey,
        title: boundedTitle(thread.title),
        prompt: boundedPrompt(thread.prompt),
        access: stageAgentAccess(action.stage, thread.modelRole, pipeline),
        stage: action.stage,
        runId: pipeline.runId,
        ...(thread.nodeId === null ? {} : { nodeId: thread.nodeId }),
      });
      const stageThreadInput = {
        pipelineId: pipeline.pipelineId,
        stage: action.stage,
        stageKey: thread.stageKey,
        threadId: outcome.threadId,
        role: thread.role,
        modelRole: thread.modelRole,
        providerId: outcome.providerId ?? null,
        model: outcome.model ?? null,
        waveIndex: thread.waveIndex,
        nodeId: thread.nodeId,
      };
      const existingSameStageKey = handoffRepo
        .listStageThreads(pipeline.pipelineId)
        .find((record) => record.stageKey === thread.stageKey);
      if (existingSameStageKey === undefined) {
        handoffRepo.insertStageThreadSync(stageThreadInput);
      } else {
        handoffRepo.restartStageThreadAttempt(stageThreadInput);
      }
      handoffRepo.clearPendingSpawn(pipeline.pipelineId, thread.stageKey);
      publishPipelineUpdated(pipeline.pipelineId);
      logger.info("spawnStageThread", "Handoff stage thread spawned", {
        pipelineId: pipeline.pipelineId,
        runId: pipeline.runId,
        stage: action.stage,
        stageKey: thread.stageKey,
        threadId: outcome.threadId,
        reused: outcome.reused,
      });
    }
  }

  async function tryNotifyParentOnce(
    threadId: string,
    action: NotifyParentAction,
    boundedBody: string,
  ): Promise<{ delivered: boolean; error: string | null }> {
    try {
      const result = await coreBridgeService.notifyThread({
        threadId,
        title: action.title,
        body: boundedBody,
        level: action.level,
      });
      return { delivered: result?.delivered !== false, error: null };
    } catch (error) {
      return { delivered: false, error: normalizeError(error) };
    }
  }

  async function executeMandatoryNotifyParent(
    pipeline: HandoffPipelineRecord,
    action: NotifyParentAction,
    boundedBody: string,
    eventKey: MandatoryNoticeEvent,
  ): Promise<void> {
    const threadId = pipeline.parentThreadId;
    if (threadId === null) {
      return;
    }
    let lastError: string | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await tryNotifyParentOnce(threadId, action, boundedBody);
      if (outcome.delivered) {
        return;
      }
      lastError = outcome.error ?? "sendSystemNotice reported delivered:false";
    }
    handoffRepo.upsertNoticeOutbox({
      pipelineId: pipeline.pipelineId,
      eventKey,
      parentThreadId: threadId,
      title: action.title,
      body: boundedBody,
      level: action.level,
      attempts: 2,
      deliveryError: lastError,
    });
    logger.warn("notifyParent", "Mandatory parent notice could not be delivered; saved to retry outbox", {
      pipelineId: pipeline.pipelineId,
      eventKey,
      title: action.title,
      error: lastError,
    });
  }

  async function executeNotifyParent(
    pipeline: HandoffPipelineRecord,
    action: NotifyParentAction,
  ): Promise<void> {
    if (pipeline.parentThreadId === null) {
      return;
    }
    const boundedBody = action.body.length > 260 ? action.body.slice(0, 257).trimEnd() + "…" : action.body;
    const mandatoryEvent = mandatoryNoticeEventFor(action);
    if (mandatoryEvent !== null) {
      await executeMandatoryNotifyParent(pipeline, action, boundedBody, mandatoryEvent);
      return;
    }
    const settings = await resolveSettings();
    const notifyMode = settings.parentChatNotifications;
    if (notifyMode === "off") {
      logger.debug("notifyParent", "Suppressed parent chat notice (notifications off)", {
        pipelineId: pipeline.pipelineId,
        level: action.level,
        title: action.title,
      });
      return;
    }
    if (notifyMode === "errors-and-human" && action.level === "info") {
      logger.debug("notifyParent", "Suppressed info parent chat notice (errors-and-human mode)", {
        pipelineId: pipeline.pipelineId,
        title: action.title,
      });
      return;
    }
    await coreBridgeService.notifyThread({
      threadId: pipeline.parentThreadId,
      title: action.title,
      body: boundedBody,
      level: action.level,
    });
  }

  async function planActionsForPipeline(
    pipeline: HandoffPipelineRecord,
    event: HandoffPlannerEvent,
  ): Promise<HandoffPlannerAction[]> {
    let projectContextSummary: string | null = null;
    if (deps.resolveProjectContext !== undefined) {
      try {
        projectContextSummary = await deps.resolveProjectContext(pipeline);
      } catch (error) {
        logger.warn("projectContext", "Project context lookup failed; prompt continues without it", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    const acceptedFindingIds = deps.autonomyLedgerRepo?.listActiveAcceptedFindingIds(pipeline.projectId);
    const directQuickLoopDelivery = (() => {
      if (pipeline.quickLoopEligible !== true || deps.autonomyLedgerRepo === undefined) {
        return false;
      }
      const riskTier = pipeline.riskTier ?? "low";
      const track = deps.autonomyLedgerRepo.getTrackRecord(
        pipeline.projectId,
        pipeline.workType ?? "backend",
        riskTier,
      );
      if (track === null) {
        return false;
      }
      return evaluateAutonomyTrackRecord({
        riskTier,
        cleanStreak: track.cleanStreak,
        totalClean: track.totalClean,
        totalFailures: track.totalFailures,
        totalReverts: track.totalReverts,
      }).directStage0DeliveryEligible;
    })();
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const lastPlan = pipeline.stage === "spec_architect"
      ? stageThreads.filter(record => record.stage === "spec_architect").at(-1)
      : undefined;
    const reviews = new Map([...formsOf(stageThreads.filter(({ stage }) => stage === "review_fanout"))]
      .map(([threadId, form]) => [threadId, { tasksByFinding: tasksByFinding(form), noted: notedFindings(form), notedNumbers: numbersOfNoted(form) }] as const));
    const planCheckedByForm = lastPlan !== undefined && handoffRepo.readStageResult(lastPlan.threadId).result !== null;
    return planNextHandoffTransition(
      pipeline,
      stageThreads,
      event,
      {
        ...(planCheckedByForm ? { planCheckedByForm } : {}),
        reviews,
        ...(projectContextSummary === null ? {} : { projectContextSummary }),
        ...(acceptedFindingIds !== undefined && acceptedFindingIds.size > 0 ? { acceptedFindingIds } : {}),
        ...(directQuickLoopDelivery ? { directQuickLoopDelivery: true } : {}),
      },
    );
  }

const INFRA_CI_FAILURE_RE =
  /ERR_CHILD_PROCESS_STDIO_MAXBUFFER|maxBuffer length exceeded|ENOSPC|ENOMEM|ETIMEDOUT|ECONNRESET|spawn\s+\S+\s+ENOENT|command not found/i;

function annotateStage0Blockers(blockers: readonly string[]): string[] {
  return blockers.map((blocker) =>
    INFRA_CI_FAILURE_RE.test(blocker) && !/^\[(?:infra-ci|environment|caused-by-change)\]/.test(blocker)
      ? "[infra-ci] " + blocker
      : blocker,
  );
}

  async function executeRunHostStage0(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_host_stage0" }>,
    preservedInfrastructureWaitStartedAt?: number,
  ): Promise<void> {
    const hostThreadId = "host-stage0:" + pipeline.pipelineId + ":" + action.stageKey;
    const stage0ThreadInput = {
      pipelineId: pipeline.pipelineId,
      stage: "stage0_verify" as const,
      stageKey: action.stageKey,
      threadId: hostThreadId,
      role: "host",
      modelRole: "stage0-zero-llm",
      providerId: null,
      model: null,
      waveIndex: action.waveIndex,
      nodeId: null,
    };
    const existingHostThread = handoffRepo.findStageThreadByThreadId(hostThreadId);
    if (existingHostThread === null) {
      handoffRepo.insertStageThreadSync(stage0ThreadInput);
      publishPipelineUpdated(pipeline.pipelineId);
    } else if (existingHostThread.status !== "running") {
      handoffRepo.restartStageThreadAttempt(stage0ThreadInput);
      publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: HandoffStage0CheckResult;
    if (deps.runStage0Check === undefined) {
      result = {
        ok: false,
        error: "stage0_unavailable: runStage0Check callback is not configured",
      };
    } else {
      activeSyntheticHostThreadIds.add(hostThreadId);
      let filesAreOut = false;
      try {
        await takeOutSetAside(pipeline.pipelineId);
        filesAreOut = true;
        result = await deps.runStage0Check({
          pipeline,
          stageKey: action.stageKey,
          waveIndex: action.waveIndex,
          round: action.round,
        });
      } catch (error) {
        // No agent can repair the first case; the checks are repeated until the machine manages it.
        result = {
          ok: false,
          error: (filesAreOut ? "stage0_check_exception: " : STAGE0_INFRASTRUCTURE_WAIT_PREFIX + " ") + normalizeError(error),
        };
      } finally {
        activeSyntheticHostThreadIds.delete(hostThreadId);
      }
    }
    const stage0InfrastructureWait = result.error?.startsWith(STAGE0_INFRASTRUCTURE_WAIT_PREFIX) === true;
    if (stage0InfrastructureWait) {
      handoffRepo.completeStageThread({
        threadId: hostThreadId,
        status: "completed",
        verdict: "fail",
        summary: result.summary ?? null,
        blockers: [],
        error: result.error ?? "stage0_infrastructure_wait",
      });
      const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
      const existingWait = latestPipeline.infrastructureWaits?.[action.stageKey];
      handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        infrastructureWaits: {
          ...(latestPipeline.infrastructureWaits ?? {}),
          [action.stageKey]: {
            stageKey: action.stageKey,
            stage: "stage0_verify",
            kind: "host_offline",
            startedAt: preservedInfrastructureWaitStartedAt ?? existingWait?.startedAt ?? nowFn(),
          },
        },
        error: null,
      });
      publishPipelineUpdated(pipeline.pipelineId);
      logger.info("stage0InfrastructureWait", "Stage-0 infrastructure lookup is waiting for a later reconcile sweep", {
        pipelineId: pipeline.pipelineId,
        stageKey: action.stageKey,
        error: result.error ?? null,
      });
      return;
    }
    handoffRepo.setReviewChange(pipeline.pipelineId, result.reviewChange ?? null);
    const blockers = annotateStage0Blockers(result.blockers ?? []);
    const passed = result.ok && blockers.length === 0 && result.error === undefined;
    handoffRepo.completeStageThread({
      threadId: hostThreadId,
      status: "completed",
      verdict: passed ? "pass" : result.ok ? "blocked" : "fail",
      summary: result.summary ?? null,
      blockers,
      error: result.error ?? null,
    });
    publishPipelineUpdated(pipeline.pipelineId);

    await planAndExecute(pipeline.pipelineId, {
      type: "stage0.completed",
      ok: result.ok,
      ...(result.summary === undefined ? {} : { summary: result.summary }),
      blockers,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
  }

  async function executeRunContentAiDetect(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_content_ai_detect" }>,
  ): Promise<void> {
    const syntheticThreadId = "content-ai-detect:" + pipeline.pipelineId + ":" + action.stageKey;
    const contentDetectThreadInput = {
      pipelineId: pipeline.pipelineId,
      stage: "content_ai_detect" as const,
      stageKey: action.stageKey,
      threadId: syntheticThreadId,
      role: "host",
      modelRole: "deterministic-ai-slop",
      providerId: null,
      model: null,
      waveIndex: null,
      nodeId: null,
    };
    const existingContentThread = handoffRepo.findStageThreadByThreadId(syntheticThreadId);
    if (existingContentThread === null) {
      handoffRepo.insertStageThreadSync(contentDetectThreadInput);
      publishPipelineUpdated(pipeline.pipelineId);
    } else if (existingContentThread.status !== "running") {
      handoffRepo.restartStageThreadAttempt(contentDetectThreadInput);
      publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: AiSlopAnalysisResult;
    activeSyntheticHostThreadIds.add(syntheticThreadId);
    try {
      result = deps.runContentAiDetect === undefined
        ? analyzeAiSlopRisk(action.draftText)
        : await deps.runContentAiDetect(action.draftText);
    } catch (error) {
      result = {
        score: 100,
        threshold: 35,
        passed: false,
        flags: ["content_ai_detect_exception: " + normalizeError(error)],
      };
    } finally {
      activeSyntheticHostThreadIds.delete(syntheticThreadId);
    }
    const scoreSummary = "AI-slop score " + String(result.score) + "/100 (threshold " + String(result.threshold) + ")";
    const draftPreview = action.draftText.trim();
    handoffRepo.completeStageThread({
      threadId: syntheticThreadId,
      status: "completed",
      verdict: result.passed ? "pass" : "fail",
      summary: scoreSummary + (draftPreview === "" ? "" : "\nDraft preview:\n" + draftPreview.slice(0, 1600)),
      blockers: result.flags,
      error: null,
    });
    publishPipelineUpdated(pipeline.pipelineId);
    logger.info("contentAiDetect", "Deterministic content AI-slop detection completed", {
      pipelineId: pipeline.pipelineId,
      stageKey: action.stageKey,
      score: result.score,
      threshold: result.threshold,
      passed: result.passed,
      flagCount: result.flags.length,
    });

    await planAndExecute(pipeline.pipelineId, {
      type: "content_ai_detect.completed",
      stageKey: action.stageKey,
      score: result.score,
      threshold: result.threshold,
      passed: result.passed,
      flags: result.flags,
      draftText: action.draftText,
    });
  }

  async function startClosingRoundAndSpawnFixer(
    pipeline: HandoffPipelineRecord,
    openItems: readonly string[],
    origin?: { stage: HandoffPipelineRecord["stage"]; nodeId?: string | null },
  ): Promise<HandoffPipelineRecord> {
    const numbered = numberClosingItems(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId), openItems);
    const closingPipeline = startClosingRound(pipeline, numbered, origin);
    const updated = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      stage: "fixer",
      status: "running",
      closingRound: closingPipeline.closingRound ?? 0,
      closingHistory: closingPipeline.closingHistory ?? [],
      infrastructureWaits: {},
      humanStopReason: null,
      ownerNeed: null,
      error: null,
      completedAt: null,
    });
    // The new round replaces whatever the stopped stage still wanted to start.
    handoffRepo.clearPendingSpawn(pipeline.pipelineId);
    publishPipelineUpdated(pipeline.pipelineId);
    const refreshed = handoffRepo.getPipelineById(pipeline.pipelineId) ?? updated ?? {
      ...closingPipeline,
      stage: "fixer" as const,
      status: "running" as const,
      error: null,
    };
    const followupActions = (await planOwedWork(pipeline.pipelineId, { type: "manual.resume" }))?.actions ?? [];
    const closingRound = refreshed.closingRound ?? 0;
    const titledActions = closingRound > 0
      ? followupActions.map((action) => action.type === "spawn_threads" && action.stage === "fixer"
        ? {
            ...action,
            threads: action.threads.map((thread) => ({
              ...thread,
              title: pipeline.title + " — closing round c" + String(closingRound) + "/" + String(MAX_CLOSING_ROUNDS),
            })),
          }
        : action)
      : followupActions;
    await executeActions(refreshed, titledActions);
    return handoffRepo.getPipelineById(pipeline.pipelineId) ?? refreshed;
  }

  function collectContinueOpenItems(pipeline: HandoffPipelineRecord, stopped: OpenWork | undefined): string[] {
    const latestClosing = [...(pipeline.closingHistory ?? [])].sort((a, b) => b.round - a.round)[0];
    // The items of a round for one coder's task end with that task.
    const isOver = latestClosing?.originNodeId !== undefined &&
      !openWork(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId)).some(({ nodeId }) => nodeId === latestClosing.originNodeId);
    const items = uniqueOpenItems([
      ...(stopped?.record.blockers ?? []),
      pipeline.error,
      pipeline.ownerNeed,
      ...(isOver ? [] : latestClosing?.openItems ?? []),
      stopped?.record.error,
    ]);
    return (items.length > 0
      ? items
      : ["Re-verify the stored run outcome, close any remaining checks, and record the missing evidence."]).slice(0, 8);
  }

  function collectContinueOrigin(
    pipeline: HandoffPipelineRecord,
    stopped: OpenWork | undefined,
  ): { stage: HandoffPipelineRecord["stage"]; nodeId?: string | null } | undefined {
    if (pipeline.stage === "spec_architect" || pipeline.stage === "plan_critic") {
      return { stage: pipeline.stage };
    }
    const activeRound = pipeline.closingRound ?? 0;
    const activeEntry = activeRound > 0
      ? (pipeline.closingHistory ?? []).find((entry) => entry.round === activeRound)
      : undefined;
    if (pipeline.stage === "fixer" || pipeline.stage === "recovery_architect") {
      // A repair agent that stopped (e.g. a 24 h infrastructure timeout) keeps its origin: a
      // closing round keeps the round's origin, and a wave-node repair returns to the wave so
      // unfinished dependent nodes still start after the new closing fixer passes.
      if (activeEntry?.originStage !== undefined) {
        return {
          stage: activeEntry.originStage,
          ...(activeEntry.originNodeId === undefined ? {} : { nodeId: activeEntry.originNodeId }),
        };
      }
      const repairRecord = [...handoffRepo.listStageThreads(pipeline.pipelineId)]
        .reverse()
        .find((record) => record.stage === pipeline.stage);
      if (repairRecord?.nodeId !== null && repairRecord?.nodeId !== undefined) {
        return { stage: "wave_exec", nodeId: repairRecord.nodeId };
      }
      return undefined;
    }
    if (pipeline.stage !== "wave_exec") {
      return undefined;
    }
    const nodeId = stopped?.nodeId ?? null;
    return nodeId === null ? { stage: "wave_exec" } : { stage: "wave_exec", nodeId };
  }

  async function markDeliveryOwnerStop(
    pipeline: HandoffPipelineRecord,
    operation: DeliveryOperation,
    message: string,
    ownerNeed: string,
  ): Promise<HandoffPipelineRecord> {
    const updated = await executeMarkStatus(pipeline, {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: "owner_input",
      ownerNeed,
      error: message,
    });
    const title = operation === "post_delivery_verification"
      ? "Post-delivery verification needs owner input"
      : "Git delivery needs owner input";
    await executeNotifyParent(updated, {
      type: "notify_parent",
      level: "error",
      title,
      body: ownerNeed,
    });
    return updated;
  }

  async function markDeliveryProgressStop(
    pipeline: HandoffPipelineRecord,
    message: string,
    stopReason: "cap_reached" | "no_progress",
  ): Promise<HandoffPipelineRecord> {
    const reasonText = stopReason === "cap_reached"
      ? "Delivery recovery stopped because the four-round closing cap was reached with the failure still open: " + message
      : "Delivery recovery stopped because the same failure remained open for two consecutive closing rounds: " + message;
    const updated = await executeMarkStatus(pipeline, {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: "no_progress",
      ownerNeed: null,
      error: message,
    });
    await executeNotifyParent(updated, {
      type: "notify_parent",
      level: "error",
      title: "Autonomous closing rounds stopped without progress",
      body: reasonText,
    });
    return updated;
  }

  async function recoverDeliveryFailure(
    pipeline: HandoffPipelineRecord,
    operation: DeliveryOperation,
    message: string,
  ): Promise<HandoffPipelineRecord> {
    const classification = classifyDeliveryFailure({ operation, message });
    if (classification.kind === "owner-only") {
      return markDeliveryOwnerStop(
        pipeline,
        operation,
        message,
        classification.ownerNeed ?? "Owner action is required for delivery: " + message,
      );
    }
    const progress = evaluateDeliveryClosingProgress(pipeline, classification.openItem, MAX_CLOSING_ROUNDS);
    if (!progress.canStart && progress.stopReason !== null) {
      return markDeliveryProgressStop(pipeline, message, progress.stopReason);
    }
    const updated = await startClosingRoundAndSpawnFixer(pipeline, [classification.openItem]);
    const title = operation === "post_delivery_verification"
      ? "Post-delivery verification failed; closing round started"
      : "Git delivery failed; closing round started";
    await executeNotifyParent(updated, {
      type: "notify_parent",
      level: "warn",
      title,
      body: classification.openItem,
    });
    return updated;
  }

  /** What is delivered is what was checked: edits a reviewer made on the way are taken out again. */
  async function putReviewedFilesBack(pipelineId: string): Promise<void> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null || deps.restoreReviewedFiles === undefined) return;
    const tree = reviewedTreeToKeep(pipeline, handoffRepo.listStageThreads(pipelineId));
    if (tree === null) return;
    const { files, savedAs } = await deps.restoreReviewedFiles(pipeline, tree);
    if (files.length === 0) return;
    await executeNotifyParent(pipeline, {
      type: "notify_parent",
      level: "warn",
      title: "Unchecked edits were left out",
      body: "Kept in " + String(savedAs) + ". Files: " + files.slice(0, 5).join(", ") +
        (files.length > 5 ? " and " + String(files.length - 5) + " more" : ""),
    }).catch((error: unknown) => {
      logger.warn("putReviewedFilesBack", "The owner was not told where the unchecked edits are", {
        pipelineId, savedAs, error: normalizeError(error),
      });
    });
  }

  /**
   * While a run waits for its owner no agent works, so edits in its copy are the owner's. Delivery would
   * take them out as unchecked; the owner has to know that before the run is let through.
   */
  async function refuseUncheckedEdits(pipeline: HandoffPipelineRecord): Promise<HandoffPauseOrResumeOutput | null> {
    if (deps.findUncheckedFiles === undefined) return null;
    const tree = reviewedTreeToKeep(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId));
    if (tree === null) return null;
    let files: string[];
    try {
      files = await deps.findUncheckedFiles(pipeline, tree);
    } catch (error) {
      return {
        ok: false, reasonCode: "working_copy_unavailable", pipeline,
        message: "The run's working copy could not be read: " + normalizeError(error).slice(0, 300) + ". Nothing was delivered.",
      };
    }
    if (files.length === 0) return null;
    return {
      ok: false, reasonCode: "unchecked_edits", pipeline,
      message: "The working copy has edits made after the last checks: " + files.slice(0, 5).join(", ") +
        (files.length > 5 ? " and " + String(files.length - 5) + " more" : "") +
        ". Continue the run to have them checked, or undo them and try again.",
    };
  }

  /** The stop of a run whose checks could not run on the machine, or undefined for any other stop. */
  function stoppedChecksOf(pipeline: HandoffPipelineRecord): HandoffStageThreadRecord | undefined {
    return pipeline.humanStopReason === "infrastructure_offline" && pipeline.stage === "stage0_verify"
      ? handoffRepo.listStageThreads(pipeline.pipelineId).filter((record) => record.stage === "stage0_verify").at(-1)
      : undefined;
  }

  /** The owner lets the run go on without checks that the machine cannot run; the reviewers are told which. */
  async function goOnWithoutStoppedChecks(pipeline: HandoffPipelineRecord): Promise<boolean> {
    const record = stoppedChecksOf(pipeline);
    if (
      record === undefined || record.blockers.length === 0 ||
      !record.blockers.every((item) => item.startsWith(ENVIRONMENT_BLOCKER_PREFIX))
    ) return false;
    const summary = [
      record.summary ?? "",
      ...record.blockers.map((item) => formatNotCheckedLine(
        "accepted-by-owner", item.slice(ENVIRONMENT_BLOCKER_PREFIX.length).slice(0, 400),
      )),
    ].join("\n");
    const { pipelineId, stage, stageKey, threadId, role, modelRole, providerId, model, waveIndex, nodeId } = record;
    handoffRepo.restartStageThreadAttempt({
      pipelineId, stage, stageKey, threadId, role, modelRole, providerId, model, waveIndex, nodeId,
    });
    handoffRepo.completeStageThread({ threadId, status: "completed", verdict: "pass", summary, blockers: [], error: null });
    handoffRepo.updatePipelineState({
      pipelineId, status: "running", humanStopReason: null, ownerNeed: null, error: null,
    });
    publishPipelineUpdated(pipelineId);
    await planAndExecute(pipelineId, { type: "stage0.completed", ok: true, summary });
    return true;
  }

  /** A fixer must not start on top of a reviewer's edits either. Delivery tries again if this fails. */
  async function putReviewedFilesBackAfter(record: HandoffStageThreadRecord): Promise<void> {
    if (record.stage !== "review_fanout" && record.stage !== "merge_judge") return;
    await putReviewedFilesBack(record.pipelineId).catch((error: unknown) => {
      logger.warn("putReviewedFilesBack", "The copy may still hold edits of a reviewer", {
        pipelineId: record.pipelineId, error: normalizeError(error),
      });
    });
  }

  function formsOf(stageThreads: readonly HandoffStageThreadRecord[]): Map<string, StageResult> {
    return new Map(stageThreads.flatMap((thread) => {
      const { result } = handoffRepo.readStageResult(thread.threadId);
      return result === null ? [] : [[thread.threadId, result] as const];
    }));
  }

  function passportOf(
    pipeline: HandoffPipelineRecord,
    stageThreads: readonly HandoffStageThreadRecord[],
  ): { path: string; text: string } | null {
    if (pipeline.runWorkspace?.mode !== "own") return null;
    try {
      const text = renderRunPassport({ pipeline, stageThreads, forms: formsOf(stageThreads), nowMs: nowFn() });
      return { path: runPassportPath(pipeline.runId), text };
    } catch (error) {
      logger.warn("runPassport", "The work is delivered without its passport", {
        pipelineId: pipeline.pipelineId, error: normalizeError(error),
      });
      return null;
    }
  }

  async function executeGitDeliveryWithRecovery(
    pipeline: HandoffPipelineRecord,
  ): Promise<{ pipeline: HandoffPipelineRecord; receipt: GitDeliveryReceipt | null; canComplete: boolean }> {
    if (deps.deliverAndCleanup === undefined) {
      return { pipeline, receipt: null, canComplete: true };
    }
    const invokeDelivery = async (): Promise<{ receipt: GitDeliveryReceipt | null; error: string | null }> => {
      try {
        await takeOutSetAside(pipeline.pipelineId);
        await putReviewedFilesBack(pipeline.pipelineId);
      } catch (error) {
        return { receipt: null, error: WORKING_COPY_FAULT_MARKER + ": " + normalizeError(error) };
      }
      try {
        const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
        return {
          receipt: await deps.deliverAndCleanup!({ pipeline, stageThreads, passport: passportOf(pipeline, stageThreads) }),
          error: null,
        };
      } catch (error) {
        return { receipt: null, error: "Git delivery exception: " + normalizeError(error) };
      }
    };
    let attempt = await invokeDelivery();
    let message = attempt.error ?? attempt.receipt?.error ?? attempt.receipt?.summary ?? "Git delivery failed";
    let classification = classifyDeliveryFailure({ operation: "git_delivery", message });
    if (attempt.receipt?.ok !== true && classification.retryOnce) {
      logger.warn("gitDelivery", "Transient git delivery failure; retrying once before recovery", {
        pipelineId: pipeline.pipelineId,
        error: message,
      });
      attempt = await invokeDelivery();
      message = attempt.error ?? attempt.receipt?.error ?? attempt.receipt?.summary ?? message;
      classification = classifyDeliveryFailure({ operation: "git_delivery", message });
    }
    if (attempt.receipt?.ok === true) {
      return { pipeline, receipt: attempt.receipt, canComplete: true };
    }
    const recovered = await recoverDeliveryFailure(pipeline, "git_delivery", message);
    return { pipeline: recovered, receipt: attempt.receipt, canComplete: false };
  }

  async function executePostVerifyWithRecovery(
    pipeline: HandoffPipelineRecord,
    deliveryReceipt: GitDeliveryReceipt | null,
  ): Promise<{ pipeline: HandoffPipelineRecord; summary: string | null; canComplete: boolean }> {
    if (deps.verifyPostDelivery === undefined) {
      return { pipeline, summary: null, canComplete: true };
    }
    const invokeVerify = async (): Promise<{ result: { ok: boolean; summary: string } | null; error: string | null }> => {
      try {
        return {
          result: await deps.verifyPostDelivery!({ pipeline, deliveryReceipt }),
          error: null,
        };
      } catch (error) {
        return { result: null, error: "Post-delivery verification exception: " + normalizeError(error) };
      }
    };
    let attempt = await invokeVerify();
    let message = attempt.error ?? attempt.result?.summary ?? "Post-delivery verification failed";
    let classification = classifyDeliveryFailure({ operation: "post_delivery_verification", message });
    if (attempt.result?.ok !== true && classification.retryOnce) {
      logger.warn("postDeliveryVerify", "Transient post-delivery verification failure; retrying once before recovery", {
        pipelineId: pipeline.pipelineId,
        error: message,
      });
      attempt = await invokeVerify();
      message = attempt.error ?? attempt.result?.summary ?? message;
      classification = classifyDeliveryFailure({ operation: "post_delivery_verification", message });
    }
    if (attempt.result?.ok === true) {
      return { pipeline, summary: attempt.result.summary, canComplete: true };
    }
    const recovered = await recoverDeliveryFailure(pipeline, "post_delivery_verification", message);
    return { pipeline: recovered, summary: attempt.result?.summary ?? message, canComplete: false };
  }

  async function executeActions(
    initialPipeline: HandoffPipelineRecord,
    actions: readonly HandoffPlannerAction[],
  ): Promise<void> {
    let pipeline = initialPipeline;
    let deliverySummarySuffix = "";
    let latestDeliveryReceipt: GitDeliveryReceipt | null = null;
    const infrastructureWaitStartedAtByKey = new Map(
      Object.entries(initialPipeline.infrastructureWaits ?? {})
        .map(([stageKey, wait]) => [stageKey, wait.startedAt] as const),
    );
    for (const action of actions) {
      if (action.type === "mark_status") {
        if (action.status === "completed" && deps.deliverAndCleanup !== undefined) {
          const delivery = await executeGitDeliveryWithRecovery(pipeline);
          pipeline = delivery.pipeline;
          latestDeliveryReceipt = delivery.receipt;
          if (!delivery.canComplete) {
            return;
          }
          if (delivery.receipt !== null && !delivery.receipt.skipped) {
            const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
            const missing = missingDecisionRecord(stageThreads, formsOf(stageThreads));
            deliverySummarySuffix = " | " + delivery.receipt.summary +
              (missing === null ? "" : " · a decision record is still missing: " + missing);
          }
        }
        if (action.status === "completed" && deps.verifyPostDelivery !== undefined) {
          const postVerify = await executePostVerifyWithRecovery(pipeline, latestDeliveryReceipt);
          pipeline = postVerify.pipeline;
          if (!postVerify.canComplete) {
            return;
          }
          if (postVerify.summary !== null) {
            deliverySummarySuffix += " | post-verify: " + postVerify.summary;
          }
        }
        pipeline = await executeMarkStatus(pipeline, action);
        // Trust is earned only by work that passed the first time; a repaired run says nothing about it.
        const passedFirstTime = action.status === "completed" && pipeline.fixRound === 0 && closingRoundsUsed(pipeline) === 0;
        if (
          (passedFirstTime || action.status === "failed") &&
          deps.autonomyLedgerRepo !== undefined
        ) {
          try {
            deps.autonomyLedgerRepo.recordRunOutcome({
              projectId: pipeline.projectId,
              workType: pipeline.workType ?? "backend",
              riskTier: riskTierOfRun(pipeline),
              outcome: passedFirstTime ? "clean_pass" : "failed",
            });
          } catch (error) {
            logger.warn("autonomyLedger", "Failed to record autonomy track record outcome", {
              pipelineId: pipeline.pipelineId,
              error: normalizeError(error),
            });
          }
        }
        if (
          (action.status === "completed" || action.status === "failed") &&
          deps.onPipelineSettled !== undefined
        ) {
          try {
            await deps.onPipelineSettled({
              pipeline,
              stageThreads: handoffRepo.listStageThreads(pipeline.pipelineId),
              deliveryReceipt: latestDeliveryReceipt,
            });
          } catch (error) {
            logger.warn("onPipelineSettled", "Post-run learning/wiki hook failed gracefully", {
              pipelineId: pipeline.pipelineId,
              error: normalizeError(error),
            });
          }
        }
      } else if (action.type === "spawn_threads") {
        await executeSpawnThreads(pipeline, action);
      } else if (action.type === "notify_parent") {
        await executeNotifyParent(
          pipeline,
          deliverySummarySuffix !== ""
            ? { ...action, body: action.body + deliverySummarySuffix }
            : action,
        );
      } else if (action.type === "run_content_ai_detect") {
        await executeRunContentAiDetect(pipeline, action);
      } else {
        await executeRunHostStage0(
          pipeline,
          action,
          infrastructureWaitStartedAtByKey.get(action.stageKey),
        );
      }
    }
    // A merge also holds what others changed since the start; only the run's own commit speaks about the run.
    const delivered = latestDeliveryReceipt?.runCommitSha ?? latestDeliveryReceipt?.commitSha;
    if (pipeline.status === "completed" && delivered) await notifyAboutProjectRules(pipeline, delivered);
  }

  /** A message of its own: behind the delivery summary the length limit of a notice would cut it off. */
  async function notifyAboutProjectRules(pipeline: HandoffPipelineRecord, commit: string): Promise<void> {
    try {
      const body = await deps.checkProjectRules?.(pipeline, commit);
      if (body) await executeNotifyParent(pipeline, { type: "notify_parent", level: "warn", title: "AGENTS.md no longer fits", body });
    } catch (error) {
      logger.warn("projectRules", "AGENTS.md could not be compared with the delivered commit", {
        pipelineId: pipeline.pipelineId, error: normalizeError(error),
      });
    }
  }

  async function resolveSettings(): Promise<HandoffDriverSettings> {
    if (deps.getSettings === undefined) {
      return {};
    }
    try {
      return await deps.getSettings();
    } catch (error) {
      logger.warn("settings", "Handoff settings lookup failed; deterministic defaults used", {
        error: normalizeError(error),
      });
      return {};
    }
  }

  async function planAndExecute(
    pipelineId: string,
    event: HandoffPlannerEvent,
  ): Promise<void> {
    const work = await planOwedWork(pipelineId, event);
    if (work !== null) await executeActions(work.pipeline, work.actions);
  }

  async function startPipeline(input: HandoffStartPipelineCallInput): Promise<HandoffStartPipelineOutput> {
    const parsed = handoffStartPipelineInputSchema.parse(input);
    // Creating the working copy takes seconds; a repeated call must not build the same copy twice.
    if (startingRunIds.has(parsed.runId)) {
      return {
        ok: false,
        reasonCode: "start_in_progress",
        pipeline: null,
        message: "An earlier call is still starting this run. Check it with graph_orchestrator_handoff_status.",
      };
    }
    startingRunIds.add(parsed.runId);
    try {
      return await startParsedPipeline(parsed);
    } finally {
      startingRunIds.delete(parsed.runId);
    }
  }

  async function startParsedPipeline(parsed: HandoffStartPipelineInput): Promise<HandoffStartPipelineOutput> {
    const existing = handoffRepo.getPipelineByRunId(parsed.runId);
    if (existing !== null) {
      return {
        ok: false,
        reasonCode: "pipeline_already_exists",
        pipeline: existing,
      };
    }
    const cards = parsed.cards ?? [];
    const cardRefusal = refuseCards(parsed);
    if (cardRefusal !== null) {
      logger.info("startPipeline", "Task cards were sent back", { runId: parsed.runId, reasonCode: cardRefusal.reasonCode });
      return { ok: false, pipeline: null, ...cardRefusal };
    }
    const fromCards = cards.length > 0;
    const startTasks = fromCards ? cardsToWaveTasks(cards) : parsed.waveTasks ?? [];
    const settings = await resolveSettings();
    const qualityLoopMode = parsed.qualityLoopMode ?? "blockers-only";
    let resolvedEnvironmentId = parsed.environmentId ?? null;
    let resolvedWorkspaceRoot = parsed.workspaceRoot ?? null;
    let resolvedHostId = parsed.hostId ?? null;
    if (parsed.environmentId !== undefined) {
      try {
        const target = await coreBridgeService.resolveEnvironmentWorkspace?.({ environmentId: parsed.environmentId });
        if (target && (target.projectId === null || target.projectId === parsed.projectId)) {
          resolvedHostId = target.hostId ?? resolvedHostId;
          resolvedWorkspaceRoot = target.workspacePath ?? resolvedWorkspaceRoot;
        }
      } catch (error) {
        logger.warn("startPipeline", "[FIX:B4] Explicit environment lookup deferred to Stage-0", {
          environmentId: parsed.environmentId, error: normalizeError(error),
        });
      }
    } else if (
      parsed.parentThreadId !== undefined &&
      typeof coreBridgeService.resolveThreadWorkspace === "function"
    ) {
      try {
        const ws = await coreBridgeService.resolveThreadWorkspace({ threadId: parsed.parentThreadId });
        const sameProject = ws.projectId === null || ws.projectId === parsed.projectId;
        if (sameProject) {
          resolvedEnvironmentId = resolvedEnvironmentId ?? ws.environmentId;
          resolvedWorkspaceRoot = resolvedWorkspaceRoot ?? ws.workspacePath;
        } else {
          logger.info("startPipeline", "Skipped inheriting parent thread workspace from a different project", {
            parentThreadId: parsed.parentThreadId,
            parentProjectId: ws.projectId,
            targetProjectId: parsed.projectId,
          });
        }
        resolvedHostId = resolvedHostId ?? ws.hostId;
      } catch (error) {
        logger.warn("startPipeline", "Failed to resolve parent thread workspace; proceeding with explicit inputs", {
          parentThreadId: parsed.parentThreadId,
          error: normalizeError(error),
        });
      }
    }
    const useTwoTierFixer =
      parsed.coderFixAttempts !== undefined ||
      parsed.fixerEscalationAttempts !== undefined ||
      (parsed.maxFixRounds === undefined &&
        (settings.coderFixAttempts !== undefined || settings.fixerEscalationAttempts !== undefined));
    const resolvedCoderFixAttempts = useTwoTierFixer
      ? (parsed.coderFixAttempts ?? settings.coderFixAttempts ?? 1)
      : undefined;
    const resolvedFixerEscalationAttempts = useTwoTierFixer
      ? (parsed.fixerEscalationAttempts ?? settings.fixerEscalationAttempts ?? 1)
      : undefined;
    const resolvedMaxFixRounds =
      parsed.maxFixRounds ??
      (useTwoTierFixer
        ? Math.max(1, (resolvedCoderFixAttempts ?? 0) + (resolvedFixerEscalationAttempts ?? 0))
        : qualityLoopMode === "zero-bug-hunt"
          ? settings.maxFixRoundsZeroBug ?? DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG
          : settings.maxFixRoundsBlockers ?? DEFAULT_MAX_FIX_ROUNDS_BLOCKERS);
    const triage = evaluateHandoffAutoTriage({
      requestedRouteKind: parsed.routeKind,
      requestedWorkType: parsed.workType,
      title: parsed.title,
      goal: parsed.goal,
      waveTasks: startTasks,
      fromCards,
      slopFreeZones: settings.slopFreeZones ?? [],
      ...(parsed.parallelResearchEnabled !== undefined
        ? { parallelResearchEnabled: parsed.parallelResearchEnabled }
        : {}),
      ...(settings.parallelResearchEnabled !== undefined
        ? { defaultParallelResearchEnabled: settings.parallelResearchEnabled }
        : {}),
    });
    const effectiveRouteKind = triage.effectiveRouteKind;
    const effectiveWorkType = triage.effectiveWorkType;
    const resolvedParallelResearch = triage.effectiveParallelResearch;
    if (triage.upgraded) {
      logger.info("startPipeline", "Auto-triage escalated pipeline route before start", {
        runId: parsed.runId,
        requestedRouteKind: triage.requestedRouteKind,
        effectiveRouteKind,
        requestedWorkType: triage.requestedWorkType,
        effectiveWorkType,
        sizeTier: triage.sizeTier,
        riskTier: triage.riskTier,
        reasons: triage.reasons,
      });
    }
    const prepared = await deps.prepareRunWorkspace?.({
      runId: parsed.runId,
      projectId: parsed.projectId,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      taskText: parsed.goal,
      sourcePath: resolvedWorkspaceRoot,
      hostId: resolvedHostId,
      uncommittedChanges: parsed.uncommittedChanges,
      startRef: parsed.startRef,
      expectedPaths: pathsCardsRelyOn(cards),
    });
    if (prepared?.kind === "refused") {
      return {
        ok: false,
        reasonCode: prepared.reasonCode,
        pipeline: null,
        message: prepared.message,
        ...(prepared.uncommittedFiles === undefined ? {} : { uncommittedFiles: prepared.uncommittedFiles }),
      };
    }
    const pipeline = handoffRepo.createPipeline({
      runId: parsed.runId,
      projectId: parsed.projectId,
      environmentId: prepared?.own?.environmentId ?? resolvedEnvironmentId,
      workspaceRoot: prepared?.own?.workspacePath ?? resolvedWorkspaceRoot,
      hostId: prepared?.own?.hostId ?? resolvedHostId,
      runWorkspace: prepared?.runWorkspace ?? null,
      parentThreadId: parsed.parentThreadId ?? null,
      routeKind: effectiveRouteKind,
      workType: effectiveWorkType,
      title: parsed.title,
      goal: parsed.goal,
      qualityLoopMode,
      maxFixRounds: resolvedMaxFixRounds,
      ...(resolvedCoderFixAttempts !== undefined ? { coderFixAttempts: resolvedCoderFixAttempts } : {}),
      ...(resolvedFixerEscalationAttempts !== undefined
        ? { fixerEscalationAttempts: resolvedFixerEscalationAttempts }
        : {}),
      autoEscalateFailures: parsed.autoEscalateFailures ??
        settings.autoEscalateFailures ?? DEFAULT_AUTO_ESCALATE_FAILURES,
      maxParallelWorkers: parsed.maxParallelWorkers ??
        settings.maxParallelWorkers ?? DEFAULT_MAX_PARALLEL_WORKERS,
      pilotFirstRequired: parsed.pilotFirstRequired ?? false,
      ...(resolvedParallelResearch !== undefined
        ? { parallelResearchEnabled: resolvedParallelResearch }
        : {}),
      riskTier: triage.riskTier,
      routePlan: buildRoutePlan({
        routeKind: effectiveRouteKind,
        workType: effectiveWorkType,
        size: triage.routeSize ?? "normal",
        knownPaths: triage.knownPaths ?? [],
        riskTags: triage.signals.highRiskHits,
        riskZones: settings.slopFreeZones ?? [],
        researchRays: !resolvedParallelResearch
          ? []
          : parsed.parallelResearchEnabled === true ? RESEARCH_FANOUT_RAYS : [DEFAULT_RESEARCH_RAY],
        fromCards,
      }),
      quickLoopEligible: (() => {
        if (triage.quickLoopEligible !== true || deps.autonomyLedgerRepo === undefined) {
          return false;
        }
        const track = deps.autonomyLedgerRepo.getTrackRecord(
          parsed.projectId,
          effectiveWorkType,
          triage.riskTier,
        );
        if (track === null) {
          return false;
        }
        return evaluateAutonomyTrackRecord({
          riskTier: triage.riskTier,
          cleanStreak: track.cleanStreak,
          totalClean: track.totalClean,
          totalFailures: track.totalFailures,
          totalReverts: track.totalReverts,
        }).autoMergeEligible;
      })(),
      allowGreenAutoAdvance: settings.allowGreenAutoAdvance ?? true,
      stage: fromCards
        ? "wave_exec"
        : initialHandoffStageForRoute(effectiveRouteKind, effectiveWorkType, resolvedParallelResearch === true),
      waveTasks: startTasks,
    });
    // Entered synchronously right after the insert, so a reconcile sweep cannot plan the first agent too.
    return enqueuePipelineOp(pipeline.pipelineId, async () => {
      publishPipelineUpdated(pipeline.pipelineId);
      await planAndExecute(pipeline.pipelineId, { type: "pipeline.started" });
      logger.info("startPipeline", "Autonomous handoff pipeline started", {
        pipelineId: pipeline.pipelineId,
        runId: pipeline.runId,
        routeKind: pipeline.routeKind,
      });
      const current = handoffRepo.getPipelineById(pipeline.pipelineId);
      const startNotes = [
        ...(prepared?.message === undefined ? [] : [prepared.message]),
        ...(pipeline.routePlan === null || pipeline.routePlan === undefined
          ? []
          : [explainRoutePlan(pipeline.routeKind, pipeline.routePlan, pipeline.waveTasks.length)]),
        ...(fromCards ? earlierNotesOn(pipeline.projectId, startTasks.flatMap(task => task.ownsPaths)) : []),
      ];
      return {
        ok: true,
        reasonCode: "started",
        pipeline: current,
        previewDirective: buildHandoffPreviewDirective(pipeline.runId),
        triage,
        ...(startNotes.length === 0 ? {} : { message: startNotes.join(" ") }),
      };
    });
  }

  function submitStageResult(threadId: string, form: unknown): StageResultOutput {
    const record = handoffRepo.findStageThreadByThreadId(threadId);
    const pipeline = record === null ? null : handoffRepo.getPipelineById(record.pipelineId);
    if (record === null || pipeline === null) {
      return {
        ok: false,
        message: "This chat is not known as a stage yet. Call again once; if this answer stays, end your message with the lines your instructions name for that case.",
      };
    }
    if (!handoffRepo.takesStageResult(threadId)) {
      return { ok: false, stage: record.stage, message: "This stage is already closed or was given to another agent. Nothing more to do: end here." };
    }
    const parsed = stageResultInputSchema.safeParse(form);
    const problems = parsed.success
      ? stageResultProblems(record.stage, parsed.data, pipeline, handoffRepo.readStageResult(threadId).refusals)
      : stageResultShapeProblems(parsed.error);
    if (!parsed.success || problems.length > 0) {
      handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: null, misshapen: !parsed.success });
      return {
        ok: false,
        stage: record.stage,
        message: "Not taken. Correct this and call again:\n" + problems.map((problem) => "- " + problem).join("\n"),
      };
    }
    handoffRepo.saveStageResult({ threadId, pipelineId: record.pipelineId, result: parsed.data });
    return { ok: true, stage: record.stage, message: stageResultAccepted(record.stage) };
  }

  async function handleThreadIdle(input: { threadId: string; lastAssistantText: string | null }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || (existing.status !== "running" && existing.status !== "failed")) {
      return;
    }
    pendingLateResultThreadIds.add(input.threadId);
    await enqueuePipelineOp(existing.pipelineId, async () => {
      try {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null) {
        return;
      }
      if (
        current.status !== "running" &&
        (
          current.status !== "failed" ||
          hasLaterRetryThread(handoffRepo.listStageThreads(current.pipelineId), current.stageKey)
        )
      ) {
        return;
      }
      const submitted = handoffRepo.readStageResult(input.threadId).result;
      const verdict = submitted === null
        ? extractStructuredHandoffVerdict(input.lastAssistantText, current.stage)
        : verdictOfStageResult(current.stage, submitted);
      const reportText = textBeforeHandoffStatus(input.lastAssistantText);
      const draftText =
        current.stage === "content_draft" ||
        current.stage === "content_revise" ||
        current.stage === "research_fanout"
          ? reportText
          : "";
      const preservesReportEvidence =
        current.stage === "wave_exec" ||
        current.stage === "fixer" ||
        current.stage === "recovery_architect";
      const summaryText =
        draftText !== ""
          ? current.stage === "research_fanout"
            ? boundResearchReport(draftText, RESEARCH_REPORT_STORED_CHARS)
            : draftText
          : preservesReportEvidence
            ? evidencePreservingReportSummary(reportText, verdict.summary)
            : verdict.summary;
      const stored = handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "completed",
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: summaryText,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        ownerStop: ownerStopOfVerdict(verdict),
        error: null,
      });
      // The run has moved on without this answer.
      if (stored?.status !== "completed") return;
      if (current.stage === "merge_judge" && verdict.stopReason !== null) {
        handoffRepo.updatePipelineState({
          pipelineId: existing.pipelineId,
          humanStopReason: verdict.stopReason,
          ownerNeed: verdict.ownerNeed,
        });
      }
      if (deps.autonomyLedgerRepo !== undefined) {
        const frictionEntries = submitted === null
          ? extractHandoffFrictionEntries(input.lastAssistantText)
          : submitted.friction ?? [];
        if (frictionEntries.length > 0) {
          const owningPipeline = handoffRepo.getPipelineById(existing.pipelineId);
          if (owningPipeline !== null) {
            try {
              deps.autonomyLedgerRepo.recordFrictionEntries({
                projectId: owningPipeline.projectId,
                runId: owningPipeline.runId,
                stageKey: current.stageKey,
                entries: frictionEntries,
              });
            } catch (error) {
              logger.warn("frictionLog", "Failed to persist HANDOFF_FRICTION entries", {
                pipelineId: existing.pipelineId,
                error: normalizeError(error),
              });
            }
          }
        }
      }
      publishPipelineUpdated(existing.pipelineId);
      await putReviewedFilesBackAfter(current);
      await planAndExecute(existing.pipelineId, {
        type: "thread.idle",
        threadId: input.threadId,
        lastAssistantText: input.lastAssistantText,
        ...(submitted === null ? {} : { verdict }),
      });
      } finally {
        pendingLateResultThreadIds.delete(input.threadId);
      }
    });
  }

  async function handleThreadFailed(input: { threadId: string; error: string | null }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await enqueuePipelineOp(existing.pipelineId, async () => {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null || current.status !== "running") {
        return;
      }
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Deferred failure handling because a late thread result is already queued", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "failed",
        error: input.error,
      });
      publishPipelineUpdated(existing.pipelineId);
      await putReviewedFilesBackAfter(current);
      const pipeline = handoffRepo.getPipelineById(existing.pipelineId);
      const infrastructureKind = classifyInfrastructureInterruption(input.error);
      if (pipeline === null) {
        return;
      }
      const event: HandoffPlannerEvent = infrastructureKind === null
        ? {
            type: "thread.failed",
            threadId: input.threadId,
            error: input.error,
          }
        : {
            type: "thread.infrastructure_interrupted",
            threadId: input.threadId,
            error: input.error,
            kind: infrastructureKind,
            hostConnected: pipeline.status !== "paused" && await resolveHostConnected(pipeline, infrastructureKind),
            now: nowFn(),
          };
      const work = await planOwedWork(pipeline.pipelineId, event);
      if (work === null) return;
      if (pendingLateResultThreadIds.has(input.threadId)) {
        logger.info("handleThreadFailed", "Suppressed retry spawn because a late thread result arrived before the retry started", {
          pipelineId: existing.pipelineId,
          threadId: input.threadId,
        });
        return;
      }
      try {
        await executeActions(work.pipeline, work.actions);
      } catch (error) {
        if (infrastructureKind === null) {
          throw error;
        }
        await preserveInfrastructureWaitAfterStartFailure(work.pipeline, current, infrastructureKind, error);
      }
    });
  }

  async function handleThreadArchived(input: { threadId: string }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await enqueuePipelineOp(existing.pipelineId, async () => {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null || current.status !== "running") {
        return;
      }
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "archived",
        error: "thread archived while running",
      });
      publishPipelineUpdated(existing.pipelineId);
      await putReviewedFilesBackAfter(current);
      await planAndExecute(existing.pipelineId, {
        type: "thread.archived",
        threadId: input.threadId,
      });
    });
  }

  function getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput {
    const parsed = handoffGetStatusInputSchema.parse(input);
    const pipeline = handoffRepo.getPipelineByRunId(parsed.runId);
    return {
      pipeline,
      stageThreads: pipeline === null ? [] : handoffRepo.listStageThreads(pipeline.pipelineId),
      ...(pipeline === null ? {} : { previewDirective: buildHandoffPreviewDirective(pipeline.runId) }),
    };
  }

  function getSidebarThreadStatuses(
    input: HandoffSidebarThreadStatusesCallInput,
  ): HandoffSidebarThreadStatusesOutput {
    const parsed = handoffSidebarThreadStatusesInputSchema.parse(input);
    return handoffRepo.getSidebarBadgesByThreadIds(parsed.keys);
  }

  function listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput {
    const parsed = handoffListPipelinesInputSchema.parse(input ?? {});
    return handoffRepo.listPipelines({
      ...(parsed.projectId === undefined ? {} : { projectId: parsed.projectId }),
      ...(parsed.status === undefined ? {} : { status: parsed.status }),
      limit: parsed.limit,
    });
  }

  function listRunNotes({ projectId, limit }: { projectId?: string; limit: number }): RunNote[] {
    // The repository orders by start, so a limit there would drop a run that started early and finished last.
    const finished = (["completed", "failed"] as const)
      .flatMap(status => handoffRepo.listPipelines({
        ...(projectId === undefined ? {} : { projectId }), status, limit: Number.MAX_SAFE_INTEGER,
      }))
      .sort(byFinishDesc)
      .slice(0, limit);
    return collectRunNotes(finished.map((pipeline) => ({
      pipeline,
      forms: [...formsOf(handoffRepo.listStageThreads(pipeline.pipelineId).filter(({ stage }) => stage === "review_fanout")).values()],
    })));
  }

  /** What the last 20 finished runs noted on these files. A start never fails for it. */
  function earlierNotesOn(projectId: string, ownsPaths: readonly string[]): string[] {
    try {
      const text = describeNotesOnFiles(notesOnFiles(listRunNotes({ projectId, limit: 20 }), ownsPaths));
      return text === null ? [] : [text];
    } catch (error) {
      logger.warn("startPipeline", "Notes of earlier reviews were not read", { projectId, error: normalizeError(error) });
      return [];
    }
  }

  async function pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput> {
    const parsed = handoffPauseOrResumeInputSchema.parse(input);
    if (parsed.action === "continue") return continuePipeline({ runId: parsed.runId });
    const initialPipeline = handoffRepo.getPipelineByRunId(parsed.runId);
    if (initialPipeline === null) {
      return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
    }
    return enqueuePipelineOp(initialPipeline.pipelineId, async () => {
      const pipeline = handoffRepo.getPipelineById(initialPipeline.pipelineId);
      if (pipeline === null) {
        return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
      }
      if (parsed.action === "pause") {
        if (pipeline.status === "paused") {
          return { ok: true, reasonCode: "already_paused", pipeline };
        }
        if (pipeline.status !== "running") {
          return { ok: false, reasonCode: "pipeline_not_running", pipeline };
        }
        const updated = handoffRepo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          status: "paused",
        });
        publishPipelineUpdated(pipeline.pipelineId);
        if (updated !== null) {
          await executeNotifyParent(updated, {
            type: "notify_parent",
            level: "info",
            title: "Autonomous handoff paused",
            body: "Run " + updated.runId + " — paused by operator; resume it explicitly when ready.",
          });
        }
        return { ok: true, reasonCode: "paused", pipeline: updated };
      }
      if (parsed.action === "resume") {
        if (pipeline.status === "running") {
          return { ok: true, reasonCode: "already_running", pipeline };
        }
        if (pipeline.status !== "paused") {
          return { ok: false, reasonCode: "pipeline_not_paused", pipeline };
        }
        handoffRepo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          status: "running",
        });
        publishPipelineUpdated(pipeline.pipelineId);
        await planAndExecute(pipeline.pipelineId, { type: "manual.resume" });
        return {
          ok: true,
          reasonCode: "resumed",
          pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
        };
      }
      if (parsed.action === "retry") {
        if (pipeline.status !== "failed") {
          return { ok: false, reasonCode: "pipeline_not_failed", pipeline };
        }
        const work = await planOwedWork(pipeline.pipelineId, { type: "manual.retry" });
        if (work === null || (!work.servedStored && work.actions.length === 0)) {
          return { ok: false, reasonCode: "retry_not_available", pipeline };
        }
        await executeActions(work.pipeline, work.actions);
        return {
          ok: true,
          reasonCode: "retried",
          pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
        };
      }
      if (pipeline.status !== "awaiting_human") {
        return { ok: false, reasonCode: "pipeline_not_awaiting_human", pipeline };
      }
      const refusal = await refuseUncheckedEdits(pipeline);
      if (refusal !== null) return refusal;
      if (await goOnWithoutStoppedChecks(pipeline)) {
        return { ok: true, reasonCode: "advanced", pipeline: handoffRepo.getPipelineById(pipeline.pipelineId) };
      }
      if (pipeline.humanStopReason !== "infrastructure_offline") handoffRepo.settleOwnerStops(pipeline.pipelineId);
      const work = await planOwedWork(pipeline.pipelineId, { type: "manual.advance" });
      if (work === null || work.actions.length === 0) {
        return {
          ok: false, reasonCode: "advance_not_available", pipeline,
          ...(pipeline.humanStopReason === "infrastructure_offline"
            ? { message: "The machine did not finish the work of this stage. Continue the run to repeat it." }
            : {}),
        };
      }
      await executeActions(work.pipeline, work.actions);
      return {
        ok: true,
        reasonCode: "advanced",
        pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
      };
    });
  }

  async function sweepNoticeOutbox(signal?: AbortSignal): Promise<void> {
    // Snapshot every undelivered notice before any attempt. A fixed first page would let
    // 100 permanently unreachable parents starve later notices until their 48 h horizon.
    const pending: ReturnType<typeof handoffRepo.listUndeliveredNoticeOutbox> = [];
    const outboxPageSize = 100;
    while (signal?.aborted !== true) {
      const page = handoffRepo.listUndeliveredNoticeOutbox({ limit: outboxPageSize, offset: pending.length });
      pending.push(...page);
      if (page.length < outboxPageSize) break;
    }
    for (const notice of pending) {
      if (signal?.aborted === true) {
        return;
      }
      const now = nowFn();
      const ageMs = now - notice.firstAttemptAt;
      const stopReason = ageMs > NOTICE_OUTBOX_MAX_AGE_MS ? "48h retry horizon expired" : null;
      if (stopReason !== null) {
        const terminalError = HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX + " " + stopReason;
        if (notice.deliveryError?.startsWith(HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX) !== true) {
          handoffRepo.markNoticeOutboxStopped({ outboxId: notice.outboxId, error: terminalError });
          logger.error("notifyOutbox", "Stopped retrying an undeliverable mandatory parent notice", {
            pipelineId: notice.pipelineId,
            eventKey: notice.eventKey,
            attempts: notice.attempts,
            ageMs,
            title: notice.title,
            error: terminalError,
          });
        }
        continue;
      }
      if (notice.deliveryError?.startsWith(HANDOFF_NOTICE_OUTBOX_STOPPED_PREFIX) === true) {
        continue;
      }
      const lastAttemptAt = notice.lastAttemptAt ?? notice.firstAttemptAt;
      const retryBackoffMs = noticeOutboxRetryBackoffMs(notice.attempts);
      if (now - lastAttemptAt < retryBackoffMs) {
        continue;
      }
      try {
        const result = await coreBridgeService.notifyThread({
          threadId: notice.parentThreadId,
          title: notice.title,
          body: notice.body,
          level: notice.level,
        });
        const delivered = result?.delivered !== false;
        handoffRepo.recordNoticeOutboxAttempt({
          outboxId: notice.outboxId,
          delivered,
          ...(delivered ? {} : { error: "sendSystemNotice reported delivered:false" }),
        });
      } catch (error) {
        handoffRepo.recordNoticeOutboxAttempt({
          outboxId: notice.outboxId,
          delivered: false,
          error: normalizeError(error),
        });
      }
    }
  }

  async function continuePipeline(input: { runId: string }): Promise<HandoffPauseOrResumeOutput> {
    const runId = input.runId.trim();
    const initialPipeline = runId === "" ? null : handoffRepo.getPipelineByRunId(runId);
    if (initialPipeline === null) {
      return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
    }
    return enqueuePipelineOp(initialPipeline.pipelineId, async () => {
      const pipeline = handoffRepo.getPipelineById(initialPipeline.pipelineId);
      if (pipeline === null) {
        return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
      }
      if (pipeline.status !== "awaiting_human") {
        return { ok: false, reasonCode: "pipeline_not_awaiting_human", pipeline };
      }
      const stoppedChecks = stoppedChecksOf(pipeline);
      if (stoppedChecks !== undefined) {
        // The machine was repaired, the code was never at fault: the next sweep repeats the checks.
        const stageKey = logicalStageKeyOf(stoppedChecks.stageKey);
        const repeated = handoffRepo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          status: "running",
          humanStopReason: null,
          ownerNeed: null,
          infrastructureWaits: {
            [stageKey]: { stageKey, stage: "stage0_verify", kind: "host_offline", startedAt: nowFn() },
          },
          error: null,
        });
        publishPipelineUpdated(pipeline.pipelineId);
        return { ok: true, reasonCode: "continued", pipeline: repeated ?? pipeline };
      }
      const stopped = stoppedWork(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId));
      const openItems = collectContinueOpenItems(pipeline, stopped);
      handoffRepo.settleOwnerStops(pipeline.pipelineId);
      const continued = await startClosingRoundAndSpawnFixer(
        pipeline,
        openItems,
        collectContinueOrigin(pipeline, stopped),
      );
      return {
        ok: true,
        reasonCode: "continued",
        pipeline: continued,
      };
    });
  }

  function isSyntheticHostThreadId(threadId: string): boolean {
    return threadId.startsWith("host-stage0:") || threadId.startsWith("content-ai-detect:");
  }

  function latestContentDraftTextFromRecords(stageThreads: readonly HandoffStageThreadRecord[]): string {
    const draft = [...stageThreads].reverse().find((record) =>
      (record.stage === "content_draft" || record.stage === "content_revise") &&
      record.summary !== null &&
      record.summary.trim() !== ""
    );
    return draft?.summary ?? "";
  }

  async function rerunOrphanedSyntheticHostWork(
    pipeline: HandoffPipelineRecord,
    stageThreads: readonly HandoffStageThreadRecord[],
  ): Promise<boolean> {
    const orphaned = stageThreads.find((record) =>
      record.role === "host" &&
      record.status === "running" &&
      isSyntheticHostThreadId(record.threadId) &&
      !activeSyntheticHostThreadIds.has(record.threadId)
    );
    if (orphaned === undefined) {
      return false;
    }
    if (orphaned.stage === "stage0_verify") {
      logger.warn("reconcileRunningPipelines", "Rerunning orphaned Stage-0 host work interrupted before completion", {
        pipelineId: pipeline.pipelineId,
        stageKey: orphaned.stageKey,
      });
      await executeRunHostStage0(pipeline, {
        type: "run_host_stage0",
        stageKey: orphaned.stageKey,
        waveIndex: orphaned.waveIndex ?? pipeline.currentWaveIndex,
        round: pipeline.fixRound,
      });
      return true;
    }
    if (orphaned.stage === "content_ai_detect") {
      logger.warn("reconcileRunningPipelines", "Rerunning orphaned content AI-detection host work interrupted before completion", {
        pipelineId: pipeline.pipelineId,
        stageKey: orphaned.stageKey,
      });
      await executeRunContentAiDetect(pipeline, {
        type: "run_content_ai_detect",
        stageKey: orphaned.stageKey,
        draftText: latestContentDraftTextFromRecords(stageThreads),
      });
      return true;
    }
    return false;
  }

  type PendingSpawnPlan = Extract<HandoffPlannerAction, { type: "spawn_threads" }>["threads"][number];

  function pendingSpawnPlanFrom(spec: unknown): PendingSpawnPlan | null {
    if (spec === null || typeof spec !== "object") {
      return null;
    }
    const thread = (spec as { thread?: unknown }).thread;
    if (thread === null || typeof thread !== "object") {
      return null;
    }
    const candidate = thread as Record<string, unknown>;
    const roles: readonly string[] = ["pm-readonly", "research-readonly", "docs-writer", "code-worker", "critic"];
    if (
      typeof candidate.stageKey !== "string" ||
      typeof candidate.threadKey !== "string" ||
      typeof candidate.role !== "string" ||
      !roles.includes(candidate.role) ||
      typeof candidate.modelRole !== "string" ||
      typeof candidate.title !== "string" ||
      typeof candidate.prompt !== "string"
    ) {
      return null;
    }
    return {
      stageKey: candidate.stageKey,
      threadKey: candidate.threadKey,
      role: candidate.role as PendingSpawnPlan["role"],
      modelRole: candidate.modelRole,
      title: candidate.title,
      prompt: candidate.prompt,
      waveIndex: typeof candidate.waveIndex === "number" ? candidate.waveIndex : null,
      nodeId: typeof candidate.nodeId === "string" ? candidate.nodeId : null,
    };
  }

  /**
   * Spawn intents journaled by executeSpawnThreads whose stage record was never written
   * (spawnRoleThread threw, or the process died in between). Stale intents of another stage,
   * or intents whose stage key already ran again, are dropped. Intents for a stage key in an
   * infrastructure wait stay with the wait: the wait check restarts that key itself.
   */
  function replayablePendingSpawns(
    pipeline: HandoffPipelineRecord,
  ): Array<{ stage: HandoffPipelineRecord["stage"]; plan: PendingSpawnPlan }> {
    const pending = handoffRepo.listPendingSpawns(pipeline.pipelineId);
    if (pending.length === 0) {
      return [];
    }
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const waits = pipeline.infrastructureWaits ?? {};
    const replayable: Array<{ stage: HandoffPipelineRecord["stage"]; plan: PendingSpawnPlan }> = [];
    for (const entry of pending) {
      const plan = pendingSpawnPlanFrom(entry.spec);
      const record = stageThreads.find((candidate) => candidate.stageKey === entry.stageKey);
      const superseded =
        plan === null ||
        entry.stage !== pipeline.stage ||
        (record !== undefined && (record.status === "running" || record.updatedAt > entry.createdAt));
      if (superseded) {
        handoffRepo.clearPendingSpawn(pipeline.pipelineId, entry.stageKey);
        continue;
      }
      if (waits[logicalStageKeyOf(entry.stageKey)] !== undefined || waits[entry.stageKey] !== undefined) {
        continue;
      }
      replayable.push({ stage: entry.stage, plan });
    }
    return replayable;
  }

  /** Replays journaled spawn intents. Returns the number of threads started; throws on spawn failure. */
  async function replayPendingSpawns(pipeline: HandoffPipelineRecord): Promise<number> {
    if (pipeline.status !== "running") {
      return 0;
    }
    const replayable = replayablePendingSpawns(pipeline);
    if (replayable.length === 0) {
      return 0;
    }
    logger.warn("spawnRecovery", "Replaying journaled spawn intents whose stage record was never written", {
      pipelineId: pipeline.pipelineId,
      stage: pipeline.stage,
      stageKeys: replayable.map((entry) => entry.plan.stageKey),
    });
    await executeSpawnThreads(pipeline, {
      type: "spawn_threads",
      stage: pipeline.stage,
      threads: replayable.map((entry) => entry.plan),
    });
    return replayable.length;
  }

  interface OwedWork {
    pipeline: HandoffPipelineRecord;
    actions: HandoffPlannerAction[];
    /** True when a stored retry or infrastructure wait answered the event, even if it is still pending. */
    servedStored: boolean;
    replayed: number;
  }

  /**
   * manual.retry of a run that failed while it still owed an agent: back to the stage it stopped
   * at, with a fresh attempt budget and a fresh wait clock. Null when nothing is stored.
   */
  function reopenFailedRun(pipeline: HandoffPipelineRecord): HandoffPipelineRecord | null {
    const stage = pipeline.failedStage ?? null;
    if (stage === null) {
      return null;
    }
    const waits = Object.entries(pipeline.infrastructureWaits ?? {}).filter(([, wait]) => wait.stage === stage);
    const owesSpawn = handoffRepo.listPendingSpawns(pipeline.pipelineId).some((entry) => entry.stage === stage);
    if (!owesSpawn && waits.length === 0) {
      return null;
    }
    handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
    const reopened = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      stage,
      status: "running",
      infrastructureWaits: Object.fromEntries(waits.map(([key, wait]) => [key, { ...wait, startedAt: nowFn() }])),
      error: null,
      completedAt: null,
    });
    publishPipelineUpdated(pipeline.pipelineId);
    return reopened;
  }

  /**
   * The only way from an entry point to the planner. Before anything is planned from stage
   * records it checks the run status, the current stage, the stored infrastructure wait and the
   * stored spawn intent, so no entry point can start an agent over one the run still owes.
   *
   * Entry points:
   * - pipeline.started (startPipeline)
   * - thread idle (handleThreadIdle)
   * - thread failed, including infrastructure interruption (handleThreadFailed)
   * - thread archived (handleThreadArchived)
   * - reconcile sweep: replan of a run with no running work, and wave top-up
   * - infrastructure wait end (the sweep, resume or retry while a wait is stored)
   * - host work finished (stage0.completed, content_ai_detect.completed)
   * - pause/resume: resume, retry, advance
   * - continue and delivery repair (startClosingRoundAndSpawnFixer)
   *
   * Returns null when the run cannot act on this event. The caller executes the actions.
   */
  async function planOwedWork(
    pipelineId: string,
    requested: HandoffPlannerEvent,
    signal?: AbortSignal,
  ): Promise<OwedWork | null> {
    let pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null) return null;
    let event = requested;
    let servedStored = false;
    let replayed = 0;
    const stored = (current: HandoffPipelineRecord): OwedWork =>
      ({ pipeline: current, actions: [], servedStored: true, replayed });

    if (event.type === "manual.retry") {
      if (pipeline.status !== "failed") return null;
      const reopened = reopenFailedRun(pipeline);
      if (reopened !== null) {
        pipeline = reopened;
        event = { type: "manual.resume" };
        servedStored = true;
      }
    } else if (
      isTerminalPipeline(pipeline) ||
      (pipeline.status === "paused" && event.type !== "thread.infrastructure_interrupted") ||
      (event.type === "stage0.completed" && pipeline.stage !== "stage0_verify") ||
      (event.type === "content_ai_detect.completed" && pipeline.stage !== "content_ai_detect")
    ) {
      return null;
    } else if (event.type === "manual.advance") {
      if (pipeline.status !== "awaiting_human" || pipeline.humanStopReason === "infrastructure_offline") {
        return null;
      }
      // The stop the owner advances from already replaced any earlier spawn intent or host wait.
      handoffRepo.clearPendingSpawn(pipelineId);
      if (Object.keys(pipeline.infrastructureWaits ?? {}).length > 0) {
        pipeline = handoffRepo.updatePipelineState({
          pipelineId,
          infrastructureWaits: {},
        }) ?? pipeline;
        publishPipelineUpdated(pipelineId);
      }
    }

    // A wait belongs to the stage it interrupted. Once the run left that stage, restarting its
    // agent would run old work over the current one, and keeping it would hold the current result.
    const waits = Object.entries(pipeline.infrastructureWaits ?? {});
    const currentWaits = waits.filter(([, wait]) => wait.stage === pipeline?.stage);
    if ((pipeline.status === "running" || pipeline.status === "paused") && currentWaits.length < waits.length) {
      pipeline = handoffRepo.updatePipelineState({
        pipelineId,
        infrastructureWaits: Object.fromEntries(currentWaits),
      }) ?? pipeline;
      publishPipelineUpdated(pipelineId);
    }

    if (pipeline.status === "running" && event.type !== "thread.infrastructure_interrupted") {
      if (Object.keys(pipeline.infrastructureWaits ?? {}).length > 0) {
        // Only the wait check may start agents. Thread results still reach the planner,
        // which holds the group and reports owner-only findings.
        if (event.type === "manual.resume") {
          await processInfrastructureWaits(pipeline, signal);
          return stored(pipeline);
        }
      } else if (replayablePendingSpawns(pipeline).length > 0) {
        // An owner boundary takes priority over filling a partial fanout.
        const ownerStop = event.type === "thread.idle" &&
          planNextHandoffTransition(pipeline, handoffRepo.listStageThreads(pipelineId), event)
            .some(action => action.type === "mark_status" &&
              (action.humanStopReason === "owner_input" || action.humanStopReason === "no_go"));
        if (!ownerStop) {
          // Never plan against an old failed row while its replacement is still journaled.
          replayed = await replayJournaledSpawnsWithBackoff(pipeline);
          if (replayed === 0) return stored(pipeline);
          servedStored = true;
          pipeline = handoffRepo.getPipelineById(pipelineId) ?? pipeline;
          // Host-completion transitions inspect only the host stage record and would otherwise
          // advance past the just-replayed agent.
          if (event.type === "stage0.completed" || event.type === "content_ai_detect.completed") {
            return stored(pipeline);
          }
        }
      }
    }

    let actions = await planActionsForPipeline(pipeline, event);
    // An interruption past its limit ends like any thread and may leave the stage, which would
    // drop another agent's journaled retry. Start the owed agent first, then plan again.
    if (event.type === "thread.infrastructure_interrupted" && pipeline.status === "running") {
      const stage = pipeline.stage;
      const leavesStage = actions.some(action =>
        (action.type === "spawn_threads" && action.stage !== stage) ||
        (action.type === "mark_status" && action.stage !== undefined && action.stage !== stage));
      if (leavesStage && replayablePendingSpawns(pipeline).length > 0) {
        replayed = await replayJournaledSpawnsWithBackoff(pipeline);
        if (replayed === 0) return stored(pipeline);
        servedStored = true;
        pipeline = handoffRepo.getPipelineById(pipelineId) ?? pipeline;
        actions = await planActionsForPipeline(pipeline, event);
      }
    }

    return { pipeline, actions, servedStored, replayed };
  }

  function spawnRecoveryIsDue(
    state: { attempts: number; lastAttemptAt: number | null } | null,
    now: number,
  ): boolean {
    if (state === null || state.lastAttemptAt === null) {
      return true;
    }
    return now - state.lastAttemptAt >= spawnRecoveryRetryBackoffMs(state.attempts);
  }

  async function failPipelineAfterSpawnRecoveryExhausted(
    pipeline: HandoffPipelineRecord,
    attempts: number,
    lastError: string,
  ): Promise<void> {
    const message = "spawn_recovery_exhausted: stage " + pipeline.stage +
      " had no running thread or pending host work; " + String(attempts) +
      " bounded replan/respawn attempts failed. Last error: " + lastError;
    await executeActions(pipeline, [
      {
        type: "mark_status",
        stage: "failed",
        status: "failed",
        error: message,
      },
      {
        type: "notify_parent",
        level: "error",
        title: "Autonomous handoff failed",
        body: message,
      },
    ]);
  }

  async function replayJournaledSpawnsWithBackoff(pipeline: HandoffPipelineRecord): Promise<number> {
    const prior = handoffRepo.getSpawnRecoveryState(pipeline.pipelineId, pipeline.stage);
    if (!spawnRecoveryIsDue(prior, nowFn())) {
      return 0;
    }
    try {
      const replayed = await replayPendingSpawns(pipeline);
      handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
      return replayed;
    } catch (error) {
      const normalized = normalizeError(error);
      const latest = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
      if (latest.status !== "running") {
        return 0;
      }
      const state = handoffRepo.recordSpawnRecoveryFailure({
        pipelineId: pipeline.pipelineId,
        stage: latest.stage,
        error: normalized,
      });
      if (state.attempts >= SPAWN_RECOVERY_MAX_ATTEMPTS) {
        await failPipelineAfterSpawnRecoveryExhausted(latest, state.attempts, normalized);
        return 0;
      }
      logger.warn("spawnRecovery", "Replay of a journaled spawn intent failed; bounded retry is scheduled", {
        pipelineId: pipeline.pipelineId,
        stage: latest.stage,
        attempts: state.attempts,
        nextRetryBackoffMs: spawnRecoveryRetryBackoffMs(state.attempts),
        error: normalized,
      });
      return 0;
    }
  }

  async function recoverPipelineWithNoRunningWork(
    pipeline: HandoffPipelineRecord,
  ): Promise<number> {
    const prior = handoffRepo.getSpawnRecoveryState(pipeline.pipelineId, pipeline.stage);
    const now = nowFn();
    if (!spawnRecoveryIsDue(prior, now)) {
      return 0;
    }
    try {
      const work = await planOwedWork(pipeline.pipelineId, { type: "manual.resume" });
      if (work === null) {
        return 0;
      }
      const { actions } = work;
      if (actions.length === 0) {
        throw new Error("planner produced no recovery action for a running pipeline with no running work");
      }
      await executeActions(work.pipeline, actions);
      const refreshed = handoffRepo.getPipelineById(pipeline.pipelineId);
      if (refreshed !== null) {
        const refreshedThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
        const hasRunningWork = refreshedThreads.some((record) => record.status === "running");
        const stillMissing =
          refreshed.status === "running" &&
          refreshed.stage === pipeline.stage &&
          !hasRunningWork &&
          Object.keys(refreshed.infrastructureWaits ?? {}).length === 0;
        if (stillMissing) {
          throw new Error("replanning produced no running thread, host action, infrastructure wait, or stage transition");
        }
      }
      handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
      const plannedThreadCount = actions.reduce((count, action) =>
        action.type === "spawn_threads" ? count + action.threads.length : count, 0);
      return Math.max(1, plannedThreadCount);
    } catch (error) {
      const normalized = normalizeError(error);
      const failurePipeline = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
      if (failurePipeline.status !== "running") {
        return 0;
      }
      const state = handoffRepo.recordSpawnRecoveryFailure({
        pipelineId: pipeline.pipelineId,
        stage: failurePipeline.stage,
        error: normalized,
      });
      if (state.attempts >= SPAWN_RECOVERY_MAX_ATTEMPTS) {
        await failPipelineAfterSpawnRecoveryExhausted(failurePipeline, state.attempts, normalized);
        return 0;
      }
      logger.warn("spawnRecovery", "Running pipeline had no running work; bounded replan attempt failed", {
        pipelineId: pipeline.pipelineId,
        stage: failurePipeline.stage,
        attempts: state.attempts,
        nextRetryBackoffMs: spawnRecoveryRetryBackoffMs(state.attempts),
        error: normalized,
      });
      return 0;
    }
  }

  function logicalStageKeyOf(stageKey: string): string {
    return stageKey.replace(/:retry\d+$/, "");
  }

  function stageThreadForLogicalKey(
    stageThreads: readonly HandoffStageThreadRecord[],
    logicalStageKey: string,
  ): HandoffStageThreadRecord | null {
    const baseKey = logicalStageKeyOf(logicalStageKey);
    let matched: HandoffStageThreadRecord | null = null;
    for (const record of stageThreads) {
      if (record.stageKey === baseKey || record.stageKey.startsWith(baseKey + ":retry")) {
        matched = record;
      }
    }
    return matched;
  }

  function restoreInfrastructureWaitsAfterFailedRestart(
    pipeline: HandoffPipelineRecord,
    priorWaits: HandoffPipelineRecord["infrastructureWaits"],
  ): void {
    const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    if (latestPipeline === null || latestPipeline.status !== "running") {
      return;
    }
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    const restoredWaits = { ...(latestPipeline.infrastructureWaits ?? {}) };
    for (const [stageKey, wait] of Object.entries(priorWaits ?? {})) {
      const record = stageThreadForLogicalKey(stageThreads, stageKey);
      // Restore only a wait whose restart never took effect. If the restarted work already
      // ran (a later record, e.g. a passing Stage-0) or the run left the waiting stage, the
      // failure belongs to a follow-up action, which the spawn journal replays instead.
      const restartTookEffect =
        record !== null &&
        (
          record.status === "running" ||
          (
            record.updatedAt > wait.startedAt &&
            record.completedAt !== null &&
            record.error?.startsWith(STAGE0_INFRASTRUCTURE_WAIT_PREFIX) !== true &&
            classifyInfrastructureInterruption(record.error) === null
          )
        );
      const leftWaitingStage =
        latestPipeline.stage !== pipeline.stage ||
        (wait.stage === "stage0_verify" && latestPipeline.stage !== "stage0_verify");
      if (!restartTookEffect && !leftWaitingStage) {
        restoredWaits[stageKey] = wait;
      }
    }
    handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      infrastructureWaits: restoredWaits,
    });
  }

  async function preserveInfrastructureWaitAfterStartFailure(
    pipeline: HandoffPipelineRecord,
    record: HandoffStageThreadRecord,
    kind: HandoffInfrastructureInterruptionKind,
    error: unknown,
  ): Promise<void> {
    const normalized = normalizeError(error);
    const logicalStageKey = logicalStageKeyOf(record.stageKey);
    const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    // Past the interruption limit the failed start belongs to the ordinary transition (retry or
    // fixer). Its journaled intent is what the run owes; a wait would restart the old agent.
    const replacementFailed = (latestPipeline?.infrastructureInterruptionCounts?.[logicalStageKey] ?? 0) <=
      MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY;
    if (replacementFailed && latestPipeline !== null && latestPipeline.status === "running") {
      const latestRecord = stageThreadForLogicalKey(
        handoffRepo.listStageThreads(pipeline.pipelineId),
        logicalStageKey,
      );
      if (latestRecord === null || latestRecord.status !== "running") {
        handoffRepo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          infrastructureWaits: {
            ...(latestPipeline.infrastructureWaits ?? {}),
            [logicalStageKey]: latestPipeline.infrastructureWaits?.[logicalStageKey] ?? {
              stageKey: logicalStageKey,
              stage: record.stage,
              kind,
              startedAt: nowFn(),
            },
          },
          error: null,
        });
      }
    }
    const failed = handoffRepo.getPipelineById(pipeline.pipelineId) ?? pipeline;
    const state = handoffRepo.recordSpawnRecoveryFailure({
      pipelineId: pipeline.pipelineId,
      stage: failed.stage,
      error: normalized,
    });
    if (state.attempts >= SPAWN_RECOVERY_MAX_ATTEMPTS) {
      await failPipelineAfterSpawnRecoveryExhausted(failed, state.attempts, normalized);
      return;
    }
    logger.warn("spawnRecovery", "Infrastructure replacement start failed; bounded retry is scheduled", {
      pipelineId: pipeline.pipelineId,
      stage: failed.stage,
      stageKey: logicalStageKey,
      attempts: state.attempts,
      nextRetryBackoffMs: spawnRecoveryRetryBackoffMs(state.attempts),
      error: normalized,
    });
  }

  async function processInfrastructureWaits(
    pipeline: HandoffPipelineRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const waits = Object.values(pipeline.infrastructureWaits ?? {});
    if (waits.length === 0) {
      return false;
    }
    const existingRecoveryState = handoffRepo.getSpawnRecoveryState(pipeline.pipelineId, pipeline.stage);
    if (existingRecoveryState !== null && !spawnRecoveryIsDue(existingRecoveryState, nowFn())) {
      return true;
    }
    const hostStages = handoffRepo.listStageThreads(pipeline.pipelineId).filter((record) => record.role === "host");
    if (waits.every((wait) => !hostCheckIsDue(
      wait, hostStages.find((record) => record.stageKey === wait.stageKey)?.completedAt ?? null, nowFn(),
    ))) {
      return true;
    }
    const conservativeKind: HandoffInfrastructureInterruptionKind = waits.some((wait) => wait.kind === "host_offline")
      ? "host_offline"
      : waits.some((wait) => wait.kind === "host_daemon_disconnected")
        ? "host_daemon_disconnected"
        : "bb_server_restart";
    const hostConnected = waits.every((wait) => wait.stage === "stage0_verify")
      ? true
      : await resolveHostConnected(
        pipeline,
        conservativeKind,
        signal,
        Math.min(...waits.map((wait) => wait.startedAt)),
      );
    const actions = await planActionsForPipeline(pipeline, {
      type: "infrastructure.wait_check",
      hostConnected,
      now: nowFn(),
    });
    if (actions.length > 0) {
      const hasRestartAction = actions.some((action) => action.type === "spawn_threads" || action.type === "run_host_stage0");
      try {
        await executeActions(pipeline, actions);
        if (handoffRepo.getSpawnRecoveryState(pipeline.pipelineId, pipeline.stage) !== null) {
          handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
        }
      } catch (error) {
        const normalized = normalizeError(error);
        if (hasRestartAction) {
          restoreInfrastructureWaitsAfterFailedRestart(pipeline, pipeline.infrastructureWaits);
        }
        const state = handoffRepo.recordSpawnRecoveryFailure({
          pipelineId: pipeline.pipelineId,
          stage: pipeline.stage,
          error: normalized,
        });
        if (state.attempts >= SPAWN_RECOVERY_MAX_ATTEMPTS) {
          await failPipelineAfterSpawnRecoveryExhausted(pipeline, state.attempts, normalized);
          return true;
        }
        logger.warn("spawnRecovery", "Infrastructure replacement start failed; bounded retry is scheduled", {
          pipelineId: pipeline.pipelineId,
          stage: pipeline.stage,
          attempts: state.attempts,
          nextRetryBackoffMs: spawnRecoveryRetryBackoffMs(state.attempts),
          error: normalized,
        });
      }
    }
    return true;
  }

  async function reconcileRunningPipelines(
    signal?: AbortSignal,
  ): Promise<{ checkedPipelines: number; reconciledThreads: number }> {
    await sweepNoticeOutbox(signal);
    const inspectThreadCompletion = coreBridgeService.inspectThreadCompletion;
    // Snapshot before processing. A completed run would otherwise shift the next page.
    const runningPipelines: HandoffPipelineRecord[] = [];
    const pageSize = 50;
    while (!signal?.aborted) {
      const page = handoffRepo.listPipelines({ status: "running", limit: pageSize, offset: runningPipelines.length });
      runningPipelines.push(...page);
      if (page.length < pageSize) break;
    }
    let reconciledThreads = 0;
    const isAborted = (): boolean => signal?.aborted === true;
    const recoverCompletion = async (
      pipeline: HandoffPipelineRecord,
      stageThread: HandoffStageThreadRecord,
      snap: ThreadCompletionSnapshot,
      respectIdleGrace: boolean,
    ): Promise<boolean> => {
      if (snap.state === "idle") {
        const hasOutput = typeof snap.output === "string" && snap.output.trim() !== "";
        const ageMs = nowFn() - stageThread.createdAt;
        if (respectIdleGrace && !hasOutput && ageMs < 30_000) {
          return false;
        }
        logger.info("reconcileRunningPipelines", "Recovered missed thread.idle completion", {
          runId: pipeline.runId,
          stage: stageThread.stage,
          stageKey: stageThread.stageKey,
          threadId: stageThread.threadId,
        });
        await handleThreadIdle({
          threadId: stageThread.threadId,
          lastAssistantText: snap.output,
        });
        return true;
      }
      if (snap.state === "failed") {
        logger.warn("reconcileRunningPipelines", "Recovered missed thread.failed completion", {
          runId: pipeline.runId,
          stage: stageThread.stage,
          threadId: stageThread.threadId,
        });
        await handleThreadFailed({
          threadId: stageThread.threadId,
          error: snap.error,
        });
        return true;
      }
      if (snap.state === "archived") {
        logger.warn("reconcileRunningPipelines", "Recovered missed thread.archived completion", {
          runId: pipeline.runId,
          stage: stageThread.stage,
          threadId: stageThread.threadId,
        });
        await handleThreadArchived({
          threadId: stageThread.threadId,
        });
        return true;
      }
      return false;
    };
    for (const pipeline of runningPipelines) {
      if (isAborted()) {
        break;
      }
      const runningStages = handoffRepo
        .listStageThreads(pipeline.pipelineId)
        .filter((st) => st.status === "running");
      for (const stageThread of runningStages) {
        if (isAborted()) {
          break;
        }
        if (
          inspectThreadCompletion === undefined ||
          (stageThread.role === "host" && isSyntheticHostThreadId(stageThread.threadId))
        ) {
          continue;
        }
        try {
          const snap = await inspectThreadCompletion({
            threadId: stageThread.threadId,
            ...(signal === undefined ? {} : { signal }),
          });
          if (await recoverCompletion(pipeline, stageThread, snap, true)) {
            reconciledThreads += 1;
            continue;
          }
          if (!isStallCandidateState(snap.state)) {
            continue;
          }
          const observedAt = nowFn();
          const stall = evaluateStageThreadStall(snap, stageThread, observedAt, deps.staleThreadTimeoutMs);
          if (snap.state !== "stopping" && (stall === null || !stall.stalled)) {
            continue;
          }
          const inactiveMs = stall?.inactiveMs ?? Math.max(0, observedAt - stageThread.createdAt);
          logger.warn("reconcileRunningPipelines", "Detected silent hung stage thread past stale timeout", {
            runId: pipeline.runId,
            stage: stageThread.stage,
            stageKey: stageThread.stageKey,
            threadId: stageThread.threadId,
            inactiveMs,
            staleLimitMs: stall?.limitMs ?? null,
            activityBasis: stall?.activityBasis ?? "stopping-retry",
          });
          const stoppedSnap = await inspectThreadCompletion({
            threadId: stageThread.threadId,
            stopIfActive: true,
            ...(snap.state === "stopping" || stall === null
              ? {}
              : { stopIfLastActivityAtOrBeforeMs: observedAt - stall.limitMs }),
            ...(signal === undefined ? {} : { signal }),
          });
          if (stoppedSnap.state === "failed" || stoppedSnap.state === "archived") {
            if (await recoverCompletion(pipeline, stageThread, stoppedSnap, false)) {
              reconciledThreads += 1;
            }
            continue;
          }
          const stoppedHasOutput =
            typeof stoppedSnap.output === "string" && stoppedSnap.output.trim() !== "";
          if (stoppedSnap.state === "idle" && stoppedHasOutput) {
            if (await recoverCompletion(pipeline, stageThread, stoppedSnap, false)) {
              reconciledThreads += 1;
            }
            continue;
          }
          if (stoppedSnap.stopConfirmed === true) {
            await handleThreadFailed({
              threadId: stageThread.threadId,
              error: "stage thread stalled / timed out after " + String(Math.round(inactiveMs / 1000)) + "s",
            });
            reconciledThreads += 1;
          } else if (
            stoppedSnap.stopAttempted !== true &&
            stoppedSnap.state !== "stopping" &&
            evaluateStageThreadStall(stoppedSnap, stageThread, nowFn(), deps.staleThreadTimeoutMs)?.stalled === false
          ) {
            continue;
          } else {
            logger.warn("reconcileRunningPipelines", "Stage thread stop is not confirmed; retry deferred", {
              runId: pipeline.runId,
              stage: stageThread.stage,
              stageKey: stageThread.stageKey,
              threadId: stageThread.threadId,
              stopState: stoppedSnap.state,
              stopError: stoppedSnap.stopError ?? null,
            });
          }
        } catch (error) {
          logger.debug("reconcileRunningPipelines", "Stage thread reconciliation skipped", {
            runId: pipeline.runId,
            threadId: stageThread.threadId,
            error: normalizeError(error),
          });
        }
      }
      if (!isAborted()) {
        try {
          await enqueuePipelineOp(pipeline.pipelineId, async () => {
            const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
            if (
              latestPipeline === null ||
              latestPipeline.status !== "running"
            ) {
              return;
            }
            const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
            const waiting = Object.keys(latestPipeline.infrastructureWaits ?? {}).length > 0;
            if (!waiting && await rerunOrphanedSyntheticHostWork(latestPipeline, stageThreads)) {
              reconciledThreads += 1;
              return;
            }
            if (!waiting && replayablePendingSpawns(latestPipeline).length === 0) {
              if (!stageThreads.some((st) => st.status === "running")) {
                reconciledThreads += await recoverPipelineWithNoRunningWork(latestPipeline);
                return;
              }
              handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
              if (latestPipeline.stage !== "wave_exec") {
                return;
              }
            }
            const work = await planOwedWork(pipeline.pipelineId, { type: "manual.resume" }, signal);
            if (work === null) {
              return;
            }
            reconciledThreads += work.replayed;
            const spawnWaveActions = work.actions.filter(
              (a): a is Extract<HandoffPlannerAction, { type: "spawn_threads" }> =>
                a.type === "spawn_threads" && a.stage === "wave_exec",
            );
            if (spawnWaveActions.length > 0) {
              await executeActions(work.pipeline, spawnWaveActions);
              reconciledThreads += spawnWaveActions.reduce((sum, a) => sum + a.threads.length, 0);
            }
          });
        } catch (error) {
          logger.debug("reconcileRunningPipelines", "Running pipeline reconcile recovery skipped", {
            runId: pipeline.runId,
            error: normalizeError(error),
          });
        }
      }
    }
    return { checkedPipelines: runningPipelines.length, reconciledThreads };
  }

  async function handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }> {
    const candidates = handoffRepo
      .listPipelines({ limit: 200 })
      .filter(
        (p) =>
          p.parentThreadId === input.threadId &&
          (p.status === "running" || p.status === "paused" || p.status === "awaiting_human"),
      );
    let cleanedPipelines = 0;
    for (const pipeline of candidates) {
      await enqueuePipelineOp(pipeline.pipelineId, async () => {
        const latest = handoffRepo.getPipelineById(pipeline.pipelineId);
        if (latest === null || latest.status === "completed" || latest.status === "failed") {
          return;
        }
        handoffRepo.updatePipelineState({
          pipelineId: latest.pipelineId,
          stage: "failed",
          status: "failed",
          error: "Parent thread was deleted; pipeline stopped.",
        });
        publishPipelineUpdated(latest.pipelineId);
        if (deps.releaseRunWorkspace !== undefined) {
          try {
            await deps.releaseRunWorkspace(latest);
          } catch (error) {
            logger.warn("handleParentThreadDeleted", "Working copy was not removed after parent thread deletion", {
              pipelineId: latest.pipelineId,
              error: normalizeError(error),
            });
          }
        }
        cleanedPipelines += 1;
      });
    }
    return { cleanedPipelines };
  }

  return {
    startPipeline,
    submitStageResult,
    handleThreadIdle,
    handleThreadFailed,
    handleThreadArchived,
    handleParentThreadDeleted,
    getStatus,
    listPipelines,
    listRunNotes,
    pauseOrResume,
    continuePipeline,
    continue: continuePipeline,
    getSidebarThreadStatuses,
    reconcileRunningPipelines,
  };
}
