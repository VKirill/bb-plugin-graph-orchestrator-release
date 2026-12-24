/** Decides what a run does next. The stages themselves are in ./handoff; this file only leads to them. */
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, cardsOfRepair, REPEATED_AFTER_A_STOP, STAGES_THAT_CHANGE_FILES } from "@/src/contracts/stage-keys";
import { finishedTaskIds, lastWorkOnTask } from "@/src/contracts/task-progress";
import { isDelivered } from "./delivery-recovery";
import { buildHierarchicalStagePrompt } from "./handoff-prompts";
import {
  completePipelineActions,
  failPipelineActions,
  makeSpawnAction,
  mayStartAnotherAgent,
  overlayEventOutcome,
  recordFailureReason,
  spawnSingletonActions,
} from "./handoff/actions";
import { progressStage0Verify } from "./handoff/checks-stage";
import {
  progressContentAiDetect,
  progressContentDraft,
  progressContentRevise,
  progressContentVoiceReview,
} from "./handoff/content-stages";
import {
  infrastructureInterruptionActions,
  isTransientExecutionError,
  progressInfrastructureWaitCheck,
  spawnBoundedStageRetryActions,
  spawnRoleForExistingRecord,
} from "./handoff/infrastructure";
import { progressMergeJudge } from "./handoff/judge-stage";
import { runStage0Actions } from "./handoff/judge-start";
import { ownerGoesOnActions, ownerRepairActions } from "./handoff/owner-goes-on";
import { anotherQuestionActions, ownerOnlyStopActions } from "./handoff/owner-stops";
import { progressPlanCritic, progressResearchFanout, progressSpecArchitect } from "./handoff/planning-stages";
import { enrichSpawnActionsWithUpstreamContext } from "./handoff/prompt-context";
import { progressFixer, progressRecoveryArchitect } from "./handoff/repair-stages";
import { mayRepairAgain } from "./handoff/repair-counts";
import { spawnFixerActions } from "./handoff/repairs";
import { progressReviewFanout, reviewsWithOpenQuestions } from "./handoff/review-stage";
import { answerIsMissing, NO_VERDICT_RETRY_TEXT } from "./handoff/reviewers";
import { effectivePipelineWorkType, initialHandoffStageForRoute, latestPlanRevisionRound } from "./handoff/stage-keys";
import {
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  type HandoffPromptContext,
  type HandoffTransitionRuntimeContext,
  MAX_TRANSIENT_RETRIES_PER_STAGE,
} from "./handoff/types";
import { effectiveWaveTasks, selectNextWaveTasksToDispatch } from "./handoff/wave-graph";
import {
  progressAfterWaveExecution,
  progressWaveExecution,
  runningWaveNodeIds,
  spawnWaveTasksAction,
  startWaveExecutionActions,
} from "./handoff/wave-stage";
import { idsOfSetAside } from "./set-aside";

export {
  type HandoffInfrastructureRetryContext,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  type HandoffPromptContext,
  type HandoffReviewForm,
  type HandoffSpawnThreadPlan,
  type HandoffTransitionRuntimeContext,
  MAX_CLOSING_ROUNDS,
  MAX_PLAN_REVISION_ROUNDS,
  type SelectNextWaveTasksToDispatchParams,
  type StructuredHandoffVerdict,
} from "./handoff/types";
export { closingRoundsUsed } from "./handoff/closing-rounds";
export { NO_POST_BLOCKER, outcomeOfAnswer } from "./handoff/answer-outcome";
export { extractStructuredHandoffVerdict, textBeforeHandoffStatus } from "./handoff/verdict-text";
export { selectNextWaveTasksToDispatch, validateHandoffWaveTaskGraph, WHOLE_REQUEST, WHOLE_REQUEST_POINT } from "./handoff/wave-graph";
export {
  DEFAULT_RESEARCH_RAY,
  handoffReviewCriticKindsForRoute,
  initialHandoffStageForRoute,
  RESEARCH_FANOUT_RAYS,
  type ResearchFanoutRay,
  researchRaysForPipeline,
  stableHandoffThreadKey,
} from "./handoff/stage-keys";
export { type BlockerSeverityKind, classifyBlockerSeverity } from "./handoff/blockers";
export {
  classifyInfrastructureInterruption,
  INFRASTRUCTURE_WAIT_TIMEOUT_MS,
  isTransientExecutionError,
  MAX_INFRASTRUCTURE_INTERRUPTIONS_PER_STAGE_KEY,
} from "./handoff/infrastructure";
export { countLlmStageSpawns, mayStartAnotherAgent, ownerStopOfVerdict } from "./handoff/actions";
export { brokenPlanProblems, findingsOfRun, numberClosingItems, planProblems, tasksLostWithoutAWord } from "./handoff/findings";
export { EARLY_REVIEW_DROPPED_LINE } from "./handoff/checks-stage";
export { effectiveReviewCriticKinds, reviewersOfCurrentRound } from "./handoff/reviewers";
export { type FixTierBudget, resolveFixTierBudget } from "./handoff/repair-counts";
export { detectRepeatedBlockerLoop } from "./handoff/repairs";

