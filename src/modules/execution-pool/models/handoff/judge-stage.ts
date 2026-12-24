/** Takes the answer of the judge. No new run asks one; a run that an earlier version left here ends through it. */
import type {
  HandoffMergeLane,
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { failPipelineActions, humanStopActions, recordFailureReason } from "./actions";
import { activeClosingRound } from "./closing-rounds";
import { collectReviewEvidence } from "./findings";
import { spawnBoundedStageRetryActions } from "./infrastructure";
import { spawnMergeJudgeActions } from "./judge-start";
import { firstOwnerNeed, inferStopReasonFromItems, openItemsForTheOwner, repairsStoppedActions } from "./owner-stops";
import { finishGreenActions } from "./review-stage";
import { answerIsMissing, NO_VERDICT_RETRY_TEXT } from "./reviewers";
import { findStageThread, requiresStage0Verification, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffPlannerEvent } from "./types";
import { uniqueStrings } from "./verdict-text";

function derivedMergeLane(record: HandoffStageThreadRecord): HandoffMergeLane {
  if (record.mergeLane !== null) {
    return record.mergeLane;
  }
  if (record.verdict === "pass" && record.blockers.length === 0) {
    return "green";
  }
  if (record.verdict === "blocked") {
    return "yellow";
  }
  return "red";
}

export function progressMergeJudge(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey("merge_judge", pipeline.fixRound, activeClosingRound(pipeline));
  const record = findStageThread(stageThreads, stageKey);
  if (record === null) {
    return spawnMergeJudgeActions(pipeline);
  }
  if (record.status === "running") {
    return [];
  }
  if (record.status !== "completed") {
    if (event.type === "manual.resume") {
      // The retry may have failed to spawn before its row was inserted.
      const retry = spawnBoundedStageRetryActions(pipeline, stageThreads, record, recordFailureReason(record));
      if (retry !== null) return retry;
    }
    return failPipelineActions(pipeline, "merge judge ended abnormally: " + recordFailureReason(record));
  }
  if (answerIsMissing(record)) {
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, NO_VERDICT_RETRY_TEXT) ??
      failPipelineActions(pipeline, "the merge judge ended without a verdict every time");
  }
  const lane = derivedMergeLane(record);
  const currentRoundReview = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const hasUnresolvedCriticBlockers =
    currentRoundReview.records.length > 0 && !currentRoundReview.clean;
  const laneSummary = hasUnresolvedCriticBlockers && lane === "green"
    ? "judge returned green, but same-round review critics still have unresolved blockers: " +
      currentRoundReview.blockers.slice(0, 3).join("; ")
    : (record.summary ?? "merge verdict is not green");
  const stage0Required = requiresStage0Verification(pipeline);
  const currentRoundStage0 = stage0Required
    ? findStageThread(stageThreads, singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)))
    : null;
  const stage0VerificationPassed = !stage0Required ||
    (currentRoundStage0 !== null &&
      currentRoundStage0.status === "completed" &&
      currentRoundStage0.verdict === "pass" &&
      currentRoundStage0.blockers.length === 0 &&
      currentRoundStage0.error === null);
  const stage0OpenItems = stage0VerificationPassed
    ? []
    : ["Current-round Stage-0 verification has not passed; rerun it in the pipeline workspace and record its exit-code evidence before acceptance."];
  const openItemsFromEvidence = uniqueStrings([
    ...stage0OpenItems,
    ...record.blockers,
    ...(hasUnresolvedCriticBlockers ? currentRoundReview.blockers : []),
  ]);
  const openItems = openItemsFromEvidence.length > 0
    ? openItemsFromEvidence
    : [
        "Resolve " + lane + " merge verdict: " +
          (record.summary !== null && record.summary.trim() !== ""
            ? record.summary.replace(/\s+/g, " ").trim()
            : "rerun the missing verification checks and record their evidence"),
      ];
  const stopReason = record.ownerStop?.reason ?? pipeline.humanStopReason ?? inferStopReasonFromItems(openItems);
  const ownerNeed = record.ownerStop?.need ?? pipeline.ownerNeed ?? firstOwnerNeed(openItems, null) ?? laneSummary;

  if (stopReason === "owner_input" || stopReason === "no_go") {
    // Remaining human stop: the judge identified owner-only input or a No-Go boundary.
    return humanStopActions(
      pipeline,
      stopReason,
      ownerNeed,
      stopReason === "no_go" ? "No-Go boundary needs the owner" : "Owner input is needed to continue",
      ownerNeed + openItemsForTheOwner(uniqueStrings([...record.blockers, ...currentRoundReview.blockers])),
      stopReason === "no_go" || lane === "red" ? "error" : "warn",
    );
  }

  if (
    lane === "green" &&
    record.verdict === "pass" &&
    record.blockers.length === 0 &&
    !hasUnresolvedCriticBlockers &&
    stage0VerificationPassed
  ) {
    return finishGreenActions(pipeline, record.summary ?? "green merge verdict auto-advanced safely");
  }

  return repairsStoppedActions(pipeline, openItems, "The merge judge left items open.");
}
