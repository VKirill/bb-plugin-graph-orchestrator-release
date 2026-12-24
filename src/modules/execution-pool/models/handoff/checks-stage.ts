/** The automatic checks and what follows from their result. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import {
  classifyStage0Failure,
  ENVIRONMENT_BLOCKER_PREFIX,
  isMachineFaultBlocker,
} from "../autonomy-and-feedback";
import { changeStayedTiny } from "../route-plan";
import { namesUncheckedParts, ranNoProjectCheck } from "../stage0-checks";
import {
  completePipelineActions,
  failPipelineActions,
  humanStopActions,
} from "./actions";
import { activeClosingRound, closingRoundOpenItems } from "./closing-rounds";
import { repairsStoppedActions } from "./owner-stops";
import { mayRepairAgain } from "./repair-counts";
import {
  canSpawnRecoveryArchitect,
  spawnFixerActions,
  spawnRecoveryArchitectActions,
} from "./repairs";
import { progressReviewFanout } from "./review-stage";
import { effectiveReviewCriticKinds, reviewersToStart, spawnReviewersAction } from "./reviewers";
import { findStageThread, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffPlannerEvent, HandoffTransitionRuntimeContext } from "./types";
import { uniqueStrings } from "./verdict-text";

/** Written into the summary of checks that changed files while reviewers were already reading them. */
export const EARLY_REVIEW_DROPPED_LINE = "STAGE0 early-review=dropped reason=files-changed-during-checks";

/**
 * Reviewers read the same files the checks run on, so they need not wait for them. Their answers count only when
 * the checks pass and leave the files as they were; the driver sees to that. After a check that failed once by
 * chance, or in a run whose checks write into its files, they wait as before.
 */
function earlyReviewActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  directQuickLoopDelivery: boolean,
): HandoffPlannerAction[] {
  if (pipeline.stage !== "stage0_verify" || mayEndWithoutReview(pipeline, stageThreads, directQuickLoopDelivery)) return [];
  const checks = stageThreads.filter(record => record.stage === "stage0_verify");
  if (checks.some(record => (record.summary ?? "").includes(EARLY_REVIEW_DROPPED_LINE)) ||
    checks.some(record => record.status === "running" && record.stageKey !== baseStageKeyOf(record.stageKey))) return [];
  const kinds = reviewersToStart(pipeline, stageThreads);
  return kinds.length === 0
    ? []
    : [spawnReviewersAction(pipeline, kinds, activeClosingRound(pipeline) > 0 ? closingRoundOpenItems(pipeline) : [])];
}

/** A tiny change of a kind that has earned it is delivered after green checks alone. */
function mayEndWithoutReview(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  directQuickLoopDelivery: boolean,
): boolean {
  return directQuickLoopDelivery &&
    activeClosingRound(pipeline) === 0 &&
    // Nobody has looked at how the rest does without a task that left.
    (pipeline.setAside ?? []).length === 0 &&
    // Once a reviewer looked at the run, its findings need an answer.
    !stageThreads.some(candidate => candidate.stage === "review_fanout") &&
    (pipeline.routePlan === null || pipeline.routePlan === undefined ||
      changeStayedTiny(pipeline.routePlan, pipeline.reviewChange)) &&
    pipeline.quickLoopEligible === true &&
    pipeline.routeKind === "fix" &&
    pipeline.allowGreenAutoAdvance;
}