function progressPipeline(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const acceptedFindingIds = runtimeContext.acceptedFindingIds;
  switch (pipeline.stage) {
    case "research_fanout":
      return progressResearchFanout(pipeline, stageThreads);
    case "spec_architect":
      return progressSpecArchitect(pipeline, stageThreads, event, runtimeContext.planCheckedByForm === true);
    case "plan_critic":
      return progressPlanCritic(pipeline, stageThreads);
    case "wave_exec":
      return progressWaveExecution(pipeline, stageThreads);
    case "stage0_verify":
      return progressStage0Verify(pipeline, stageThreads, event, runtimeContext);
    case "review_fanout":
      return progressReviewFanout(pipeline, stageThreads, acceptedFindingIds, runtimeContext.reviews);
    case "fixer":
      return progressFixer(pipeline, stageThreads, runtimeContext);
    case "recovery_architect":
      return progressRecoveryArchitect(pipeline, stageThreads);
    case "merge_judge":
      return progressMergeJudge(pipeline, stageThreads, event, acceptedFindingIds);
    case "content_draft":
      return progressContentDraft(pipeline, stageThreads);
    case "content_voice_review":
      return progressContentVoiceReview(pipeline, stageThreads);
    case "content_ai_detect":
      return progressContentAiDetect(pipeline, stageThreads, event);
    case "content_revise":
      return progressContentRevise(pipeline, stageThreads);
    case "tdd_lock":
      return failPipelineActions(pipeline, "tdd_lock is a contract stage but is not an autonomous handoff transition in v0.3.0");
    case "done":
    case "failed":
      return [];
  }
}

export function actionsForOrdinaryThreadEnd(
  pipeline: HandoffPipelineRecord,
  overlaidThreads: readonly HandoffStageThreadRecord[],
  event: Extract<HandoffPlannerEvent, { type: "thread.failed" | "thread.archived" }>,
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  const record = overlaidThreads.find(candidate =>
    candidate.pipelineId === pipeline.pipelineId && candidate.threadId === event.threadId) ?? null;
  if (record === null || record.stage !== pipeline.stage) {
    return [];
  }
  if (
    record.stage === "spec_architect" ||
    record.stage === "plan_critic" ||
    record.stage === "merge_judge" ||
    record.stage === "content_draft" ||
    record.stage === "content_voice_review" ||
    record.stage === "content_revise"
  ) {
    const retry = spawnBoundedStageRetryActions(
      pipeline,
      overlaidThreads,
      record,
      (event.type === "thread.failed"
        ? event.error ?? "stage thread failed before producing a verdict"
        : "stage thread archived before producing a verdict") +
        "; retrying cleanly because no structured verdict was produced.",
    );
    if (retry !== null) {
      return retry;
    }
  }
  if (
    record.stage === "research_fanout" ||
    record.stage === "review_fanout"
  ) {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
  }
  if (
    event.type === "thread.failed" &&
    isTransientExecutionError(event.error) &&
    mayStartAnotherAgent(pipeline, overlaidThreads) &&
    (
      record.stage === "spec_architect" ||
      record.stage === "plan_critic" ||
      record.stage === "wave_exec" ||
      record.stage === "merge_judge"
    )
  ) {
    const baseKey = baseStageKeyOf(record.stageKey);
    const retryCount = overlaidThreads.filter((r) => r.stageKey.startsWith(baseKey + ":retry")).length;
    if (retryCount < MAX_TRANSIENT_RETRIES_PER_STAGE) {
      const nextStageKey = baseKey + ":retry" + String(retryCount + 1);
      const task = record.nodeId !== null
        ? effectiveWaveTasks(pipeline).find((t) => t.nodeId === record.nodeId)
        : undefined;
      const promptContext: HandoffPromptContext = {
        ...(task !== undefined ? { task } : {}),
        error: "Transient failure on previous attempt (" + (event.error ?? "rate limit/timeout") + "); retrying cleanly.",
      };
      return [
        makeSpawnAction(record.stage, pipeline, [{
          stageKey: nextStageKey,
          role: spawnRoleForExistingRecord(record),
          modelRole: record.modelRole,
          title: pipeline.title + " — " + (record.nodeId ?? record.modelRole) + " (retry " + String(retryCount + 1) + ")",
          waveIndex: record.waveIndex,
          nodeId: record.nodeId,
          promptContext,
        }]),
      ];
    }
  }
  if (record.stage === "wave_exec") {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
  }
  if (record.stage === "fixer" || record.stage === "recovery_architect") {
    return progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext);
  }
  const error = event.type === "thread.failed"
    ? event.error ?? "stage thread failed"
    : "stage thread archived while running";
  return failPipelineActions(pipeline, error);
}

