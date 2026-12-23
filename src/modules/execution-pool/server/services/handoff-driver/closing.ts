/** Pause, continue, and the closing rounds after an answer of the owner. */
import {
  type HandoffPauseOrResumeCallInput,
  type HandoffPauseOrResumeInput,
  handoffPauseOrResumeInputSchema,
  type HandoffPauseOrResumeOutput,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  hasEnded,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, REPEATED_AFTER_A_STOP, STARTED_AGAIN_ON_THE_MACHINE } from "@/src/contracts/stage-keys";
import {
  ENVIRONMENT_BLOCKER_PREFIX,
  formatNotCheckedLine,
  MAX_CLOSING_ROUNDS,
  numberClosingItems,
  OWNER_ACCEPTED_CHECK,
  startClosingRound,
} from "@/src/modules/execution-pool";
import { questionNobodyShowed, unfinishedOfStage } from "../../../models/handoff/owner-goes-on";
import { answersThatCount, openOwnerNeeds } from "../../../models/handoff/owner-stops";
import { openWork, type OpenWork, stoppedWork } from "../../../models/open-work";
import { redactForProject } from "@/src/shared/redaction";
import { sectionOfRun } from "../../../models/project-notes";
import type { DriverParts } from "./parts";
import { uniqueOpenItems } from "./shared";

/** What the other parts and the service use of this one. */
export interface ClosingPart {
  startClosingRoundAndSpawnFixer: (
    pipeline: HandoffPipelineRecord,
    openItems: readonly string[],
    origin?: { stage: HandoffPipelineRecord["stage"]; nodeId?: string | null },
  ) => Promise<HandoffPipelineRecord>;
  pauseOrResume: (input: HandoffPauseOrResumeCallInput) => Promise<HandoffPauseOrResumeOutput>;
  continuePipeline: (input: ContinueInput) => Promise<HandoffPauseOrResumeOutput>;
}

interface ContinueInput {
  runId: string;
  seenUpdatedAt?: number | undefined;
  answer?: string | undefined;
}

