/** Takes the answers of the reviewers. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { createLogger } from "@/src/shared/logger";
import { GREEN_APPROVAL_NEED } from "../delivery-recovery";
import { namesUncheckedParts } from "../stage0-checks";
import {
  completePipelineActions,
  failPipelineActions,
  humanStopActions,
  recordFailureReason,
} from "./actions";
import { openCardGroups, repairByCardActions } from "./card-repairs";
import { activeClosingRound } from "./closing-rounds";
import { collectReviewEvidence, findingKey, isNotedFinding, numberedBlockersOfRound } from "./findings";
import { isTransientExecutionError, spawnBoundedRetries } from "./infrastructure";
import { runStage0Actions } from "./judge-start";
import { ownerOnlyStopActions, repairsStoppedActions } from "./owner-stops";
import { mayRepairAgain, MOST_REPAIRS_OF_A_CARD } from "./repair-counts";
import {
  canSpawnRecoveryArchitect,
  spawnFixerActions,
  spawnRecoveryArchitectActions,
} from "./repairs";
import { answerIsMissing, effectiveReviewCriticKinds, NO_VERDICT_RETRY_TEXT, spawnReviewersAction } from "./reviewers";
import { findStageThread, requiresStage0Verification, reviewStageKey, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffReviewForm } from "./types";

const log = createLogger("HandoffStateMachine");

/** The run is done, unless this installation wants the owner to say so. */
export function finishGreenActions(pipeline: HandoffPipelineRecord, summary: string): HandoffPlannerAction[] {
  if (pipeline.allowGreenAutoAdvance) return completePipelineActions(pipeline, summary);
  // Remaining human stop: explicit owner configuration disables autonomous green advancement.
  return humanStopActions(
    pipeline, "owner_input", GREEN_APPROVAL_NEED, "Owner approval is required before delivery", GREEN_APPROVAL_NEED, "warn",
  );
}

/** The answers of a round without the questions about findings the owner has accepted earlier: those stop nothing. */
export function reviewsWithOpenQuestions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffStageThreadRecord[] {
  const { records, blockers, suppressed } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const open = new Set(blockers.map(findingKey));
  return records
    .filter(record => record.blockers.length === 0 || record.blockers.some(item => open.has(findingKey(item))))
    // The field belongs to the whole answer. With an accepted finding in it nobody can tell what it was about.
    .map(record => (record.ownerStop ?? null) !== null && record.blockers.some(item => suppressed.includes(item))
      ? { ...record, ownerStop: { reason: "none" as const, need: null } }
      : record);
}

/** Names what a reviewer wrote down that holds nothing: the place only, never the words. */
function logNotedFindings(
  pipeline: HandoffPipelineRecord,
  records: readonly HandoffStageThreadRecord[],
  reviews: ReadonlyMap<string, HandoffReviewForm> | undefined,
): void {
  for (const record of records) {
    for (const finding of [...(reviews?.get(record.threadId)?.noted ?? []), ...record.blockers.filter(isNotedFinding)]) {
      log.debug("review", "Finding is noted and holds nothing (rare_case or outside_change)", {
        runId: pipeline.runId, round: pipeline.fixRound, critic: record.modelRole, place: /[\w./-]+:\d+/.exec(finding)?.[0] ?? null,
      });
    }
  }
}

/** Nothing holds the run: it goes to delivery, but only on files the checks have passed. */
export function reviewedGreenActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  criticKinds: readonly string[],
): HandoffPlannerAction[] {
  let unchecked = false;
  if (requiresStage0Verification(pipeline)) {
    const checks = findStageThread(stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)));
    if (checks === null) return runStage0Actions(pipeline);
    if (checks.status === "running") return [];
    if (checks.status !== "completed" || checks.verdict !== "pass" || checks.blockers.length > 0 || checks.error !== null) {
      return repairsStoppedActions(
        pipeline, checks.blockers.length > 0 ? checks.blockers : [recordFailureReason(checks)],
        "The review found nothing, but the checks of these files have not passed.",
      );
    }
    unchecked = namesUncheckedParts(checks.summary);
  }
  log.info("review", "Review passed; going to delivery without a merge judge", { runId: pipeline.runId, round: pipeline.fixRound, critics: criticKinds });
  return finishGreenActions(
    pipeline,
    "The checks and all reviewers passed: " + criticKinds.join(", ") + "." +
      (unchecked ? " Some parts could not be checked; the checks of the run name them." : ""),
  );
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
  const open = new Set(blockers.map(findingKey));
  const openItemsOf = (record: HandoffStageThreadRecord): string[] =>
    record.blockers.filter(item => open.has(findingKey(item)));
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
    return [spawnReviewersAction(pipeline, missingKinds, [])];
  }
  // A reviewer that ended without a verdict is asked again, there is nothing to repair.
  const missing = records.filter(answerIsMissing);
  const silent = missing.filter(record => record.status === "completed");
  const askedAgain = spawnBoundedRetries(pipeline, stageThreads, silent, () => ({ error: NO_VERDICT_RETRY_TEXT }));
  if (askedAgain.length > 0) {
    return askedAgain;
  }
  // With one reviewer a provider that was busy for a moment must not end the run.
  const retried = spawnBoundedRetries(
    pipeline, stageThreads,
    missing.filter(record => record.status === "failed" && isTransientExecutionError(record.error)),
    record => ({ error: "Transient failure on previous attempt (" + recordFailureReason(record) + "); retrying cleanly." }),
  );
  if (retried.length > 0) {
    return retried;
  }
  if (records.some(record => record.status === "running")) {
    return [];
  }
  // When every reviewer broke off, something else is wrong.
  if (missing.length > 0 && missing.length === records.length && silent.length === 0) {
    const firstFailed = missing[0]!;
    return failPipelineActions(pipeline, "review critic " + firstFailed.modelRole + " ended abnormally: " + recordFailureReason(firstFailed));
  }
  logNotedFindings(pipeline, records, reviews);
  if (missing.length === 0 && clean) {
    return reviewedGreenActions(pipeline, stageThreads, criticKinds);
  }
  // A defect that another reviewer found is repaired first; every reviewer looks again after that.
  const numbered = numberedBlockersOfRound(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds);
  if (blockers.length > 0 && activeClosingRound(pipeline) === 0) {
    const byCard = repairByCardActions(pipeline, stageThreads, MOST_REPAIRS_OF_A_CARD, acceptedFindingIds, reviews);
    if (byCard !== null) return byCard;
    if (canSpawnRecoveryArchitect(pipeline, stageThreads, blockers, null)) {
      return spawnRecoveryArchitectActions(pipeline, numbered);
    }
    // One agent for everything only when nobody can say which card a finding is about: otherwise it would repair cards
    // that had their repairs already.
    if (mayRepairAgain(pipeline, stageThreads, null) &&
      openCardGroups(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds, reviews) === null) {
      return spawnFixerActions(pipeline, stageThreads, pipeline.fixRound + 1, numbered);
    }
  }
  // Nobody reads the change in place of a reviewer who gave no answer.
  const unread = missing.map(record => record.modelRole + " gave no verdict, so nobody has reviewed what it was to read");
  return repairsStoppedActions(
    pipeline,
    // The numbers of the regular rounds say nothing about what a closing round found.
    [...(activeClosingRound(pipeline) > 0 || numbered.length === 0 ? blockers : numbered), ...unread],
    unread.length > 0 ? "The review is not complete." : "Findings stay open after the repairs.",
  );
}