/**
 * The owner lets the tasks go on. One that stopped is not started a second time, but it is not done either: nothing that
 * builds on it or shares a file with it starts before it is repaired.
 */
function goOnWithWave(resumed: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): HandoffPlannerAction[] {
  const done = finishedTaskIds(resumed, stageThreads);
  // Whoever worked on a task last, its coder or a repair, has edited the files already.
  const stopped = effectiveWaveTasks(resumed).map(({ nodeId }) => nodeId).filter((nodeId) => {
    const last = lastWorkOnTask(resumed, stageThreads, nodeId);
    return !done.includes(nodeId) && last?.status === "completed" && last.verdict !== "pass";
  });
  const running = runningWaveNodeIds(stageThreads);
  const tasks = effectiveWaveTasks(resumed);
  const open = tasks.filter(({ nodeId }) => !done.includes(nodeId) && !stopped.includes(nodeId));
  if (open.length === 0) {
    // With nothing left to build on it, a blocked task goes to the checks as it is. One that failed is not done and is repaired.
    const failed = stopped.find((nodeId) => lastWorkOnTask(resumed, stageThreads, nodeId)?.verdict === "fail");
    const hasFailed = failed !== undefined;
    // The repairs of the run are used up, but this one the owner asks for.
    if (failed !== undefined && !mayRepairAgain(resumed, stageThreads, failed) && mayStartAnotherAgent(resumed, stageThreads)) {
      const last = lastWorkOnTask(resumed, stageThreads, failed)!;
      const waveIndex = tasks.find(({ nodeId }) => nodeId === failed)?.waveIndex ?? resumed.currentWaveIndex;
      return [{ type: "mark_status", status: "running", error: null },
        ...spawnFixerActions(resumed, stageThreads, resumed.fixRound + 1, last.blockers, undefined, false, { nodeId: failed, waveIndex })];
    }
    return [{ type: "mark_status", status: "running", error: null },
      ...(hasFailed ? progressWaveExecution : progressAfterWaveExecution)({ ...resumed, stage: "wave_exec" }, stageThreads)];
  }
  const waveIndex = Math.min(...open.map((task) => task.waveIndex));
  const goOn: HandoffPlannerAction = { type: "mark_status", stage: "wave_exec", status: "running", currentWaveIndex: waveIndex, error: null };
  const inThisWave: HandoffPipelineRecord = { ...resumed, stage: "wave_exec", currentWaveIndex: waveIndex };
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex,
    completedNodeIds: done,
    runningNodeIds: [...running, ...stopped],
    maxParallelWorkers: resumed.maxParallelWorkers + stopped.length,
    pilotFirstRequired: resumed.pilotFirstRequired,
  });
  if (selected.length > 0) return [goOn, spawnWaveTasksAction(inThisWave, selected)];
  // The others are still at work; their results take the run on.
  return running.length > 0 ? [goOn] : [goOn, ...progressWaveExecution(inThisWave, stageThreads)];
}

