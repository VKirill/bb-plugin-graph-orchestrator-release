/** Waits for a machine or a provider, and starts the agent again afterwards. */
import type {
  HandoffInfrastructureInterruptionKind,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, isSameStageWork } from "@/src/contracts/stage-keys";
import {
  classifyInfrastructureInterruption,
  MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY,
} from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import {
  hostCheckIsDue,
  normalizeError,
  SPAWN_RECOVERY_MAX_ATTEMPTS,
  spawnRecoveryRetryBackoffMs,
  STAGE0_INFRASTRUCTURE_WAIT_PREFIX,
} from "./shared";

/** What the other parts and the service use of this one. */
export interface MachineWaitsPart {
  preserveInfrastructureWaitAfterStartFailure: (
    pipeline: HandoffPipelineRecord,
    record: HandoffStageThreadRecord,
    kind: HandoffInfrastructureInterruptionKind,
    error: unknown,
  ) => Promise<void>;
  processInfrastructureWaits: (pipeline: HandoffPipelineRecord, signal?: AbortSignal) => Promise<boolean>;
}

export function createMachineWaits(run: DriverParts): MachineWaitsPart {
  const { handoffRepo, nowFn, logger } = run;

  function stageThreadForLogicalKey(
    stageThreads: readonly HandoffStageThreadRecord[],
    logicalStageKey: string,
  ): HandoffStageThreadRecord | null {
    let matched: HandoffStageThreadRecord | null = null;
    for (const record of stageThreads) {
      if (isSameStageWork(record.stageKey, logicalStageKey)) {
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
    const logicalStageKey = baseStageKeyOf(record.stageKey);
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
      await run.failPipelineAfterSpawnRecoveryExhausted(failed, state.attempts, normalized);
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
    if (existingRecoveryState !== null && !run.spawnRecoveryIsDue(existingRecoveryState, nowFn())) {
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
      : await run.resolveHostConnected(
        pipeline,
        conservativeKind,
        signal,
        Math.min(...waits.map((wait) => wait.startedAt)),
      );
    const actions = await run.planActionsForPipeline(pipeline, {
      type: "infrastructure.wait_check",
      hostConnected,
      now: nowFn(),
    });
    if (actions.length > 0) {
      const hasRestartAction = actions.some((action) => action.type === "spawn_threads" || action.type === "run_host_stage0");
      try {
        await run.executeActions(pipeline, actions);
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
          await run.failPipelineAfterSpawnRecoveryExhausted(pipeline, state.attempts, normalized);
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

  return {
    preserveInfrastructureWaitAfterStartFailure,
    processInfrastructureWaits,
  };
}
