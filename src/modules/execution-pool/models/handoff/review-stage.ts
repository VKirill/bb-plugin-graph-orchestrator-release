/** Takes the answers of the reviewers. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { riskTierOfRun } from "../route-plan";
import { SET_ASIDE_AFTER_REPAIRS, tasksWithOpenFindings } from "../set-aside";
import { namesUncheckedParts } from "../stage0-checks";
import {
  completePipelineActions,
  failPipelineActions,
  humanStopActions,
  makeSpawnAction,
  recordFailureReason,
} from "./actions";
import { openCardGroups, repairByCardActions } from "./card-repairs";
import { activeClosingRound } from "./closing-rounds";
import { collectReviewEvidence, numberedBlockersOfRound } from "./findings";
import { spawnBoundedStageRetryActions } from "./infrastructure";
import { spawnMergeJudgeActions } from "./judge-start";
import { reviewSetAsideActions } from "./leaving-cards";
import { ownerOnlyStopActions } from "./owner-stops";
import { mayRepairAgain, repairsOfCard } from "./repair-counts";
import {
  canSpawnRecoveryArchitect,
  spawnFixerActions,
  spawnRecoveryArchitectActions,
} from "./repairs";
import { answerIsMissing, effectiveReviewCriticKinds, NO_VERDICT_RETRY_TEXT } from "./reviewers";
import { findStageThread, requiresStage0Verification, reviewStageKey, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffReviewForm } from "./types";

/**
 * True when a judge could only repeat what the checks and the reviewers said. Text without checks, a check that gave
 * no answer, a reviewer who answered without the form and a change to payments, access, data or deployment still get
 * a second look at the whole.
 */
function nothingLeftToWeigh(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  reviewers: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, HandoffReviewForm> | undefined,
): boolean {
  if (!requiresStage0Verification(pipeline) || riskTierOfRun(pipeline) === "high") return false;
  // A pass read out of free text may be half an answer; only the form says for sure that nothing was found.
  if (!reviewers.every(({ threadId }) => forms?.has(threadId) === true)) return false;
  const checks = findStageThread(stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)));
  return checks !== null && checks.status === "completed" && checks.verdict === "pass" && checks.blockers.length === 0 &&
    checks.error === null && !namesUncheckedParts(checks.summary);
}

/** The run is done, unless this installation wants the owner to say so. */
export function finishGreenActions(pipeline: HandoffPipelineRecord, summary: string): HandoffPlannerAction[] {
  if (pipeline.allowGreenAutoAdvance) return completePipelineActions(pipeline, summary);
  const approvalNeed = "Owner approval is required because green auto-advance is disabled for this installation.";
  // Remaining human stop: explicit owner configuration disables autonomous green advancement.
  return humanStopActions(
    pipeline, "owner_input", approvalNeed, "Owner approval is required before delivery", approvalNeed, "warn",
  );
}

/** The answers of a round without the questions about findings the owner has accepted earlier: those stop nothing. */
export function reviewsWithOpenQuestions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffStageThreadRecord[] {
  const { records, blockers, suppressed } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  return records
    .filter(record => record.blockers.length === 0 || record.blockers.some(item => blockers.includes(item)))
    // The field belongs to the whole answer. With an accepted finding in it nobody can tell what it was about.
    .map(record => (record.ownerStop ?? null) !== null && record.blockers.some(item => suppressed.includes(item))
      ? { ...record, ownerStop: { reason: "none" as const, need: null } }
      : record);
}