export function createClosing(run: DriverParts): ClosingPart {
  const { handoffRepo, nowFn, deps } = run;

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
    run.publishPipelineUpdated(pipeline.pipelineId);
    const refreshed = handoffRepo.getPipelineById(pipeline.pipelineId) ?? updated ?? {
      ...closingPipeline,
      stage: "fixer" as const,
      status: "running" as const,
      error: null,
    };
    const followupActions = (await run.planOwedWork(pipeline.pipelineId, { type: "manual.resume" }))?.actions ?? [];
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
    await run.executeActions(refreshed, titledActions);
    return handoffRepo.getPipelineById(pipeline.pipelineId) ?? refreshed;
  }

  function collectContinueOpenItems(pipeline: HandoffPipelineRecord, stopped: OpenWork | undefined): string[] {
    const latestClosing = [...(pipeline.closingHistory ?? [])].sort((a, b) => b.round - a.round)[0];
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    // The items of a round for one coder's task end with that task.
    const isOver = latestClosing?.originNodeId !== undefined &&
      !openWork(pipeline, stageThreads).some(({ nodeId }) => nodeId === latestClosing.originNodeId);
    // The questions first and each on its own: the list is short, and what the owner answered must not be cut off.
    const asked = openOwnerNeeds(stageThreads);
    const items = uniqueOpenItems([
      ...asked,
      ...(stopped?.record.blockers ?? []),
      pipeline.error,
      asked.reduce((rest, need) => rest.replace(need, ""), pipeline.ownerNeed ?? ""),
      ...(isOver ? [] : latestClosing?.openItems ?? []),
      stopped?.record.error,
    ]);
    return (items.length > 0
      ? items
      : ["Re-verify the stored run outcome, close any remaining checks, and record the missing evidence."]).slice(0, 8 + asked.length);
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
        OWNER_ACCEPTED_CHECK, item.slice(ENVIRONMENT_BLOCKER_PREFIX.length).slice(0, 400),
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
    run.publishPipelineUpdated(pipelineId);
    await run.planAndExecute(pipelineId, { type: "stage0.completed", ok: true, summary });
    return true;
  }

  /** The owner's yes to what an agent asked. Nothing is reported as done when nothing could be started. */
  async function goOnFromStop(
    pipeline: HandoffPipelineRecord,
    reasonCode: "advanced" | "continued",
    moreWork: boolean,
  ): Promise<HandoffPauseOrResumeOutput> {
    const unseen = questionNobodyShowed(pipeline, handoffRepo.listStageThreads(pipeline.pipelineId), new Set(deps.autonomyLedgerRepo?.listAcceptedFindings(sectionOfRun(pipeline)).map(({ findingId }) => findingId)));
    if (unseen.length > 0) {
      await run.executeActions(pipeline, unseen);
      const waiting = handoffRepo.getPipelineById(pipeline.pipelineId);
      return { ok: false, reasonCode: "another_question", pipeline: waiting, message: "There is one more question: " + (waiting?.ownerNeed ?? "") };
    }
    if (pipeline.humanStopReason !== "infrastructure_offline") handoffRepo.settleOwnerStops(pipeline.pipelineId);
    const work = await run.planOwedWork(pipeline.pipelineId, { type: "manual.advance", moreWork });
    if (work === null || work.actions.length === 0) {
      const message = pipeline.humanStopReason === "infrastructure_offline"
        ? "The machine did not finish the work of this stage. Continue the run to repeat it."
        : REPEATED_AFTER_A_STOP.has(pipeline.stage)
          ? "This run has started as many agents as it may. Start a new run for what is left."
          : undefined;
      return { ok: false, reasonCode: "advance_not_available", pipeline, ...(message === undefined ? {} : { message }) };
    }
    await run.executeActions(work.pipeline, work.actions);
    return { ok: true, reasonCode, pipeline: handoffRepo.getPipelineById(pipeline.pipelineId) };
  }

  /**
   * A button that lets a stopped run go on is an answer to what stood beside it. When the run has moved on since, for
   * example to another question, that answer was not meant for it.
   */
  function movedOn(pipeline: HandoffPipelineRecord, seenUpdatedAt: number | undefined): HandoffPauseOrResumeOutput | null {
    return seenUpdatedAt === undefined || seenUpdatedAt === pipeline.updatedAt ? null : {
      ok: false, reasonCode: "run_moved_on", pipeline, message: "The run has changed since these buttons were shown. Look at it again.",
    };
  }

  /**
   * The answer of the owner is stored before anything is planned, because that is when the text of the next agent is
   * written. When the run does not go on, it is taken back: the owner still has it on the screen and sends it again.
   */
  async function withAnswer(
    pipeline: HandoffPipelineRecord,
    answer: string | undefined,
    goOn: () => Promise<HandoffPauseOrResumeOutput>,
  ): Promise<HandoffPauseOrResumeOutput> {
    const before = answersThatCount(pipeline);
    if (answer === undefined && before.length === (pipeline.ownerAnswers ?? []).length) return goOn();
    handoffRepo.saveOwnerAnswers(pipeline.pipelineId, [...before, ...(answer === undefined ? [] : [{
      question: pipeline.ownerNeed ?? null, answer: redactForProject(answer), stage: pipeline.stage === "failed" ? pipeline.failedStage ?? pipeline.stage : pipeline.stage, answeredAt: nowFn(),
    }])]);
    const result = await goOn();
    if (result.ok) return result;
    handoffRepo.saveOwnerAnswers(pipeline.pipelineId, before);
    return { ...result, pipeline: result.pipeline === null ? null : { ...result.pipeline, ownerAnswers: before } };
  }

  /** Nothing is delivered and nothing deleted. A copy with work that no commit has stays; the sweep of the copies sees to it. */
  async function closeRun(pipeline: HandoffPipelineRecord): Promise<HandoffPauseOrResumeOutput> {
    if (pipeline.status === "closed") return { ok: true, reasonCode: "already_closed", pipeline };
    if (hasEnded(pipeline.status)) return { ok: false, reasonCode: "pipeline_ended", pipeline };
    const atWork = handoffRepo.listStageThreads(pipeline.pipelineId).filter(({ status }) => status === "running");
    handoffRepo.clearPendingSpawn(pipeline.pipelineId);
    // Closed first: whatever a stopped agent still says belongs to a run that has ended.
    const closed = handoffRepo.updatePipelineState({
      pipelineId: pipeline.pipelineId, status: "closed", infrastructureWaits: {}, humanStopReason: null, ownerNeed: null,
    });
    run.publishPipelineUpdated(pipeline.pipelineId);
    await Promise.all(atWork.map(async ({ threadId }) => {
      const stopped = await run.coreBridgeService.inspectThreadCompletion?.({ threadId, stopIfActive: true }).catch((error: unknown) => ({ stopError: String(error) }));
      if (stopped?.stopError) run.logger.warn("closeRun", "An agent of a closed run could not be stopped", { runId: pipeline.runId, threadId, error: stopped.stopError });
    }));
    return { ok: true, reasonCode: "closed", pipeline: closed };
  }

  async function pauseOrResume(input: HandoffPauseOrResumeCallInput): Promise<HandoffPauseOrResumeOutput> {
    const parsed = handoffPauseOrResumeInputSchema.parse(input);
    if (parsed.action === "continue") return continuePipeline(parsed);
    const initialPipeline = handoffRepo.getPipelineByRunId(parsed.runId);
    if (initialPipeline === null) {
      return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
    }
    // The step the run is in may end with its delivery, minutes from now, before this action gets its turn.
    if (parsed.action === "pause") run.askedToPause.add(initialPipeline.pipelineId);
    return run.enqueuePipelineOp(initialPipeline.pipelineId, async () => {
      run.askedToPause.delete(initialPipeline.pipelineId);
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
        run.publishPipelineUpdated(pipeline.pipelineId);
        if (updated !== null) {
          await run.executeNotifyParent(updated, {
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
        run.publishPipelineUpdated(pipeline.pipelineId);
        await run.planAndExecute(pipeline.pipelineId, { type: "manual.resume" });
        return {
          ok: true,
          reasonCode: "resumed",
          pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
        };
      }
      const stale = movedOn(pipeline, parsed.seenUpdatedAt);
      // Closing cannot be undone, so a question the owner has not seen is shown first. A run at work changes all the time and can be closed at any.
      if (parsed.action === "close") return (pipeline.status === "awaiting_human" ? stale : null) ?? closeRun(pipeline);
      if (stale !== null) return stale;
      return withAnswer(pipeline, parsed.answer, () => goOnAs(pipeline, parsed.action));
    });
  }

  /** `retry` repeats what failed, everything else accepts the state as it is. */
  async function goOnAs(pipeline: HandoffPipelineRecord, action: HandoffPauseOrResumeInput["action"]): Promise<HandoffPauseOrResumeOutput> {
    if (action === "retry") {
      if (pipeline.status !== "failed") {
        return { ok: false, reasonCode: "pipeline_not_failed", pipeline };
      }
      if ((pipeline.runWorkspace?.delivery?.ofPlan ?? null) !== null) {
        // The plan has begun the part anew, left it out or ended. A second run beside it would build the same, watched by nobody.
        return {
          ok: false, reasonCode: "belongs_to_plan", pipeline,
          message: "This run was one attempt at a part of a big plan. Begin that part again there: graph_orchestrator_plan_change with action \"again\".",
        };
      }
      if (pipeline.runWorkspace?.mode === "own" && (pipeline.runWorkspace.removedAt ?? null) !== null) {
        return {
          ok: false, reasonCode: "working_copy_removed", pipeline,
          message: "The working copy of this run is gone, its commits are on the branch " + String(pipeline.runWorkspace.branchName) + ". Start a new run from there.",
        };
      }
      const work = await run.planOwedWork(pipeline.pipelineId, { type: "manual.retry" });
      if (work === null || (!work.servedStored && work.actions.length === 0)) {
        return { ok: false, reasonCode: "retry_not_available", pipeline };
      }
      await run.executeActions(work.pipeline, work.actions);
      return {
        ok: true,
        reasonCode: "retried",
        pipeline: handoffRepo.getPipelineById(pipeline.pipelineId),
      };
    }
    if (pipeline.status !== "awaiting_human") {
      return { ok: false, reasonCode: "pipeline_not_awaiting_human", pipeline };
    }
    const refusal = await run.refuseUncheckedEdits(pipeline);
    if (refusal !== null) return refusal;
    if (await goOnWithoutStoppedChecks(pipeline)) {
      return { ok: true, reasonCode: "advanced", pipeline: handoffRepo.getPipelineById(pipeline.pipelineId) };
    }
    return goOnFromStop(pipeline, "advanced", false);
  }

  async function continuePipeline(input: ContinueInput): Promise<HandoffPauseOrResumeOutput> {
    const runId = input.runId.trim();
    const initialPipeline = runId === "" ? null : handoffRepo.getPipelineByRunId(runId);
    if (initialPipeline === null) {
      return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
    }
    return run.enqueuePipelineOp(initialPipeline.pipelineId, async () => {
      const pipeline = handoffRepo.getPipelineById(initialPipeline.pipelineId);
      if (pipeline === null) {
        return { ok: false, reasonCode: "pipeline_not_found", pipeline: null };
      }
      const stale = movedOn(pipeline, input.seenUpdatedAt);
      if (stale !== null) return stale;
      if (pipeline.status !== "awaiting_human") {
        return { ok: false, reasonCode: "pipeline_not_awaiting_human", pipeline };
      }
      return withAnswer(pipeline, input.answer, () => continueStopped(pipeline));
    });
  }

  async function continueStopped(pipeline: HandoffPipelineRecord): Promise<HandoffPauseOrResumeOutput> {
    const stageThreads = handoffRepo.listStageThreads(pipeline.pipelineId);
    if (pipeline.humanStopReason === "infrastructure_offline" && STARTED_AGAIN_ON_THE_MACHINE.has(pipeline.stage)) {
      // The machine was repaired, the work was never at fault: the next sweep repeats what broke off.
      const stoppedChecks = stoppedChecksOf(pipeline);
      const brokenOff = stoppedChecks !== undefined ? [stoppedChecks]
        // An agent that answered did not break off, and what it asked comes up again.
        : unfinishedOfStage(pipeline, stageThreads).filter(({ status }) => status !== "completed");
      const repeated = handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status: "running",
        humanStopReason: null,
        ownerNeed: null,
        infrastructureWaits: Object.fromEntries(brokenOff.map(({ stageKey: attemptKey, stage }) => {
          const stageKey = baseStageKeyOf(attemptKey);
          return [stageKey, { stageKey, stage, kind: "host_offline" as const, startedAt: nowFn() }];
        })),
        error: null,
      });
      run.publishPipelineUpdated(pipeline.pipelineId);
      return { ok: true, reasonCode: "continued", pipeline: repeated ?? pipeline };
    }
    if (REPEATED_AFTER_A_STOP.has(pipeline.stage)) {
      // There is nothing to repair yet: the stage itself has to be done.
      return goOnFromStop(pipeline, "continued", true);
    }
    if (pipeline.stage === "wave_exec" && pipeline.humanStopReason !== "infrastructure_offline" &&
      stageThreads.some(({ stage, status }) => stage === "wave_exec" && status === "running")) {
      // Other coders still write in the same folder. The repair starts by itself once the last of them has ended.
      handoffRepo.settleOwnerStops(pipeline.pipelineId);
      const waiting = handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId, status: "running", humanStopReason: null, ownerNeed: null, error: null,
      });
      run.publishPipelineUpdated(pipeline.pipelineId);
      return { ok: true, reasonCode: "continued", pipeline: waiting ?? pipeline };
    }
    const stopped = stoppedWork(pipeline, stageThreads);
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
  }

  return {
    startClosingRoundAndSpawnFixer,
    pauseOrResume,
    continuePipeline,
  };
}
