/** Who reviews a round, and who still has to start. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { createLogger } from "@/src/shared/logger";
import { reviewersForRoutePlan, UNIFIED_CODE_CRITIC } from "../route-plan";
import { makeSpawnAction } from "./actions";
import { activeClosingRound } from "./closing-rounds";
import {
  effectivePipelineWorkType,
  handoffReviewCriticKindsForRoute,
  requiresStage0Verification,
  reviewStageKey,
} from "./stage-keys";
import { type HandoffPlannerAction, MISSING_STATUS_BLOCKER } from "./types";

const log = createLogger("HandoffStateMachine");

/** Whoever broke off or ended without a verdict said nothing about the code. */
export function answerIsMissing(record: HandoffStageThreadRecord): boolean {
  return record.status === "failed" || record.status === "archived" ||
    (record.status === "completed" && record.blockers.length === 1 && record.blockers[0] === MISSING_STATUS_BLOCKER);
}

export const NO_VERDICT_RETRY_TEXT = "The previous attempt ended without all of the required structured lines, so it has no result. " +
  "Do the review and end with exactly those lines.";

export function spawnReviewersAction(
  pipeline: HandoffPipelineRecord,
  criticKinds: readonly string[],
  blockers: readonly string[],
): HandoffPlannerAction {
  log.info("review", "Reviewers chosen for this round", { runId: pipeline.runId, round: pipeline.fixRound, critics: criticKinds });
  return makeSpawnAction("review_fanout", pipeline, criticKinds.map(criticKind => ({
    stageKey: reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline)),
    role: "critic" as const,
    modelRole: criticKind,
    title: pipeline.title + " — " + criticKind,
    waveIndex: null,
    nodeId: null,
    promptContext: { criticKind, blockers },
  })));
}

export function spawnReviewFanoutActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  blockers: readonly string[] = [],
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "review_fanout" },
    spawnReviewersAction(pipeline, effectiveReviewCriticKinds(pipeline, stageThreads), blockers),
  ];
}

/** The reviewers of the current round. While the stage is still stage0_verify they are those that started early. */
export function reviewersOfCurrentRound(
  pipeline: Pick<HandoffPipelineRecord, "fixRound" | "closingRound">,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord[] {
  return stageThreads.filter(record => record.stage === "review_fanout" &&
    baseStageKeyOf(record.stageKey) === reviewStageKey(record.modelRole, pipeline.fixRound, pipeline.closingRound ?? 0));
}

/**
 * The stored change file when a reviewer has answered on it in an earlier round, else null. Only such files may be
 * left out of the next patch: what nobody has read has to be shown again.
 */
export function reviewedChangeBefore(
  pipeline: Pick<HandoffPipelineRecord, "reviewChange">,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: string,
): HandoffPipelineRecord["reviewChange"] {
  const change = pipeline.reviewChange ?? null;
  if (change === null || change.round === round) return null;
  const wasRead = stageThreads.some(record => record.stage === "review_fanout" && record.status === "completed" &&
    !answerIsMissing(record) && record.stageKey.startsWith("review_fanout:" + change.round + ":"));
  return wasRead ? change : null;
}

/** Kinds that still have to start: nobody is at work on them and nobody has answered. */
export function reviewersToStart(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  const present = reviewersOfCurrentRound(pipeline, stageThreads).filter(record => !answerIsMissing(record));
  return effectiveReviewCriticKinds(pipeline, stageThreads).filter(kind => !present.some(record => record.modelRole === kind));
}

/** Reviewers of the current round: one critic, or whoever an earlier version had start on this run. */
export function effectiveReviewCriticKinds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): string[] {
  const reviewed = stageThreads.filter(record => record.stage === "review_fanout").map(record => record.modelRole);
  if (pipeline.routePlan !== null && pipeline.routePlan !== undefined) {
    return reviewersForRoutePlan(pipeline.routePlan, pipeline.reviewChange, reviewed);
  }
  if (reviewed.length > 0) return [...new Set(reviewed)];
  // A plan made for texts that changes code is read like code.
  return requiresStage0Verification(pipeline)
    ? [UNIFIED_CODE_CRITIC]
    : handoffReviewCriticKindsForRoute(pipeline.routeKind, effectivePipelineWorkType(pipeline));
}