export function progressStage0Verify(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  runtimeContext: HandoffTransitionRuntimeContext = {},
): HandoffPlannerAction[] {
  const directQuickLoopDelivery = runtimeContext.directQuickLoopDelivery === true;
  if (event.type === "stage0.started") return earlyReviewActions(pipeline, stageThreads, directQuickLoopDelivery);
  const stageKey = singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null && event.type !== "stage0.completed") {
    return [{
      type: "run_host_stage0",
      stageKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }

  let ok = record?.status === "completed" && record.verdict === "pass" && record.blockers.length === 0;
  let blockers = record?.blockers ?? [];
  let error = record?.error ?? undefined;
  if (event.type === "stage0.completed") {
    ok = event.ok && (event.blockers ?? []).length === 0 && event.error === undefined;
    blockers = event.blockers ?? [];
    error = event.error;
  }
  if (error !== undefined && error.startsWith("stage0_unavailable")) {
    return failPipelineActions(pipeline, error);
  }
  if (ok) {
    const summary = event.type === "stage0.completed" ? event.summary : record?.summary;
    if (mayEndWithoutReview(pipeline, stageThreads, directQuickLoopDelivery) &&
      !namesUncheckedParts(summary) && !ranNoProjectCheck(summary)) {
      return completePipelineActions(
        pipeline,
        "Earned two-way-door quick-loop passed Stage-0 cleanly; delivered without redundant review ceremony.",
      );
    }
    const reviewing: HandoffPipelineRecord = { ...pipeline, stage: "review_fanout" };
    // Answers from before these checks count only where the files were compared with those the reviewers read.
    const kinds = pipeline.runWorkspace?.mode === "own"
      ? reviewersToStart(reviewing, stageThreads)
      : effectiveReviewCriticKinds(reviewing, stageThreads);
    if (kinds.length === 0) {
      // All of them started with the checks. Whoever is still reading takes the run on with the answer.
      return [
        { type: "mark_status", stage: "review_fanout" },
        ...progressReviewFanout(reviewing, stageThreads, runtimeContext.acceptedFindingIds, runtimeContext.reviews),
      ];
    }
    return [
      { type: "mark_status", stage: "review_fanout" },
      spawnReviewersAction(reviewing, kinds, activeClosingRound(pipeline) > 0 ? closingRoundOpenItems(pipeline) : []),
    ];
  }
  const effectiveBlockers = uniqueStrings([
    ...blockers,
    ...(error === undefined ? [] : [error]),
    ...(blockers.length === 0 && error === undefined ? ["Stage-0 verification did not pass"] : []),
  ]);
  // CI Failure Classifier (ADR-006 / Sonar Gitar): auto-retry flaky Stage-0 once before waking a fixer.
  const failureKind = classifyStage0Failure(effectiveBlockers, error);
  const retryKey = stageKey + ":retry1";
  const alreadyRetriedStage0 = stageThreads.some((r) => r.stageKey === retryKey);
  const comparedWithStartingCode = effectiveBlockers.some((item) => item.startsWith(ENVIRONMENT_BLOCKER_PREFIX));
  if ((failureKind === "flaky_test" || (failureKind === "infra_ci" && !comparedWithStartingCode)) && !alreadyRetriedStage0) {
    return [{
      type: "run_host_stage0",
      stageKey: retryKey,
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    }];
  }
  if (failureKind === "infra_ci") {
    // No agent can repair the machine, so none is started; `continue` runs the same checks again.
    const need = "The checks cannot run on this machine. Repair that" +
      (pipeline.workspaceRoot === null ? "" : " in " + pipeline.workspaceRoot) +
      " and continue the run: it repeats the checks. " +
      effectiveBlockers.map((item) => item.replace(ENVIRONMENT_BLOCKER_PREFIX, "")).join(" | ");
    const bounded = need.length <= 1000 ? need : need.slice(0, 997) + "...";
    return humanStopActions(
      pipeline, "infrastructure_offline", bounded, "The checks cannot run on this machine", bounded, "error",
    );
  }
  // Faults of the machine stay in the evidence, but a fixer gets only what it can repair.
  const codeBlockers = effectiveBlockers.filter((item) => !isMachineFaultBlocker(item));
  if (activeClosingRound(pipeline) > 0) {
    return repairsStoppedActions(
      pipeline,
      uniqueStrings([...closingRoundOpenItems(pipeline), ...effectiveBlockers]),
      "The checks still fail after the repair.",
    );
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, codeBlockers, null)) {
    return spawnRecoveryArchitectActions(pipeline, codeBlockers, error);
  }
  if (mayRepairAgain(pipeline, stageThreads, null)) {
    return spawnFixerActions(pipeline, stageThreads, pipeline.fixRound + 1, codeBlockers, error);
  }
  return repairsStoppedActions(pipeline, effectiveBlockers, "The checks still fail after the repairs.");
}
