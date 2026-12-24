/** Coding: starts the tasks and takes their results. */
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { lastWorkOnTask, repairedWaveNodeIds } from "@/src/contracts/task-progress";
import { idsOfSetAside } from "../set-aside";
import {
  completePipelineActions,
  failPipelineActions,
  makeSpawnAction,
  recordFailureReason,
} from "./actions";
import { runStage0Actions } from "./judge-start";
import { ownerOnlyStopActions, repairsStoppedActions } from "./owner-stops";
import { mayRepairAgain, repairsSoFar } from "./repair-counts";
import { spawnFixerActions } from "./repairs";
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
import { type HandoffPlannerAction, MISSING_STATUS_BLOCKER } from "./types";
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

/** A card that cannot be repaired any more stops the run where the owner can let the other cards go on. */
export function waveRepairsStoppedActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[],
  why: string,
): HandoffPlannerAction[] {
  return repairsStoppedActions(pipeline, blockers, why).map((action) =>
    action.type === "mark_status" ? { ...action, stage: "wave_exec" as const } : action);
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

/** What stands in the way of a task, by whoever worked on it last. What was asked has been answered by now. */
function openItemsOfTask(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[], record: HandoffStageThreadRecord): string[] {
  const last = (record.nodeId === null ? undefined : lastWorkOnTask(pipeline, stageThreads, record.nodeId)) ?? record;
  const asked = last.ownerStop?.need ?? null;
  return uniqueStrings([...(asked === null ? [] : [asked]), ...(last === record ? [] : last.blockers), ...record.blockers]);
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
    const open = openItemsOfTask(pipeline, stageThreads, blockedRecord);
    const blockers = open.length > 0 ? open : [recordFailureReason(blockedRecord)];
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
    const blocked = "Wave worker " + (blockedRecord.nodeId ?? blockedRecord.stageKey) + " reported blocked";
    if (mayRepairAgain(pipeline, stageThreads, blockedRecord.nodeId)) {
      return spawnFixerActions(
        pipeline, stageThreads, pipeline.fixRound + 1, blockers, blocked, false,
        { nodeId: blockedRecord.nodeId, waveIndex: blockedRecord.waveIndex },
      );
    }
    return waveRepairsStoppedActions(pipeline, blockers, blocked + " and has no repair left.");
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
      ...openItemsOfTask(pipeline, stageThreads, failedWaveRecord),
      ...(failedWaveRecord.blockers.length === 0
        ? ["wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " failed: " + recordFailureReason(failedWaveRecord)]
        : []),
    ]);
    const failedOwnerStop = ownerOnlyStopActions(pipeline, [failedWaveRecord], "wave_exec", "Wave work", () => blockers);
    if (failedOwnerStop !== null) {
      // Remaining human stop: the failed wave needs owner-only input or hit a No-Go boundary.
      return failedOwnerStop;
    }
    if (mayRepairAgain(pipeline, stageThreads, failedWaveRecord.nodeId)) {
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
    return waveRepairsStoppedActions(
      pipeline,
      blockers,
      "Wave worker " + (failedWaveRecord.nodeId ?? failedWaveRecord.stageKey) + " did not pass and has no repair left.",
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
