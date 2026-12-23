/** Coding: starts the tasks and takes their results. */
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { idsOfSetAside, SET_ASIDE_AFTER_REPAIRS, setTasksAside } from "../set-aside";
import {
  completePipelineActions,
  failPipelineActions,
  humanStopActions,
  makeSpawnAction,
  recordFailureReason,
} from "./actions";
import { activeClosingRound, closingRoundsUsed } from "./closing-rounds";
import { runStage0Actions } from "./judge-start";
import { setAsideNotice } from "./leaving-cards";
import { ownerOnlyStopActions } from "./owner-stops";
import { mayRepairAgain, repairsOfOneTask, repairsSoFar } from "./repair-counts";
import {
  closingNoProgressStreak,
  spawnClosingFixerActions,
  spawnFixerActions,
} from "./repairs";
import { spawnReviewFanoutActions } from "./reviewers";
import {
  effectivePipelineWorkType,
  findStageThread,
  requiresStage0Verification,
  singletonStageKey,
  waveStageKey,
  waveWorkerModelRole,
  waveWorkerRole,
} from "./stage-keys";
import {
  type HandoffPlannerAction,
  MAX_CLOSING_ROUNDS,
  MISSING_STATUS_BLOCKER,
} from "./types";
import { uniqueStrings } from "./verdict-text";
import {
  effectiveWaveTasks,
  selectNextWaveTasksToDispatch,
  validateHandoffWaveTaskGraph,
} from "./wave-graph";

export function spawnWaveTasksAction(
  pipeline: HandoffPipelineRecord,
  tasks: readonly HandoffWaveTask[],
): HandoffPlannerAction {
  return makeSpawnAction("wave_exec", pipeline, tasks.map(task => ({
    stageKey: waveStageKey(task),
    role: waveWorkerRole(pipeline.routeKind),
    modelRole: waveWorkerModelRole(pipeline.routeKind, task.workType ?? effectivePipelineWorkType(pipeline)),
    title: pipeline.title + " — " + task.title,
    waveIndex: task.waveIndex,
    nodeId: task.nodeId,
    promptContext: { task },
  })));
}

export function waveClosingRecoveryActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[],
  error: string,
  originNodeId: string | null,
): HandoffPlannerAction[] {
  const round = activeClosingRound(pipeline);
  const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
    ? "cap_reached" as const
    : round > 0 && closingNoProgressStreak(pipeline, blockers) >= 2
      ? "no_progress" as const
      : null;
  if (originNodeId !== null && repairsOfOneTask(pipeline, stageThreads, originNodeId) >= SET_ASIDE_AFTER_REPAIRS) {
    const goOn = waveSetAsideActions(pipeline, stageThreads, originNodeId, blockers);
    if (goOn !== null) return goOn;
  }
  if (stopReason !== null) {
    const reasonText = stopReason === "cap_reached"
      ? "Wave recovery stopped because the four-round closing cap was reached with open items remaining: " +
        blockers.slice(0, 4).join("; ")
      : "Wave recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
        blockers.slice(0, 4).join("; ");
    // Remaining human stop: measured wave-recovery progress really stopped after autonomous closing rounds.
    return humanStopActions(
      pipeline,
      "no_progress",
      null,
      "Autonomous closing rounds stopped without progress",
      reasonText,
      "error",
    ).map((action) =>
      action.type === "mark_status" ? { ...action, stage: "wave_exec" as const } : action
    );
  }
  return spawnClosingFixerActions(
    pipeline,
    stageThreads,
    blockers,
    error,
    { stage: "wave_exec", nodeId: originNodeId },
  );
}

export function startWaveExecutionActions(
  pipeline: HandoffPipelineRecord,
  tasks: readonly HandoffWaveTask[],
): HandoffPlannerAction[] {
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid wave task graph: " + validationErrors.join("; "));
  }
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "no executable wave tasks were produced");
  }
  const firstWave = Math.min(...tasks.map(task => task.waveIndex));
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex: firstWave,
    completedNodeIds: [],
    runningNodeIds: [],
    maxParallelWorkers: pipeline.maxParallelWorkers,
    pilotFirstRequired: pipeline.pilotFirstRequired,
  });
  if (selected.length === 0) {
    return failPipelineActions(pipeline, "wave scheduler could not select an initial task");
  }
  return [
    {
      type: "mark_status",
      stage: "wave_exec",
      currentWaveIndex: firstWave,
      waveTasks: [...tasks],
    },
    spawnWaveTasksAction({ ...pipeline, currentWaveIndex: firstWave, waveTasks: [...tasks] }, selected),
  ];
}

