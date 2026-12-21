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
  type HandoffPipelineRecord,
  type HandoffSidebarThreadStatusesCallInput,
  type HandoffSidebarThreadStatusesOutput,
  type HandoffStageThreadRecord,
  type HandoffStartPipelineCallInput,
  type HandoffStartPipelineOutput,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  analyzeAiSlopRisk,
  buildHandoffPreviewDirective,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
  extractHandoffFrictionEntries,
  extractStructuredHandoffVerdict,
  initialHandoffStageForRoute,
  planNextHandoffTransition,
  type AiSlopAnalysisResult,
  type GitDeliveryReceipt,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  type ManagedWorktreeMetadata,
} from "@/src/modules/execution-pool";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { AutonomyLedgerSqliteRepo } from "../repositories/autonomy-ledger-sqlite-repo";
import type { HandoffSqliteRepo } from "../repositories/handoff-sqlite-repo";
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
}

export interface HandoffDriverServiceDeps {
  handoffRepo: HandoffSqliteRepo;
  executionPoolService: Pick<ExecutionPoolService, "spawnRoleThread">;
  coreBridgeService: Pick<CoreBridgeService, "notifyThread" | "publishRealtime"> &
    Partial<Pick<CoreBridgeService, "resolveThreadWorkspace" | "inspectThreadCompletion">>;
  runStage0Check?: (input: HandoffStage0CheckInput) => Promise<HandoffStage0CheckResult> | HandoffStage0CheckResult;
  resolveProjectContext?: (pipeline: HandoffPipelineRecord) => Promise<string | null>;
  runContentAiDetect?: (text: string) => Promise<AiSlopAnalysisResult>;
  provisionWorktree?: (input: {
    pipelineId: string;
    runId: string;
    projectId: string;
    routeKind: HandoffPipelineRecord["routeKind"];
    workType?: HandoffPipelineRecord["workType"];
    title: string;
    baseWorkspaceRoot: string | null;
    hostId: string | null;
  }) => Promise<ManagedWorktreeMetadata | null>;
  deliverAndCleanup?: (input: {
    pipeline: HandoffPipelineRecord;
    stageThreads: readonly HandoffStageThreadRecord[];
  }) => Promise<GitDeliveryReceipt>;
  cleanupPipelineWorktree?: (pipelineId: string) => Promise<void>;
  verifyPostDelivery?: (input: {
    pipeline: HandoffPipelineRecord;
    deliveryReceipt: GitDeliveryReceipt | null;
  }) => Promise<{ ok: boolean; summary: string }>;
  autonomyLedgerRepo?: AutonomyLedgerSqliteRepo;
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
  handleThreadFailed(input: { threadId: string; error: string | null }): Promise<void>;
  handleThreadArchived(input: { threadId: string }): Promise<void>;
  handleParentThreadDeleted(input: { threadId: string }): Promise<{ cleanedPipelines: number }>;
  getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput;
  listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput;
  pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput>;
  getSidebarThreadStatuses(input: HandoffSidebarThreadStatusesCallInput): HandoffSidebarThreadStatusesOutput;
  reconcileRunningPipelines(signal?: AbortSignal): Promise<{ checkedPipelines: number; reconciledThreads: number }>;
}

const DEFAULT_MAX_PARALLEL_WORKERS = 3;
const DEFAULT_AUTO_ESCALATE_FAILURES = 2;
const DEFAULT_MAX_FIX_ROUNDS_BLOCKERS = 2;
const DEFAULT_MAX_FIX_ROUNDS_ZERO_BUG = 5;

function boundedTitle(value: string): string {
  return value.length <= 200 ? value : value.slice(0, 197) + "...";
}

function boundedPrompt(value: string): string {
  return value.length <= 32000 ? value : value.slice(0, 31997) + "...";
}

function normalizeError(error: unknown): string {
  return error instanceof Error && error.message !== "" ? error.message : String(error);
}

