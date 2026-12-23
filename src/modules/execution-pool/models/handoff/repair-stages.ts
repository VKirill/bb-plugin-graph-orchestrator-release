/** Takes the result of a repair. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { repairedWaveNodeIds } from "@/src/contracts/task-progress";
import { idsOfSetAside, SET_ASIDE_AFTER_REPAIRS } from "../set-aside";
import { humanStopActions, recordFailureReason, spawnSingletonActions } from "./actions";
import { cardRepairsOfRound, progressCardRepairs, repairByCardActions } from "./card-repairs";
import { activeClosingRound, closingRoundOpenItems, closingRoundsUsed } from "./closing-rounds";
import { runStage0Actions, spawnMergeJudgeActions } from "./judge-start";
import { ownerOnlyStopActions } from "./owner-stops";
import { mayRepairAgain, repairsOfOneTask } from "./repair-counts";
import {
  canSpawnRecoveryArchitect,
  closingNoProgressStreak,
  spawnClosingFixerActions,
  spawnFixerActions,
  spawnRecoveryArchitectActions,
} from "./repairs";
import { findStageThread, latestPlanRevisionRound, singletonStageKey } from "./stage-keys";
import { type HandoffPlannerAction, type HandoffTransitionRuntimeContext, MAX_CLOSING_ROUNDS } from "./types";
import { uniqueStrings } from "./verdict-text";
import {
  latestWaveRecordsByNode,
  progressWaveExecution,
  waveClosingRecoveryActions,
  waveSetAsideActions,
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
      return progressCardRepairs(pipeline, stageThreads, ofCards, SET_ASIDE_AFTER_REPAIRS, acceptedFindingIds, reviews);
    }
    const origin = pendingWaveRepair(pipeline, stageThreads);
    // The server stopped between the decision and the start of the agents.
    const byCard = origin !== undefined ? null : repairByCardActions(
      { ...pipeline, fixRound: pipeline.fixRound - 1 }, stageThreads, SET_ASIDE_AFTER_REPAIRS, acceptedFindingIds, reviews,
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
      return waveClosingRecoveryActions(
        pipeline,
        stageThreads,
        fixerItems,
        "Closing fixer for wave node " + (closingEntry.originNodeId ?? "unknown") + " did not pass: " +
          recordFailureReason(record),
        closingEntry.originNodeId ?? null,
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
      const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
        ? "cap_reached" as const
        : closingNoProgressStreak(pipeline, blockers) >= 2
          ? "no_progress" as const
          : null;
      if (stopReason !== null) {
        const reasonText = stopReason === "cap_reached"
          ? "Plan closing recovery stopped because the four-round closing cap was reached with open items remaining: " +
            blockers.slice(0, 4).join("; ")
          : "Plan closing recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
            blockers.slice(0, 4).join("; ");
        return humanStopActions(
          pipeline,
          "no_progress",
          null,
          "Plan revision stopped without progress",
          reasonText,
          "warn",
        ).map((action) =>
          action.type === "mark_status" ? { ...action, stage: closingEntry.originStage! } : action
        );
      }
      return spawnClosingFixerActions(
        pipeline,
        stageThreads,
        blockers,
        recordFailureReason(record),
        { stage: closingEntry.originStage },
      );
    }
    if (record.status === "failed" || record.status === "archived") {
      return spawnMergeJudgeActions(
        pipeline,
        uniqueStrings([
          ...closingRoundOpenItems(pipeline),
          ...record.blockers,
          "closing fixer ended abnormally: " + recordFailureReason(record),
        ]),
      );
    }
    if (record.status === "completed" && !closingPassed) {
      const blockers = closingFixerOpenItems(record);
      const ownerStop = ownerOnlyStopActions(pipeline, [record], "merge_judge", "Closing work", () => blockers);
      if (ownerStop !== null) {
        return ownerStop;
      }
      const stopReason = closingRoundsUsed(pipeline) >= MAX_CLOSING_ROUNDS
        ? "cap_reached" as const
        : closingNoProgressStreak(pipeline, blockers) >= 2
          ? "no_progress" as const
          : null;
      if (stopReason !== null) {
        const reasonText = stopReason === "cap_reached"
          ? "Closing recovery stopped because the four-round closing cap was reached with open items remaining: " +
            blockers.slice(0, 4).join("; ")
          : "Closing recovery stopped because the same open items did not shrink or change for two consecutive closing rounds: " +
            blockers.slice(0, 4).join("; ");
        return humanStopActions(
          pipeline,
          "no_progress",
          null,
          "Autonomous closing rounds stopped without progress",
          reasonText,
          "error",
        ).map((action) =>
          action.type === "mark_status" ? { ...action, stage: "merge_judge" as const } : action
        );
      }
      return spawnClosingFixerActions(
        pipeline,
        stageThreads,
        blockers,
        recordFailureReason(record),
      );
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
    if (record.nodeId !== null) {
      // Wave work agents can continue: hand the node to a closing round instead of failing the run.
      return waveClosingRecoveryActions(
        pipeline,
        stageThreads,
        uniqueStrings([...record.blockers, "fixer for wave node " + record.nodeId + " ended abnormally: " + recordFailureReason(record)]),
        "fixer thread failed at the hard round cap: " + recordFailureReason(record),
        record.nodeId,
      );
    }
    return spawnMergeJudgeActions(
      pipeline,
      uniqueStrings([
        ...record.blockers,
        "fixer thread ended abnormally at the hard round cap: " + recordFailureReason(record),
      ]),
    );
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    if (record.nodeId !== null) {
      const resumedPipeline: HandoffPipelineRecord = { ...pipeline, stage: "wave_exec" };
      return [
        { type: "mark_status", stage: "wave_exec" },
        ...progressWaveExecution(resumedPipeline, stageThreads),
      ];
    }
    return runStage0Actions(pipeline);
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
  const goOnWithout = record.nodeId !== null && repairsOfOneTask(pipeline, stageThreads, record.nodeId) >= SET_ASIDE_AFTER_REPAIRS
    ? waveSetAsideActions(pipeline, stageThreads, record.nodeId, blockers)
    : null;
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, record.nodeId, goOnWithout !== null)) {
    return spawnRecoveryArchitectActions(pipeline, blockers, recordFailureReason(record), waveOrigin);
  }
  if (goOnWithout !== null) return goOnWithout;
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
  if (record.nodeId !== null) {
    // The regular fixer budget is spent but the node is still wave work: keep its origin in a closing round
    // so the repaired node returns to wave execution and dependent tasks still run.
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "fixer budget for wave node " + record.nodeId + " exhausted: " + recordFailureReason(record),
      record.nodeId,
    );
  }
  return spawnMergeJudgeActions(pipeline, blockers);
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
    return runStage0Actions(pipeline);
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
  if (record.nodeId !== null) {
    return waveClosingRecoveryActions(
      pipeline,
      stageThreads,
      blockers,
      "recovery architect for wave node " + record.nodeId + " did not pass: " + recordFailureReason(record),
      record.nodeId,
    );
  }
  return spawnMergeJudgeActions(pipeline, blockers);
}
