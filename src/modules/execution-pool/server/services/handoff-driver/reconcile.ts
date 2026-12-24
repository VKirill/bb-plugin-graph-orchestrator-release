/** The regular look at all running runs. */
import { chatOf } from "@/src/contracts/stage-keys";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import type { ThreadCompletionSnapshot } from "@/src/modules/core-bridge/server";
import type { HandoffPlannerAction } from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";
import { evaluateStageThreadStall, isStallCandidateState, normalizeError } from "./shared";

/** A chat that was given another task shows signs of it well within this time. */
const TASK_TAKEN_WITHIN_MS = 5 * 60_000;
const AGE_KNOWN_WITHIN_MS = 30 * 60_000;

/** What the other parts and the service use of this one. */
export interface ReconcilePart {
  reconcileRunningPipelines: (
    signal?: AbortSignal,
  ) => Promise<{ checkedPipelines: number; reconciledThreads: number }>;
}

export function createReconcile(run: DriverParts): ReconcilePart {
  const { coreBridgeService, handoffRepo, nowFn, logger, deps } = run;

  async function reconcileRunningPipelines(
    signal?: AbortSignal,
  ): Promise<{ checkedPipelines: number; reconciledThreads: number }> {
    await run.sweepNoticeOutbox(signal);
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
      const { threadId, stageKey } = stageThread;
      const hadAnotherTask = (): boolean => handoffRepo.listStageThreads(pipeline.pipelineId)
        .some((other) => other.threadId !== threadId && chatOf(other.threadId) === threadId);
      // A form under this chat belongs to its present task: the one of an earlier task went with that task.
      if (snap.state === "idle" && (snap.lastActivityAt ?? 0) < stageThread.createdAt && hadAnotherTask() &&
        handoffRepo.readStageResult(threadId).result === null) {
        // What this chat shows may still be the answer to the task it had before. BB cannot always say how old it is, and may the next time.
        const waitsFor = (snap.lastActivityAt ?? null) === null ? AGE_KNOWN_WITHIN_MS : TASK_TAKEN_WITHIN_MS;
        if (nowFn() - stageThread.createdAt < waitsFor) return false;
        await run.handleThreadFailed({ threadId, stageKey, error: "the chat did not begin with the task it was given" });
        return true;
      }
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
        await run.handleThreadIdle({
          threadId, stageKey,
          lastAssistantText: snap.output,
          ...(snap.tokenUsage === undefined ? {} : { tokenUsage: snap.tokenUsage }),
        });
        return true;
      }
      if (snap.state === "failed") {
        logger.warn("reconcileRunningPipelines", "Recovered missed thread.failed completion", {
          runId: pipeline.runId,
          stage: stageThread.stage,
          threadId: stageThread.threadId,
        });
        await run.handleThreadFailed({
          threadId, stageKey,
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
        await run.handleThreadArchived({ threadId, stageKey });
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
          (stageThread.role === "host" && run.isSyntheticHostThreadId(stageThread.threadId))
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
            await run.handleThreadFailed({
              threadId: stageThread.threadId, stageKey: stageThread.stageKey,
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
          await run.enqueuePipelineOp(pipeline.pipelineId, async () => {
            const latestPipeline = handoffRepo.getPipelineById(pipeline.pipelineId);
            if (
              latestPipeline === null ||
              latestPipeline.status !== "running"
            ) {
              return;
            }
            const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
            const waiting = Object.keys(latestPipeline.infrastructureWaits ?? {}).length > 0;
            if (!waiting && await run.rerunOrphanedSyntheticHostWork(latestPipeline, stageThreads)) {
              reconciledThreads += 1;
              return;
            }
            if (!waiting && run.replayablePendingSpawns(latestPipeline).length === 0) {
              if (!stageThreads.some((st) => st.status === "running")) {
                reconciledThreads += await run.recoverPipelineWithNoRunningWork(latestPipeline);
                return;
              }
              handoffRepo.clearSpawnRecoveryState(pipeline.pipelineId);
              if (latestPipeline.stage !== "wave_exec") {
                return;
              }
            }
            const work = await run.planOwedWork(pipeline.pipelineId, { type: "manual.resume" }, signal);
            if (work === null) {
              return;
            }
            reconciledThreads += work.replayed;
            const spawnWaveActions = work.actions.filter(
              (a): a is Extract<HandoffPlannerAction, { type: "spawn_threads" }> =>
                a.type === "spawn_threads" && a.stage === "wave_exec",
            );
            if (spawnWaveActions.length > 0) {
              await run.executeActions(work.pipeline, spawnWaveActions);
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
    // Last, because runs at work come first and a slow page may take all the time that is left.
    await run.sweepLiveChecks(signal).catch((error: unknown) => {
      logger.warn("reconcileRunningPipelines", "Live checks were skipped this time", { error: normalizeError(error) });
    });
    return { checkedPipelines: runningPipelines.length, reconciledThreads };
  }

  return {
    reconcileRunningPipelines,
  };
}
