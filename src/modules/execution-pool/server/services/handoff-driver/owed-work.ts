/** What a run still owes, before anything new is planned. */
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import {
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import {
  isTerminalPipeline,
  normalizeError,
  SPAWN_RECOVERY_MAX_ATTEMPTS,
  spawnRecoveryRetryBackoffMs,
} from "./shared";

interface OwedWork {
  pipeline: HandoffPipelineRecord;
  actions: HandoffPlannerAction[];
  /** True when a stored retry or infrastructure wait answered the event, even if it is still pending. */
  servedStored: boolean;
  replayed: number;
}

/** What the other parts and the service use of this one. */
export interface OwedWorkPart {
  planOwedWork: (
    pipelineId: string,
    requested: HandoffPlannerEvent,
    signal?: AbortSignal,
  ) => Promise<OwedWork | null>;
  spawnRecoveryIsDue: (
    state: { attempts: number; lastAttemptAt: number | null } | null,
    now: number,
  ) => boolean;
  failPipelineAfterSpawnRecoveryExhausted: (
    pipeline: HandoffPipelineRecord,
    attempts: number,
    lastError: string,
  ) => Promise<void>;
  recoverPipelineWithNoRunningWork: (pipeline: HandoffPipelineRecord) => Promise<number>;
}

export function createOwedWork(run: DriverParts): OwedWorkPart {
  const { handoffRepo, nowFn, logger } = run;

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
    run.publishPipelineUpdated(pipeline.pipelineId);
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
        run.publishPipelineUpdated(pipelineId);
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
      run.publishPipelineUpdated(pipelineId);
    }

    if (pipeline.status === "running" && event.type !== "thread.infrastructure_interrupted") {
      if (Object.keys(pipeline.infrastructureWaits ?? {}).length > 0) {
        // Only the wait check may start agents. Thread results still reach the planner,
        // which holds the group and reports owner-only findings.
        if (event.type === "manual.resume") {
          await run.processInfrastructureWaits(pipeline, signal);
          return stored(pipeline);
        }
      } else if (run.replayablePendingSpawns(pipeline).length > 0) {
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

    let actions = await run.planActionsForPipeline(pipeline, event);
    // An interruption past its limit ends like any thread and may leave the stage, which would
    // drop another agent's journaled retry. Start the owed agent first, then plan again.
    if (event.type === "thread.infrastructure_interrupted" && pipeline.status === "running") {
      const stage = pipeline.stage;
      const leavesStage = actions.some(action =>
        (action.type === "spawn_threads" && action.stage !== stage) ||
        (action.type === "mark_status" && action.stage !== undefined && action.stage !== stage));
      if (leavesStage && run.replayablePendingSpawns(pipeline).length > 0) {
        replayed = await replayJournaledSpawnsWithBackoff(pipeline);
        if (replayed === 0) return stored(pipeline);
        servedStored = true;
        pipeline = handoffRepo.getPipelineById(pipelineId) ?? pipeline;
        actions = await run.planActionsForPipeline(pipeline, event);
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
    await run.executeActions(pipeline, [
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
      const replayed = await run.replayPendingSpawns(pipeline);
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
      await run.executeActions(work.pipeline, actions);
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

  return {
    planOwedWork,
    spawnRecoveryIsDue,
    failPipelineAfterSpawnRecoveryExhausted,
    recoverPipelineWithNoRunningWork,
  };
}