export function progressReviewFanout(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
  reviews?: ReadonlyMap<string, HandoffReviewForm>,
): HandoffPlannerAction[] {
  const criticKinds = effectiveReviewCriticKinds(pipeline, stageThreads);
  if (criticKinds.length === 0) {
    return completePipelineActions(pipeline, "route completed without a review fanout");
  }
  const { records, blockers, clean } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const openItemsOf = (record: HandoffStageThreadRecord): string[] =>
    record.blockers.filter(item => blockers.includes(item));
  const reviewOwnerStop = ownerOnlyStopActions(
    pipeline,
    reviewsWithOpenQuestions(pipeline, stageThreads, acceptedFindingIds),
    "review_fanout",
    "Review",
    openItemsOf,
  );
  if (reviewOwnerStop !== null) {
    return reviewOwnerStop;
  }
  const missingKinds = criticKinds.filter(criticKind =>
    findStageThread(stageThreads, reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline))) === null);
  if (missingKinds.length > 0) {
    return [makeSpawnAction("review_fanout", pipeline, missingKinds.map(criticKind => ({
      stageKey: reviewStageKey(criticKind, pipeline.fixRound, activeClosingRound(pipeline)),
      role: "critic" as const,
      modelRole: criticKind,
      title: pipeline.title + " — " + criticKind,
      waveIndex: null,
      nodeId: null,
      promptContext: { criticKind },
    })))];
  }
  // A reviewer that ended without a verdict is asked again, there is nothing to repair.
  const missing = records.filter(answerIsMissing);
  const silent = missing.filter(record => record.status === "completed");
  const askedAgain = silent.flatMap(record => spawnBoundedStageRetryActions(
    pipeline, stageThreads, record,
    NO_VERDICT_RETRY_TEXT,
  ) ?? []);
  if (askedAgain.length > 0) {
    return askedAgain;
  }
  if (records.some(record => record.status === "running")) {
    return [];
  }
  // When every reviewer broke off, something else is wrong. Reviewers that only stay silent leave it to the judge.
  if (missing.length > 0 && missing.length === records.length && silent.length === 0) {
    const firstFailed = missing[0]!;
    return failPipelineActions(pipeline, "review critic " + firstFailed.modelRole + " ended abnormally: " + recordFailureReason(firstFailed));
  }
  // A defect that another reviewer found is repaired first; every reviewer looks again after that.
  const repairs = activeClosingRound(pipeline) === 0 && pipeline.routeKind !== "docs";
  const numbered = numberedBlockersOfRound(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds);
  const byCard = repairs && blockers.length > 0
    ? repairByCardActions(pipeline, stageThreads, SET_ASIDE_AFTER_REPAIRS, acceptedFindingIds, reviews)
    : null;
  // One agent for everything only when nobody can say which card a finding is about: otherwise it would repair cards
  // that had their repairs already.
  const atOnce = (): HandoffPlannerAction[] | null => repairs && mayRepairAgain(pipeline, stageThreads, null) &&
    openCardGroups(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds, reviews) === null
    ? spawnFixerActions(pipeline, stageThreads, pipeline.fixRound + 1, numbered)
    : null;
  if (missing.length > 0 && blockers.length > 0) {
    return byCard ?? atOnce() ?? spawnMergeJudgeActions(pipeline);
  }
  if (missing.length > 0) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (pipeline.routeKind === "docs" || clean) {
    return nothingLeftToWeigh(pipeline, stageThreads, records, reviews)
      ? finishGreenActions(pipeline, "The checks and all reviewers passed: " + criticKinds.join(", ") + ".")
      : spawnMergeJudgeActions(pipeline);
  }
  if (byCard !== null) return byCard;
  const stuck = tasksWithOpenFindings(records.map(record => ({ record, openItems: openItemsOf(record) })), reviews);
  if (stuck !== null && stuck.every(id => repairsOfCard(pipeline, stageThreads, id) >= SET_ASIDE_AFTER_REPAIRS)) {
    // The numbers of the regular rounds say nothing about what a closing round found.
    const why = activeClosingRound(pipeline) > 0 ? blockers : numbered;
    const goOn = reviewSetAsideActions(pipeline, stageThreads, stuck, why);
    if (goOn !== null) return goOn;
  }
  if (activeClosingRound(pipeline) > 0) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, null)) {
    return spawnRecoveryArchitectActions(pipeline, numbered);
  }
  return atOnce() ?? spawnMergeJudgeActions(pipeline);
}