export function planNextHandoffTransition(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const finish = (actions: readonly HandoffPlannerAction[]): HandoffPlannerAction[] =>
    enrichSpawnActionsWithUpstreamContext(actions, pipeline, overlayEventOutcome(stageThreads, event), runtimeContext);

  if (pipeline.status === "completed" || pipeline.status === "closed") {
    return [];
  }
  if (pipeline.status === "failed") {
    if (event.type !== "manual.retry") {
      return [];
    }
    const resumed: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
    const lastThread = stageThreads.length > 0 ? stageThreads[stageThreads.length - 1]! : null;
    if (lastThread === null) {
      // No agent ever started: restart the stage the run stopped at. Rows stored before
      // failedStage existed can only have stopped on the route's first stage.
      const stage = pipeline.stage !== "failed"
        ? pipeline.stage
        : pipeline.failedStage ?? initialHandoffStageForRoute(
          pipeline.routeKind,
          effectivePipelineWorkType(pipeline),
          pipeline.parallelResearchEnabled === true,
        );
      return finish([
        { type: "mark_status", stage, status: "running", error: null },
        ...progressPipeline({ ...resumed, stage }, stageThreads, { type: "pipeline.started" }),
      ]);
    }
    if (lastThread.nodeId !== null && idsOfSetAside(resumed).includes(lastThread.nodeId)) {
      // The last agent worked on a task that left since; the others go on where they were.
      const others: HandoffPipelineRecord = { ...resumed, stage: "wave_exec" };
      return finish([
        { type: "mark_status", stage: "wave_exec", status: "running", error: null },
        ...progressWaveExecution(others, stageThreads),
      ]);
    }
    if (lastThread.stage === "wave_exec") {
      if (lastThread.verdict === "blocked") return finish(goOnWithWave(resumed, stageThreads));
      const nextFixRound = resumed.fixRound + 1;
      const blockers = lastThread.blockers.length > 0 ? lastThread.blockers : [recordFailureReason(lastThread)];
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...spawnFixerActions(
          resumed,
          stageThreads,
          nextFixRound,
          blockers,
          recordFailureReason(lastThread),
          false,
          { nodeId: lastThread.nodeId, waveIndex: lastThread.waveIndex },
        ),
      ]);
    }
    if (lastThread.stage === "plan_critic" && answerIsMissing(lastThread)) {
      // Nobody has found a fault in the plan: its reviewer said nothing, and every one of these attempts is asked for by the owner.
      return finish([
        { type: "mark_status", stage: "plan_critic", status: "running", error: null },
        ...spawnBoundedStageRetryActions(resumed, stageThreads, lastThread, NO_VERDICT_RETRY_TEXT, [], Number.POSITIVE_INFINITY) ?? [],
      ]);
    }
    if (lastThread.stage === "spec_architect" || lastThread.stage === "plan_critic") {
      const nextRound = latestPlanRevisionRound(stageThreads) + 1;
      return finish([
        { type: "mark_status", stage: "spec_architect", status: "running", error: null },
        ...spawnSingletonActions(resumed, "spec_architect", "pm-readonly", "spec-architect", nextRound, {
          planRevisionRound: nextRound,
          ...(lastThread.blockers.length > 0 ? { blockers: lastThread.blockers } : {}),
        }),
      ]);
    }
    if (lastThread.stage === "review_fanout" || lastThread.stage === "merge_judge" || lastThread.stage === "stage0_verify") {
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...runStage0Actions(resumed),
      ]);
    }
    if (REPEATED_AFTER_A_STOP.has(lastThread.stage)) {
      // Research and texts change no code, so nobody but their own agents can repair them.
      return finish([
        { type: "mark_status", stage: lastThread.stage, status: "running", error: null },
        ...ownerGoesOnActions({ ...resumed, stage: lastThread.stage }, stageThreads, { ...runtimeContext, moreWork: true }),
      ]);
    }
    if (!STAGES_THAT_CHANGE_FILES.has(lastThread.stage)) return [];
    const nextFixRound = resumed.fixRound + 1;
    const blockers = lastThread.blockers.length > 0 ? lastThread.blockers : [recordFailureReason(lastThread)];
    return finish([
      { type: "mark_status", status: "running", error: null },
      ...spawnFixerActions(
        resumed,
        stageThreads,
        nextFixRound,
        blockers,
        recordFailureReason(lastThread),
        false,
        { nodeId: lastThread.nodeId, waveIndex: lastThread.waveIndex },
      ),
    ]);
  }
  if ((pipeline.status === "running" || event.type === "manual.repair") && isDelivered(pipeline)) {
    const url = pipeline.pullRequest?.url;
    return completePipelineActions(pipeline, "The hub stopped when the work was delivered already." + (url === undefined ? ""
      : " It waits as " + url + ", and the owner releases it with the button «Выложить» on the card of this run."));
  }
  if (event.type === "manual.repair") {
    return finish(ownerRepairActions(pipeline, stageThreads, event));
  }
  if (event.type === "manual.advance") {
    if (pipeline.status !== "awaiting_human" || pipeline.humanStopReason === "infrastructure_offline") {
      return [];
    }
    if (pipeline.stage === "plan_critic" && effectiveWaveTasks(pipeline).length > 0) {
      return finish([
        { type: "mark_status", status: "running", error: null },
        ...startWaveExecutionActions({ ...pipeline, status: "running" }, effectiveWaveTasks(pipeline)),
      ]);
    }
    if (pipeline.stage === "spec_architect") {
      const nextRound = latestPlanRevisionRound(stageThreads) + 1;
      const resumed: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
      return finish([
        { type: "mark_status", stage: "spec_architect", status: "running", error: null },
        ...spawnSingletonActions(resumed, "spec_architect", "pm-readonly", "spec-architect", nextRound, {
          planRevisionRound: nextRound,
        }),
      ]);
    }
    if (pipeline.stage === "wave_exec") {
      return finish(goOnWithWave({ ...pipeline, status: "running", error: null }, stageThreads));
    }
    return finish(ownerGoesOnActions(pipeline, stageThreads, { ...runtimeContext, moreWork: event.moreWork }));
  }
  if (pipeline.status === "awaiting_human" || pipeline.status === "paused") {
    if (pipeline.status === "paused" && event.type === "thread.infrastructure_interrupted") {
      return finish(infrastructureInterruptionActions(
        pipeline, overlayEventOutcome(stageThreads, event), { ...event, hostConnected: false }, runtimeContext,
      ));
    }
    if (pipeline.status === "awaiting_human" && event.type === "thread.idle") {
      const answered = overlayEventOutcome(stageThreads, event);
      const records = pipeline.stage === "review_fanout"
        ? reviewsWithOpenQuestions(pipeline, answered, runtimeContext.acceptedFindingIds) : answered;
      return anotherQuestionActions(pipeline, records.find(({ threadId }) => threadId === event.threadId));
    }
    if (event.type !== "manual.resume" || pipeline.status !== "paused") {
      return [];
    }
  }

  const overlaidThreads = overlayEventOutcome(stageThreads, event);
  // A reviewer that started with the checks waits for their end; until then its answer, or its loss, moves nothing.
  if (pipeline.stage === "stage0_verify" && "threadId" in event &&
    overlaidThreads.some(record => record.threadId === event.threadId && record.stage === "review_fanout")) {
    return [];
  }
  if (event.type === "thread.infrastructure_interrupted") {
    return finish(infrastructureInterruptionActions(pipeline, overlaidThreads, event, runtimeContext));
  }
  if (event.type === "infrastructure.wait_check") {
    return finish(progressInfrastructureWaitCheck(pipeline, overlaidThreads, event, runtimeContext));
  }
  // A failed row with a pending host wait is not a verdict. A sibling may still
  // report an owner boundary, but must not advance the wave or fanout.
  if (Object.keys(pipeline.infrastructureWaits ?? {}).length > 0) {
    if (event.type === "thread.idle") {
      const peer = overlaidThreads.find(record => record.threadId === event.threadId && record.stage === pipeline.stage);
      // Repairs of other cards may still be at work; the question comes up once all of them have ended.
      if (peer !== undefined && peer.verdict !== "pass" && cardsOfRepair(peer.stageKey) === null) {
        return ownerOnlyStopActions(pipeline, [peer], pipeline.stage, "Parallel work") ?? [];
      }
    }
    return [];
  }
  if (event.type === "thread.failed" || event.type === "thread.archived") {
    return finish(actionsForOrdinaryThreadEnd(pipeline, overlaidThreads, event, runtimeContext));
  }

  return finish(progressPipeline({ ...pipeline, status: "running" }, overlaidThreads, event, runtimeContext));
}

export function buildHandoffPreviewDirective(runId: string): string {
  const safeRunId = runId.replaceAll("\"", "");
  return "::graph-orch{run=\"" + safeRunId + "\"}";
}

export function buildStagePrompt(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  context: HandoffPromptContext = {},
): string {
  return buildHierarchicalStagePrompt(stage, pipeline, context);
}
