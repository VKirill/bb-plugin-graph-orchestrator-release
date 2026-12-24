/** Takes the result of a repair. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { repairedWaveNodeIds } from "@/src/contracts/task-progress";
import { idsOfSetAside } from "../set-aside";
import { recordFailureReason, spawnSingletonActions } from "./actions";
import { cardRepairsOfRound, progressCardRepairs, repairByCardActions } from "./card-repairs";
import { activeClosingRound, closingRoundOpenItems } from "./closing-rounds";
import { runStage0Actions } from "./judge-start";
import { ownerOnlyStopActions, repairsStoppedActions } from "./owner-stops";
import { mayRepairAgain, MOST_REPAIRS_OF_A_CARD } from "./repair-counts";
import {
  canSpawnRecoveryArchitect,
  spawnFixerActions,
  spawnRecoveryArchitectActions,
} from "./repairs";
import { findStageThread, latestPlanRevisionRound, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffTransitionRuntimeContext } from "./types";
import { uniqueStrings } from "./verdict-text";
import {
  latestWaveRecordsByNode,
  progressAfterWaveExecution,
  progressWaveExecution,
  waveRepairsStoppedActions,
} from "./wave-stage";

function closingFixerOpenItems(record: HandoffStageThreadRecord): string[] {
  return uniqueStrings([
    ...record.blockers,
    ...(record.status === "failed" || record.status === "archived"
      ? ["closing fixer ended abnormally: " + recordFailureReason(record)]
      : record.blockers.length === 0
        ? [recordFailureReason(record)]
        : []),
  ]);
}

function pendingWaveRepair(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord | undefined {
  const repaired = new Set([...repairedWaveNodeIds(pipeline, stageThreads), ...idsOfSetAside(pipeline)]);
  const pending = (record: HandoffStageThreadRecord): boolean =>
    record.nodeId !== null && !repaired.has(record.nodeId) &&
    record.status !== "running" && record.verdict !== "pass";
  const previous = findStageThread(stageThreads, singletonStageKey("fixer", pipeline.fixRound - 1));
  if (previous !== null && pending(previous)) {
    return previous;
  }
  const workers = latestWaveRecordsByNode(pipeline, stageThreads).filter(pending);
  return workers.find(worker => worker.verdict === "blocked") ?? workers[0];
}

export function progressFixer(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  { acceptedFindingIds, reviews }: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("fixer", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    if (activeClosingRound(pipeline) > 0) {
      return spawnFixerActions(
        pipeline,
        stageThreads,
        pipeline.fixRound,
        closingRoundOpenItems(pipeline),
        undefined,
        true,
        undefined,
        activeClosingRound(pipeline),
      );
    }
    const ofCards = cardRepairsOfRound(stageThreads, pipeline.fixRound);
    if (ofCards.length > 0) {
      return progressCardRepairs(pipeline, stageThreads, ofCards, MOST_REPAIRS_OF_A_CARD, acceptedFindingIds, reviews);
    }
    const origin = pendingWaveRepair(pipeline, stageThreads);
    // The server stopped between the decision and the start of the agents.
    const byCard = origin !== undefined ? null : repairByCardActions(
      { ...pipeline, fixRound: pipeline.fixRound - 1 }, stageThreads, MOST_REPAIRS_OF_A_CARD, acceptedFindingIds, reviews,
    );
    if (byCard !== null) return byCard;
    return spawnFixerActions(
      pipeline, stageThreads, pipeline.fixRound, origin?.blockers ?? [],
      origin && recordFailureReason(origin),
      origin?.stage === "fixer" && (origin.status === "failed" || origin.status === "archived"),
      origin,
    );
  }
  if (record.status === "running") {
    return [];
  }
  if (activeClosingRound(pipeline) > 0) {
    const closingEntry = (pipeline.closingHistory ?? []).find((entry) => entry.round === activeClosingRound(pipeline));
    const closingPassed =
      record.status === "completed" &&
      record.verdict === "pass" &&
      record.blockers.length === 0;
    if (closingEntry?.originStage === "wave_exec") {
      if (closingPassed) {
        const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec", closingRound: 0 };
        return [
          { type: "mark_status", stage: "wave_exec", closingRound: 0 },
          ...progressWaveExecution(resumedPipeline, stageThreads),
        ];
      }
      // The closing fixer's own report is the newest evidence for this node: its new items or owner-only
      // needs must drive the next step instead of the original worker's stale blockers.
      const fixerItems = closingFixerOpenItems(record);
      const waveOwnerStop = ownerOnlyStopActions(pipeline, [record], "wave_exec", "Wave work", () => fixerItems);
      if (waveOwnerStop !== null) {
        // Remaining human stop: the wave closing fixer needs owner-only input or hit a No-Go boundary.
        return waveOwnerStop;
      }
      return waveRepairsStoppedActions(
        pipeline,
        fixerItems,
        "The closing repair of wave node " + (closingEntry.originNodeId ?? "unknown") + " did not pass.",
      );
    }
    if (closingEntry?.originStage === "spec_architect" || closingEntry?.originStage === "plan_critic") {
      if (closingPassed) {
        const nextPlanRound = latestPlanRevisionRound(stageThreads) + 1;
        const resumedPipeline: HandoffPipelineRecord = {
          ...pipeline,
          stage: "spec_architect",
          closingRound: 0,
        };
        return [
          {
            type: "mark_status",
            stage: "spec_architect",
            closingRound: 0,
            error: null,
          },
          ...spawnSingletonActions(
            resumedPipeline,
            "spec_architect",
            "pm-readonly",
            "spec-architect",
            nextPlanRound,
            {
              planRevisionRound: nextPlanRound,
              ...(closingEntry.openItems.length > 0 ? { blockers: closingEntry.openItems } : {}),
            },
          ),
        ];
      }
      const blockers = closingFixerOpenItems(record);
      const planOwnerStop = ownerOnlyStopActions(pipeline, [record], closingEntry.originStage, "Plan", () => blockers);
      if (planOwnerStop !== null) return planOwnerStop;
      return repairsStoppedActions(pipeline, blockers, "The plan is still open after the closing repair.")
        .map((action) => action.type === "mark_status" ? { ...action, stage: closingEntry.originStage! } : action);
    }
    if (record.status === "failed" || record.status === "archived") {
      return repairsStoppedActions(
        pipeline,
        uniqueStrings([...closingRoundOpenItems(pipeline), ...record.blockers]),
        "The closing repair ended abnormally: " + recordFailureReason(record),
      );
    }
    if (!closingPassed) {
      const blockers = closingFixerOpenItems(record);
      return ownerOnlyStopActions(pipeline, [record], "fixer", "Closing work", () => blockers) ??
        repairsStoppedActions(pipeline, blockers, "Items stay open after the closing repair.");
    }
    return runStage0Actions(pipeline);
  }
  const waveOrigin = record.nodeId === null ? undefined : { nodeId: record.nodeId, waveIndex: record.waveIndex };
  if (record.status === "failed" || record.status === "archived") {
    if (mayRepairAgain(pipeline, stageThreads, record.nodeId)) {
      return spawnFixerActions(
        pipeline,
        stageThreads,
        pipeline.fixRound + 1,
        record.blockers,
        recordFailureReason(record),
        true,
        { nodeId: record.nodeId, waveIndex: record.waveIndex },
      );
    }
    const brokeOff = uniqueStrings([...record.blockers, "fixer ended abnormally: " + recordFailureReason(record)]);
    return record.nodeId !== null
      ? waveRepairsStoppedActions(pipeline, brokeOff, "The repair of wave node " + record.nodeId + " broke off and no repair is left.")
      : repairsStoppedActions(pipeline, brokeOff, "The repair broke off and no repair is left.");
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    if (record.nodeId !== null) {
      const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec" };
      return [
        { type: "mark_status", stage: "wave_exec" },
        ...progressWaveExecution(resumedPipeline, stageThreads),
      ];
    }
    return progressAfterWaveExecution(pipeline, stageThreads);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["fixer did not return a passing verdict"]),
  ]);
  const fixerOwnerStop = ownerOnlyStopActions(
    pipeline,
    [record],
    record.nodeId === null ? "fixer" : "wave_exec",
    record.nodeId === null ? "Fix" : "Wave work",
    () => blockers,
  );
  if (fixerOwnerStop !== null) {
    // Remaining human stop: the fixer reported owner-only input or a No-Go boundary.
    return fixerOwnerStop;
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, record.nodeId)) {
    return spawnRecoveryArchitectActions(pipeline, blockers, recordFailureReason(record), waveOrigin);
  }
  if (mayRepairAgain(pipeline, stageThreads, record.nodeId)) {
    return spawnFixerActions(
      pipeline,
      stageThreads,
      pipeline.fixRound + 1,
      blockers,
      recordFailureReason(record),
      false,
      { nodeId: record.nodeId, waveIndex: record.waveIndex },
    );
  }
  return record.nodeId !== null
    ? waveRepairsStoppedActions(pipeline, blockers, "Wave node " + record.nodeId + " has no repair left.")
    : repairsStoppedActions(pipeline, blockers, "Items stay open after the repairs.");
}

export function progressRecoveryArchitect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("recovery_architect", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    const origin = pendingWaveRepair(pipeline, stageThreads);
    return spawnRecoveryArchitectActions(pipeline, origin?.blockers ?? [], origin && recordFailureReason(origin), origin);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status === "completed" && record.verdict === "pass" && record.blockers.length === 0) {
    if (record.nodeId !== null) {
      // Wave-origin recovery repaired its node; resume unfinished waves before Stage-0.
      const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec" };
      return [
        { type: "mark_status", stage: "wave_exec" },
        ...progressWaveExecution(resumedPipeline, stageThreads),
      ];
    }
    return progressAfterWaveExecution(pipeline, stageThreads);
  }
  const blockers = uniqueStrings([
    ...record.blockers,
    ...(record.verdict === "pass" ? [] : ["recovery architect could not resolve automatically: " + recordFailureReason(record)]),
  ]);
  const recoveryOwnerStop = ownerOnlyStopActions(
    pipeline,
    [record],
    record.nodeId === null ? "recovery_architect" : "wave_exec",
    record.nodeId === null ? "Recovery" : "Wave work",
    () => blockers,
  );
  if (recoveryOwnerStop !== null) {
    // Remaining human stop: recovery needs owner-only input or hit a No-Go boundary.
    return recoveryOwnerStop;
  }
  return record.nodeId !== null
    ? waveRepairsStoppedActions(pipeline, blockers, "The recovery architect for wave node " + record.nodeId + " did not pass.")
    : repairsStoppedActions(pipeline, blockers, "The recovery architect did not pass.");
}