export function latestWaveRecordsByNode(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord[] {
  const latestWaveRecordByNode = new Map<string, HandoffStageThreadRecord>();
  const left = new Set(idsOfSetAside(pipeline));
  for (const record of stageThreads) {
    if (record.stage !== "wave_exec" || (record.nodeId !== null && left.has(record.nodeId))) {
      continue;
    }
    latestWaveRecordByNode.set(record.nodeId ?? baseStageKeyOf(record.stageKey), record);
  }
  return [...latestWaveRecordByNode.values()];
}

export function repairedWaveNodeIds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  const fixed: string[] = [];
  for (const entry of pipeline.closingHistory ?? []) {
    if (entry.originStage !== "wave_exec" || entry.originNodeId === undefined) {
      continue;
    }
    const fixer = findStageThread(stageThreads, singletonStageKey("fixer", 0, entry.round));
    if (
      fixer !== null &&
      fixer.status === "completed" &&
      fixer.verdict === "pass" &&
      fixer.blockers.length === 0
    ) {
      fixed.push(entry.originNodeId);
    }
  }
  for (const record of stageThreads) {
    if (
      (record.stage === "fixer" || record.stage === "recovery_architect") &&
      record.status === "completed" &&
      record.verdict === "pass" &&
      record.blockers.length === 0 &&
      record.nodeId !== null
    ) {
      fixed.push(record.nodeId);
    }
  }
  return uniqueStrings(fixed);
}

function completedPassNodeIds(
  stageThreads: readonly HandoffStageThreadRecord[],
  additionalCompletedNodeIds: readonly string[] = [],
): string[] {
  return uniqueStrings([
    ...stageThreads
      .filter(record =>
        record.stage === "wave_exec" &&
        record.status === "completed" &&
        record.verdict === "pass" &&
        record.nodeId !== null)
      .map(record => record.nodeId as string),
    ...additionalCompletedNodeIds,
  ]);
}

/** Of every wave: a task whose needs are met starts beside the wave before it. */
export function runningWaveNodeIds(stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  return stageThreads
    .filter(record =>
      record.stage === "wave_exec" &&
      record.status === "running" &&
      record.nodeId !== null)
    .map(record => record.nodeId as string);
}

export function progressAfterWaveExecution(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  if (pipeline.routeKind === "research") {
    return completePipelineActions(pipeline, "research completed and reported to the parent thread");
  }
  return requiresStage0Verification(pipeline)
    ? runStage0Actions(pipeline)
    : spawnReviewFanoutActions(pipeline, stageThreads);
}

