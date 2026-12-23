/** Who reviews a round, and who still has to start. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { reviewersForRoutePlan, riskTagsOfPaths } from "../route-plan";
import { makeSpawnAction } from "./actions";
import { activeClosingRound } from "./closing-rounds";
import {
  effectivePipelineWorkType,
  handoffReviewCriticKindsForRoute,
  requiresStage0Verification,
  reviewStageKey,
} from "./stage-keys";
import { type HandoffPlannerAction, MISSING_STATUS_BLOCKER } from "./types";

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

/** Kinds that still have to start: nobody is at work on them and nobody has answered. */
export function reviewersToStart(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  const present = reviewersOfCurrentRound(pipeline, stageThreads).filter(record => !answerIsMissing(record));
  return effectiveReviewCriticKinds(pipeline, stageThreads).filter(kind => !present.some(record => record.modelRole === kind));
}

/** Reviewers of the current round. The real change may add some to the route plan; who once reviewed the run stays. */
export function effectiveReviewCriticKinds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[] = [],
): string[] {
  const workType = effectivePipelineWorkType(pipeline);
  if (pipeline.routePlan !== null && pipeline.routePlan !== undefined) {
    return reviewersForRoutePlan(
      pipeline.routePlan, pipeline.reviewChange,
      stageThreads.filter(record => record.stage === "review_fanout").map(record => record.modelRole),
    );
  }
  // Two-Way Door Quick-Loop (ADR-006): low-risk small reversible fixes run a single focused critic
  // instead of a multi-critic fan-out while preserving Stage-0 and Merge Judge safety checks.
  if (pipeline.quickLoopEligible === true && pipeline.routeKind === "fix") {
    return workType === "frontend-design" ? ["visual-critic"] : ["code-critic"];
  }
  const kinds = handoffReviewCriticKindsForRoute(pipeline.routeKind, workType);
  if (!requiresStage0Verification(pipeline) || kinds.includes("code-critic") || kinds.includes("visual-critic")) return kinds;
  const files = [
    ...pipeline.waveTasks.flatMap(task => task.ownsPaths),
    ...(pipeline.reviewChange?.files ?? []).map(file => file.path), ...(pipeline.reviewChange?.otherPaths ?? []),
  ];
  return [...kinds, "code-critic", ...(riskTagsOfPaths(files).length > 0 ? ["security-critic"] : [])];
}