function contentDraftTextBeforeStatus(text: string | null): string {
  if (text === null) {
    return "";
  }
  const statusMatch = text.match(/^HANDOFF_STATUS:\s*(pass|fail|blocked)\s*$/im);
  const endIndex = statusMatch?.index ?? text.length;
  return text.slice(0, endIndex).trim();
}

function isTerminalPipeline(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.status === "completed" || pipeline.status === "failed";
}

export function createHandoffDriverService(deps: HandoffDriverServiceDeps): HandoffDriverService {
  const logger = deps.logger ?? createLogger("HandoffDriverService");
  const handoffRepo = deps.handoffRepo;
  const executionPoolService = deps.executionPoolService;
  const coreBridgeService = deps.coreBridgeService;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const operationChains = new Map<string, Promise<void>>();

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
    const updated = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      ...(action.stage === undefined ? {} : { stage: action.stage }),
      ...(action.status === undefined ? {} : { status: action.status }),
      ...(action.fixRound === undefined ? {} : { fixRound: action.fixRound }),
      ...(action.currentWaveIndex === undefined ? {} : { currentWaveIndex: action.currentWaveIndex }),
      ...(action.waveTasks === undefined ? {} : { waveTasks: action.waveTasks as HandoffWaveTask[] }),
      ...(action.error === undefined ? {} : { error: action.error }),
    });
    publishPipelineUpdated(pipeline.pipelineId);
    return updated ?? pipeline;
  }

  async function executeSpawnThreads(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "spawn_threads" }>,
  ): Promise<void> {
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
        runId: pipeline.runId,
        ...(thread.nodeId === null ? {} : { nodeId: thread.nodeId }),
      });
      handoffRepo.insertStageThreadSync({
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
      });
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

  async function executeNotifyParent(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "notify_parent" }>,
  ): Promise<void> {
    if (pipeline.parentThreadId === null) {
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
    const boundedBody = action.body.length > 260 ? action.body.slice(0, 257).trimEnd() + "…" : action.body;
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
    return planNextHandoffTransition(
      pipeline,
      handoffRepo.listStageThreads(pipeline.pipelineId),
      event,
      {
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
    INFRA_CI_FAILURE_RE.test(blocker) && !blocker.startsWith("[infra-ci]")
      ? "[infra-ci] " + blocker
      : blocker,
  );
}

  async function executeRunHostStage0(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_host_stage0" }>,
  ): Promise<void> {
    const hostThreadId = "host-stage0:" + pipeline.pipelineId + ":" + action.stageKey;
    if (handoffRepo.findStageThreadByThreadId(hostThreadId) === null) {
      handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "stage0_verify",
        stageKey: action.stageKey,
        threadId: hostThreadId,
        role: "host",
        modelRole: "stage0-zero-llm",
        providerId: null,
        model: null,
        waveIndex: action.waveIndex,
        nodeId: null,
      });
      publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: HandoffStage0CheckResult;
    if (deps.runStage0Check === undefined) {
      result = {
        ok: false,
        error: "stage0_unavailable: runStage0Check callback is not configured",
      };
    } else {
      try {
        result = await deps.runStage0Check({
          pipeline,
          stageKey: action.stageKey,
          waveIndex: action.waveIndex,
          round: action.round,
        });
      } catch (error) {
        result = {
          ok: false,
          error: "stage0_check_exception: " + normalizeError(error),
        };
      }
    }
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

    const refreshedPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    if (
      refreshedPipeline === null ||
      isTerminalPipeline(refreshedPipeline) ||
      refreshedPipeline.status === "paused" ||
      refreshedPipeline.stage !== "stage0_verify"
    ) {
      return;
    }
    const followupActions = await planActionsForPipeline(refreshedPipeline, {
      type: "stage0.completed",
      ok: result.ok,
      ...(result.summary === undefined ? {} : { summary: result.summary }),
      blockers,
      ...(result.error === undefined ? {} : { error: result.error }),
    });
    await executeActions(refreshedPipeline, followupActions);
  }

  async function executeRunContentAiDetect(
    pipeline: HandoffPipelineRecord,
    action: Extract<HandoffPlannerAction, { type: "run_content_ai_detect" }>,
  ): Promise<void> {
    const syntheticThreadId = "content-ai-detect:" + pipeline.pipelineId + ":" + action.stageKey;
    if (handoffRepo.findStageThreadByThreadId(syntheticThreadId) === null) {
      handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "content_ai_detect",
        stageKey: action.stageKey,
        threadId: syntheticThreadId,
        role: "host",
        modelRole: "deterministic-ai-slop",
        providerId: null,
        model: null,
        waveIndex: null,
        nodeId: null,
      });
      publishPipelineUpdated(pipeline.pipelineId);
    }

    let result: AiSlopAnalysisResult;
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

    const refreshedPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
    if (
      refreshedPipeline === null ||
      isTerminalPipeline(refreshedPipeline) ||
      refreshedPipeline.status === "paused" ||
      refreshedPipeline.stage !== "content_ai_detect"
    ) {
      return;
    }
    const followupActions = await planActionsForPipeline(refreshedPipeline, {
      type: "content_ai_detect.completed",
      stageKey: action.stageKey,
      score: result.score,
      threshold: result.threshold,
      passed: result.passed,
      flags: result.flags,
      draftText: action.draftText,
    });
    await executeActions(refreshedPipeline, followupActions);
  }

  async function executeActions(
    initialPipeline: HandoffPipelineRecord,
    actions: readonly HandoffPlannerAction[],
  ): Promise<void> {
    let pipeline = initialPipeline;
    let deliverySummarySuffix = "";
    let latestDeliveryReceipt: GitDeliveryReceipt | null = null;
    for (const action of actions) {
      if (action.type === "mark_status") {
        if (action.status === "completed" && deps.deliverAndCleanup !== undefined) {
          try {
            const receipt = await deps.deliverAndCleanup({
              pipeline,
              stageThreads: handoffRepo.listStageThreads(pipeline.pipelineId),
            });
            latestDeliveryReceipt = receipt;
            if (!receipt.skipped) {
              deliverySummarySuffix = " | " + receipt.summary;
              if (!receipt.ok) {
                pipeline = await executeMarkStatus(pipeline, {
                  type: "mark_status",
                  status: "awaiting_human",
                  error: receipt.summary,
                });
                await executeNotifyParent(pipeline, {
                  type: "notify_parent",
                  level: "warn",
                  title: "Git delivery needs attention",
                  body: receipt.summary,
                });
                return;
              }
            }
          } catch (error) {
            const msg = "Git delivery exception: " + normalizeError(error);
            pipeline = await executeMarkStatus(pipeline, {
              type: "mark_status",
              status: "awaiting_human",
              error: msg,
            });
            await executeNotifyParent(pipeline, {
              type: "notify_parent",
              level: "warn",
              title: "Git delivery needs attention",
              body: msg,
            });
            return;
          }
        }
        if (action.status === "completed" && deps.verifyPostDelivery !== undefined) {
          try {
            const postVerify = await deps.verifyPostDelivery({
              pipeline,
              deliveryReceipt: latestDeliveryReceipt,
            });
            deliverySummarySuffix += " | post-verify: " + postVerify.summary;
            if (!postVerify.ok) {
              pipeline = await executeMarkStatus(pipeline, {
                type: "mark_status",
                status: "awaiting_human",
                error: "Post-delivery verification failed: " + postVerify.summary,
              });
              await executeNotifyParent(pipeline, {
                type: "notify_parent",
                level: "error",
                title: "Post-delivery verification failed",
                body: postVerify.summary,
              });
              return;
            }
          } catch (error) {
            const msg = "Post-delivery verification exception: " + normalizeError(error);
            pipeline = await executeMarkStatus(pipeline, {
              type: "mark_status",
              status: "awaiting_human",
              error: msg,
            });
            await executeNotifyParent(pipeline, {
              type: "notify_parent",
              level: "error",
              title: "Post-delivery verification failed",
              body: msg,
            });
            return;
          }
        }
        pipeline = await executeMarkStatus(pipeline, action);
        if (
          (action.status === "completed" || action.status === "failed") &&
          deps.autonomyLedgerRepo !== undefined
        ) {
          try {
            deps.autonomyLedgerRepo.recordRunOutcome({
              projectId: pipeline.projectId,
              workType: pipeline.workType ?? "backend",
              riskTier: pipeline.riskTier ?? "medium",
              outcome: action.status === "completed" ? "clean_pass" : "failed",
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
        await executeRunHostStage0(pipeline, action);
      }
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
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null || isTerminalPipeline(pipeline) || pipeline.status === "paused") {
      return;
    }
    const actions = await planActionsForPipeline(pipeline, event);
    await executeActions(pipeline, actions);
  }

  async function startPipeline(input: HandoffStartPipelineCallInput): Promise<HandoffStartPipelineOutput> {
    const parsed = handoffStartPipelineInputSchema.parse(input);
    const existing = handoffRepo.getPipelineByRunId(parsed.runId);
    if (existing !== null) {
      return {
        ok: false,
        reasonCode: "pipeline_already_exists",
        pipeline: existing,
      };
    }
    const settings = await resolveSettings();
    const qualityLoopMode = parsed.qualityLoopMode ?? "blockers-only";
    let resolvedEnvironmentId = parsed.environmentId ?? null;
    let resolvedWorkspaceRoot = parsed.workspaceRoot ?? null;
    let resolvedHostId = parsed.hostId ?? null;
    if (
      parsed.parentThreadId !== undefined &&
      (resolvedEnvironmentId === null || resolvedWorkspaceRoot === null || resolvedHostId === null) &&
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
      ? (parsed.coderFixAttempts ?? settings.coderFixAttempts ?? 2)
      : undefined;
    const resolvedFixerEscalationAttempts = useTwoTierFixer
      ? (parsed.fixerEscalationAttempts ?? settings.fixerEscalationAttempts ?? 2)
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
      waveTasks: parsed.waveTasks ?? [],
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
    let pipeline = handoffRepo.createPipeline({
      runId: parsed.runId,
      projectId: parsed.projectId,
      environmentId: resolvedEnvironmentId,
      workspaceRoot: resolvedWorkspaceRoot,
      hostId: resolvedHostId,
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
      pilotFirstRequired: parsed.pilotFirstRequired ?? true,
      ...(resolvedParallelResearch !== undefined
        ? { parallelResearchEnabled: resolvedParallelResearch }
        : {}),
      riskTier: triage.riskTier,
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
      stage: initialHandoffStageForRoute(
        effectiveRouteKind,
        effectiveWorkType,
        resolvedParallelResearch === true,
      ),
      waveTasks: parsed.waveTasks ?? [],
    });
    // When caller did not pin an explicit environmentId, provision a native BB git-worktree if policy enables it.
    if (parsed.environmentId === undefined && deps.provisionWorktree !== undefined) {
      try {
        const worktree = await deps.provisionWorktree({
          pipelineId: pipeline.pipelineId,
          runId: pipeline.runId,
          projectId: pipeline.projectId,
          routeKind: pipeline.routeKind,
          workType: pipeline.workType,
          title: pipeline.title,
          baseWorkspaceRoot: resolvedWorkspaceRoot,
          hostId: resolvedHostId,
        });
        if (worktree !== null) {
          const updated = handoffRepo.updatePipelineEnvironment({
            pipelineId: pipeline.pipelineId,
            environmentId: worktree.managedEnvironmentId,
            workspaceRoot: worktree.worktreePath,
            ...(worktree.hostId !== null ? { hostId: worktree.hostId } : {}),
          });
          if (updated !== null) {
            pipeline = updated;
          }
        }
      } catch (error) {
        logger.warn("startPipeline", "Managed worktree provisioning failed; continuing on resolved checkout", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    publishPipelineUpdated(pipeline.pipelineId);
    return enqueuePipelineOp(pipeline.pipelineId, async () => {
      await planAndExecute(pipeline.pipelineId, { type: "pipeline.started" });
      logger.info("startPipeline", "Autonomous handoff pipeline started", {
        pipelineId: pipeline.pipelineId,
        runId: pipeline.runId,
        routeKind: pipeline.routeKind,
      });
      const current = handoffRepo.getPipelineById(pipeline.pipelineId);
      return {
        ok: true,
        reasonCode: "started",
        pipeline: current,
        previewDirective: buildHandoffPreviewDirective(pipeline.runId),
        triage,
      };
    });
  }

  async function handleThreadIdle(input: { threadId: string; lastAssistantText: string | null }): Promise<void> {
    const existing = handoffRepo.findStageThreadByThreadId(input.threadId);
    if (existing === null || existing.status !== "running") {
      return;
    }
    await enqueuePipelineOp(existing.pipelineId, async () => {
      const current = handoffRepo.findStageThreadByThreadId(input.threadId);
      if (current === null || current.status !== "running") {
        return;
      }
      const verdict = extractStructuredHandoffVerdict(input.lastAssistantText);
      const draftText =
        current.stage === "content_draft" ||
        current.stage === "content_revise" ||
        current.stage === "research_fanout"
          ? contentDraftTextBeforeStatus(input.lastAssistantText)
          : "";
      const summaryText =
        draftText !== ""
          ? current.stage === "research_fanout"
            ? draftText.slice(0, 2800)
            : draftText
          : verdict.summary;
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "completed",
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: summaryText,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        error: null,
      });
      if (deps.autonomyLedgerRepo !== undefined) {
        const frictionEntries = extractHandoffFrictionEntries(input.lastAssistantText);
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
      await planAndExecute(existing.pipelineId, {
        type: "thread.idle",
        threadId: input.threadId,
        lastAssistantText: input.lastAssistantText,
      });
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
      handoffRepo.completeStageThread({
        threadId: input.threadId,
        status: "failed",
        error: input.error,
      });
      publishPipelineUpdated(existing.pipelineId);
      await planAndExecute(existing.pipelineId, {
        type: "thread.failed",
        threadId: input.threadId,
        error: input.error,
      });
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

  async function pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput> {
    const parsed = handoffPauseOrResumeInputSchema.parse(input);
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
        const refreshed = handoffRepo.getPipelineById(pipeline.pipelineId);
        if (refreshed !== null) {
          const actions = await planActionsForPipeline(refreshed, { type: "manual.resume" });
          await executeActions(refreshed, actions);
        }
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
        const actions = await planActionsForPipeline(pipeline, { type: "manual.retry" });
        if (actions.length === 0) {
          return { ok: false, reasonCode: "retry_not_available", pipeline };
        }
        await executeActions(pipeline, actions);
        return {
          ok: true,
          reasonCode: "retried",
          pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
        };
      }
      if (pipeline.status !== "awaiting_human") {
        return { ok: false, reasonCode: "pipeline_not_awaiting_human", pipeline };
      }
      const actions = await planActionsForPipeline(pipeline, { type: "manual.advance" });
      if (actions.length === 0) {
        return { ok: false, reasonCode: "advance_not_available", pipeline };
      }
      await executeActions(pipeline, actions);
      return {
        ok: true,
        reasonCode: "advanced",
        pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
      };
    });
  }

  async function reconcileRunningPipelines(
    signal?: AbortSignal,
  ): Promise<{ checkedPipelines: number; reconciledThreads: number }> {
    if (typeof coreBridgeService.inspectThreadCompletion !== "function") {
      return { checkedPipelines: 0, reconciledThreads: 0 };
    }
    const runningPipelines = handoffRepo.listPipelines({ status: "running", limit: 50 });
    let reconciledThreads = 0;
    const isAborted = (): boolean => signal?.aborted === true;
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
        try {
          const snap = await coreBridgeService.inspectThreadCompletion({
            threadId: stageThread.threadId,
            ...(signal === undefined ? {} : { signal }),
          });
          if (snap.state === "idle") {
            const hasOutput = typeof snap.output === "string" && snap.output.trim() !== "";
            const ageMs = nowFn() - stageThread.createdAt;
            if (!hasOutput && ageMs < 30_000) {
              continue;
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
            reconciledThreads += 1;
          } else if (snap.state === "failed") {
            logger.warn("reconcileRunningPipelines", "Recovered missed thread.failed completion", {
              runId: pipeline.runId,
              stage: stageThread.stage,
              threadId: stageThread.threadId,
            });
            await handleThreadFailed({
              threadId: stageThread.threadId,
              error: snap.error,
            });
            reconciledThreads += 1;
          } else if (snap.state === "archived") {
            logger.warn("reconcileRunningPipelines", "Recovered missed thread.archived completion", {
              runId: pipeline.runId,
              stage: stageThread.stage,
              threadId: stageThread.threadId,
            });
            await handleThreadArchived({
              threadId: stageThread.threadId,
            });
            reconciledThreads += 1;
          } else {
            const staleLimitMs = deps.staleThreadTimeoutMs ?? 25 * 60_000;
            const ageMs = nowFn() - stageThread.createdAt;
            if (staleLimitMs > 0 && ageMs >= staleLimitMs) {
              logger.warn("reconcileRunningPipelines", "Detected silent hung stage thread past stale timeout", {
                runId: pipeline.runId,
                stage: stageThread.stage,
                stageKey: stageThread.stageKey,
                threadId: stageThread.threadId,
                ageMs,
                staleLimitMs,
              });
              await handleThreadFailed({
                threadId: stageThread.threadId,
                error: "stage thread stalled / timed out after " + String(Math.round(ageMs / 1000)) + "s",
              });
              reconciledThreads += 1;
            }
          }
        } catch (error) {
          logger.debug("reconcileRunningPipelines", "Stage thread reconciliation skipped", {
            runId: pipeline.runId,
            threadId: stageThread.threadId,
            error: normalizeError(error),
          });
        }
      }
      if (!isAborted() && pipeline.stage === "wave_exec") {
        try {
          await enqueuePipelineOp(pipeline.pipelineId, async () => {
            const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
            if (latestPipeline === null || latestPipeline.status !== "running" || latestPipeline.stage !== "wave_exec") {
              return;
            }
            const actions = await planActionsForPipeline(latestPipeline, { type: "manual.resume" });
            const spawnWaveActions = actions.filter(
              (a): a is Extract<HandoffPlannerAction, { type: "spawn_threads" }> =>
                a.type === "spawn_threads" && a.stage === "wave_exec",
            );
            if (spawnWaveActions.length > 0) {
              await executeActions(latestPipeline, spawnWaveActions);
              reconciledThreads += spawnWaveActions.reduce((sum, a) => sum + a.threads.length, 0);
            }
          });
        } catch (error) {
          logger.debug("reconcileRunningPipelines", "Parallel wave refill skipped", {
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
          error: "Parent thread was deleted; pipeline stopped and worktree cleanup triggered.",
        });
        publishPipelineUpdated(latest.pipelineId);
        if (deps.cleanupPipelineWorktree !== undefined) {
          try {
            await deps.cleanupPipelineWorktree(latest.pipelineId);
          } catch (error) {
            logger.warn("handleParentThreadDeleted", "Managed worktree cleanup failed on parent thread deletion", {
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
    handleThreadIdle,
    handleThreadFailed,
    handleThreadArchived,
    handleParentThreadDeleted,
    getStatus,
    listPipelines,
    pauseOrResume,
    getSidebarThreadStatuses,
    reconcileRunningPipelines,
  };
}