export function progressWaveExecution(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const tasks = effectiveWaveTasks(pipeline);
  const validationErrors = validateHandoffWaveTaskGraph(tasks);
  if (validationErrors.length > 0) {
    return failPipelineActions(pipeline, "invalid wave task graph: " + validationErrors.join("; "));
  }
  if (tasks.length === 0) {
    return failPipelineActions(pipeline, "no executable wave tasks are available");
  }
  const waveIndexes = [...new Set(tasks.map(task => task.waveIndex))].sort((left, right) => left - right);
  const currentWaveIndex = waveIndexes.includes(pipeline.currentWaveIndex)
    ? pipeline.currentWaveIndex
    : waveIndexes[0]!;
  // Keep only the latest attempt per nodeId so transient retries supersede earlier failed runs.
  const latestWaveRecords = latestWaveRecordsByNode(pipeline, stageThreads);
  const closingFixed = new Set(repairedWaveNodeIds(pipeline, stageThreads));
  const wasClosingFixed = (record: HandoffStageThreadRecord): boolean =>
    record.nodeId !== null && closingFixed.has(record.nodeId);
  const runningNodeIds = runningWaveNodeIds(stageThreads);
  const ownerStop = ownerOnlyStopActions(
    pipeline,
    latestWaveRecords.filter(record =>
      !wasClosingFixed(record) && record.status !== "running" && record.verdict !== "pass"
    ),
    "wave_exec",
    "Wave work",
  );
  if (ownerStop !== null) return ownerStop;
  const blockedRecord = latestWaveRecords.find(record =>
    record.status === "completed" && record.verdict === "blocked" && !wasClosingFixed(record));
  if (blockedRecord !== undefined) {
    if (runningNodeIds.length > 0) {
      return [];
    }
    const blockers = blockedRecord.blockers.length > 0
      ? blockedRecord.blockers
      : [recordFailureReason(blockedRecord)];
    // Auto-recover once when a worker finished cleanly but forgot the structured HANDOFF_STATUS footer.
    const onlyMissingStatus =
      blockers.length === 1 && blockers[0] === MISSING_STATUS_BLOCKER;
    if (
      onlyMissingStatus &&
      repairsSoFar(pipeline, stageThreads, blockedRecord.nodeId) === 0 &&
      mayRepairAgain(pipeline, stageThreads, blockedRecord.nodeId)
    ) {
      return spawnFixerActions(
        pipeline,
        stageThreads,
        pipeline.fixRound + 1,
        ["Worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " ended without handing in a result; verify its workspace diff and report the evidence."],
        MISSING_STATUS_BLOCKER,
        false,
        { nodeId: blockedRecord.nodeId, waveIndex: blockedRecord.waveIndex },
      );
    }
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "Wave worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " reported blocked",
      blockedRecord.nodeId,
    );
  }
  const failedWaveRecord = latestWaveRecords.find(record =>
    !wasClosingFixed(record) &&
    (record.status === "failed" ||
      record.status === "archived" ||
      (record.status === "completed" && record.verdict === "fail")));
  if (failedWaveRecord !== undefined) {
    if (runningNodeIds.length > 0) {
      return [];
    }
    const blockers = uniqueStrings([
      ...failedWaveRecord.blockers,
      ...(failedWaveRecord.blockers.length === 0
        ? ["wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " failed: " + recordFailureReason(failedWaveRecord)]
        : []),
    ]);
    const failedOwnerStop = ownerOnlyStopActions(pipeline, [failedWaveRecord], "wave_exec", "Wave work", () => blockers);
    if (failedOwnerStop !== null) {
      // Remaining human stop: the failed wave needs owner-only input or hit a No-Go boundary.
      return failedOwnerStop;
    }
    if (failedWaveRecord.status === "completed" && mayRepairAgain(pipeline, stageThreads, failedWaveRecord.nodeId)) {
      return spawnFixerActions(
        pipeline,
        stageThreads,
        pipeline.fixRound + 1,
        blockers,
        recordFailureReason(failedWaveRecord),
        false,
        { nodeId: failedWaveRecord.nodeId, waveIndex: failedWaveRecord.waveIndex },
      );
    }
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " did not pass: " + recordFailureReason(failedWaveRecord),
      failedWaveRecord.nodeId,
    );
  }

  const completedNodeIds = completedPassNodeIds(stageThreads, [...closingFixed]);
  // The first wave that is not finished; tasks of later ones may already be done or at work.
  const waveIndex = waveIndexes.find(index => index >= currentWaveIndex &&
    tasks.some(task => task.waveIndex === index && !completedNodeIds.includes(task.nodeId)));
  if (waveIndex === undefined) {
    return progressAfterWaveExecution(pipeline, stageThreads);
  }
  const selected = selectNextWaveTasksToDispatch({
    tasks,
    waveIndex,
    completedNodeIds,
    runningNodeIds,
    maxParallelWorkers: pipeline.maxParallelWorkers,
    pilotFirstRequired: pipeline.pilotFirstRequired,
  });
  if (selected.length === 0 && runningNodeIds.length === 0) {
    return failPipelineActions(pipeline, "wave scheduler made no progress in wave " + String(waveIndex));
  }
  return [
    ...(waveIndex === pipeline.currentWaveIndex ? [] : [{ type: "mark_status" as const, currentWaveIndex: waveIndex }]),
    ...(selected.length === 0 ? [] : [spawnWaveTasksAction({ ...pipeline, currentWaveIndex: waveIndex }, selected)]),
  ];
}

/** Lets the other coders' tasks go on without one that nobody could finish. */
export function waveSetAsideActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string,
  blockers: readonly string[],
): HandoffPlannerAction[] | null {
  const without = setTasksAside(pipeline, [nodeId], blockers);
  if (without === null) return null;
  // Waves run one after another: when this one is empty now, all before it are done.
  const waves = without.pipeline.waveTasks.map(task => task.waveIndex);
  const later = waves.filter(waveIndex => waveIndex >= pipeline.currentWaveIndex);
  const currentWaveIndex = later.length > 0 ? Math.min(...later) : Math.max(...waves);
  const resumed: HandoffPipelineRecord = { ...without.pipeline, stage: "wave_exec", closingRound: 0, currentWaveIndex };
  return [
    {
      type: "mark_status",
      stage: "wave_exec",
      closingRound: 0,
      currentWaveIndex,
      waveTasks: resumed.waveTasks,
      setAside: resumed.setAside ?? [],
      error: null,
    },
    setAsideNotice(pipeline, without.entry),
    ...progressWaveExecution(resumed, stageThreads),
  ];
}
