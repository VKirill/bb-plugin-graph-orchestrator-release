/** Drafts, their review and their revision. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import {
  completePipelineActions,
  failPipelineActions,
  humanStopActions,
  makeSpawnAction,
  recordFailureReason,
  spawnSingletonActions,
} from "./actions";
import { latestContentDraftText } from "./content-drafts";
import { spawnBoundedStageRetryActions } from "./infrastructure";
import { ownerOnlyStopActions } from "./owner-stops";
import { closingItemsProgress } from "./repairs";
import { answerIsMissing, NO_VERDICT_RETRY_TEXT } from "./reviewers";
import { findStageThread, singletonStageKey } from "./stage-keys";
import { type HandoffPlannerAction, type HandoffPlannerEvent, MAX_CLOSING_ROUNDS } from "./types";

const LOWER_THE_SCORE = "reduce the AI-slop risk score below the configured threshold";

function contentVoiceReviewStageKey(round: number): string {
  return "content_voice_review:r" + String(round);
}

function contentReviseStageKey(round: number): string {
  return "content_revise:r" + String(round);
}

function contentAiDetectStageKey(round: number): string {
  return "content_ai_detect:r" + String(round);
}

function singleLinePreview(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) {
    return compact;
  }
  return compact.slice(0, Math.max(0, maxChars - 1)) + "…";
}

function spawnContentVoiceReviewActions(
  pipeline: HandoffPipelineRecord,
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "content_voice_review" },
    makeSpawnAction("content_voice_review", pipeline, [{
      stageKey: contentVoiceReviewStageKey(pipeline.fixRound),
      role: "critic",
      modelRole: "content-editor",
      title: pipeline.title + " — content voice review",
      waveIndex: null,
      nodeId: null,
    }]),
  ];
}

function spawnContentReviseActions(
  pipeline: HandoffPipelineRecord,
  round: number,
  blockers: readonly string[],
): HandoffPlannerAction[] {
  const roundedPipeline = { ...pipeline, fixRound: round };
  return [
    {
      type: "mark_status",
      stage: "content_revise",
      fixRound: round,
      error: null,
    },
    makeSpawnAction("content_revise", roundedPipeline, [{
      stageKey: contentReviseStageKey(round),
      role: "docs-writer",
      modelRole: "content-writer",
      title: pipeline.title + " — content revise round " + String(round),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers },
    }]),
  ];
}

export function runContentAiDetectActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "content_ai_detect" },
    {
      type: "run_content_ai_detect",
      stageKey: contentAiDetectStageKey(pipeline.fixRound),
      draftText: latestContentDraftText(stageThreads),
    },
  ];
}

export function progressContentDraft(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, singletonStageKey("content_draft"));
  if (record === null) {
    return spawnSingletonActions(pipeline, "content_draft", "docs-writer", "content-writer");
  }
  if (record.status === "running") {
    return [];
  }
  const draftPassed =
    record.status === "completed" &&
    record.verdict === "pass" &&
    record.blockers.length === 0;
  if (draftPassed) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  const items = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  const draftOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_draft", "Content draft", () => items);
  if (draftOwnerStop !== null) {
    return draftOwnerStop;
  }
  const retry = spawnBoundedStageRetryActions(
    pipeline,
    stageThreads,
    record,
    "Previous content draft did not produce a passing publishable draft; write a corrected draft without expanding scope.",
    items,
  );
  if (retry !== null) {
    return retry;
  }
  return contentHumanStopActions(
    pipeline,
    "Content draft could not produce a passing publishable draft after bounded retries: " + items.slice(0, 3).join("; "),
  );
}

function contentVoiceBlockers(record: HandoffStageThreadRecord): string[] {
  if (record.blockers.length > 0) {
    return record.blockers;
  }
  if (record.verdict !== "pass") {
    return ["content voice review did not return a passing verdict"];
  }
  return [];
}

export function progressContentVoiceReview(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, contentVoiceReviewStageKey(pipeline.fixRound));
  if (record === null) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  if (record.status === "running") {
    return [];
  }
  if (answerIsMissing(record)) {
    // Nobody has read the text yet, so there is nothing to revise.
    return spawnBoundedStageRetryActions(pipeline, stageThreads, record, NO_VERDICT_RETRY_TEXT) ??
      failPipelineActions(pipeline, "content voice review ended without a verdict every time: " + recordFailureReason(record));
  }
  const blockers = contentVoiceBlockers(record);
  if (blockers.length > 0) {
    const voiceOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_voice_review", "Content review", () => blockers);
    if (voiceOwnerStop !== null) {
      return voiceOwnerStop;
    }
    if (canContinueContentRevision(pipeline, stageThreads, blockers)) {
      return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, blockers);
    }
    return contentHumanStopActions(pipeline, "Remaining editorial items: " + blockers.slice(0, 3).join("; "));
  }
  return runContentAiDetectActions(pipeline, stageThreads);
}

function latestContentFeedbackBlockers(
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  for (let index = stageThreads.length - 1; index >= 0; index -= 1) {
    const record = stageThreads[index]!;
    if (
      (record.stage === "content_voice_review" || record.stage === "content_ai_detect") &&
      record.blockers.length > 0 && !answerIsMissing(record)
    ) {
      return record.blockers;
    }
  }
  return [];
}

/** One more revision than the run may make by itself, because the owner asked for it. */
export function reviseForLastRemarksActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const remarks = latestContentFeedbackBlockers(stageThreads);
  return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, remarks.length > 0 ? remarks : [LOWER_THE_SCORE]);
}

function contentRoundFeedbackItems(
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
): string[] {
  const detect = findStageThread(stageThreads, contentAiDetectStageKey(round));
  if (detect !== null && detect.blockers.length > 0) {
    return detect.blockers;
  }
  const voice = findStageThread(stageThreads, contentVoiceReviewStageKey(round));
  return voice?.blockers ?? [];
}

function contentRevisionNoProgressStreak(
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
  round: number,
): number {
  let streak = 0;
  for (let index = round; index > 0; index -= 1) {
    const current = index === round ? currentItems : contentRoundFeedbackItems(stageThreads, index);
    const previous = contentRoundFeedbackItems(stageThreads, index - 1);
    if (current.length === 0 || previous.length === 0 || closingItemsProgress(previous, current)) {
      break;
    }
    streak += 1;
  }
  return streak;
}

function canContinueContentRevision(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  currentItems: readonly string[],
): boolean {
  const hardRevisionCap = pipeline.maxFixRounds + MAX_CLOSING_ROUNDS;
  return pipeline.fixRound < hardRevisionCap &&
    contentRevisionNoProgressStreak(stageThreads, currentItems, pipeline.fixRound) < 2;
}

function contentHumanStopActions(pipeline: HandoffPipelineRecord, fallback: string): HandoffPlannerAction[] {
  // Remaining human stop: measured content revision progress really stopped after extended closing rounds.
  return humanStopActions(
    pipeline,
    "no_progress",
    null,
    "Content revision stopped without progress",
    "Content revision stopped because the editorial or AI-detection open items did not shrink or change for two consecutive rounds, or the extended four-round closing budget was exhausted. " + fallback,
    "warn",
  );
}

export function progressContentRevise(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffPlannerAction[] {
  const record = findStageThread(stageThreads, contentReviseStageKey(pipeline.fixRound));
  if (record === null) {
    return spawnContentReviseActions(
      pipeline,
      pipeline.fixRound,
      latestContentFeedbackBlockers(stageThreads),
    );
  }
  if (record.status === "running") {
    return [];
  }
  const revisePassed =
    record.status === "completed" &&
    record.verdict === "pass" &&
    record.blockers.length === 0;
  if (revisePassed) {
    return spawnContentVoiceReviewActions(pipeline);
  }
  const items = record.blockers.length > 0 ? record.blockers : [recordFailureReason(record)];
  const reviseOwnerStop = ownerOnlyStopActions(pipeline, [record], "content_revise", "Content revision", () => items);
  if (reviseOwnerStop !== null) {
    return reviseOwnerStop;
  }
  if (canContinueContentRevision(pipeline, stageThreads, items)) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, items);
  }
  return contentHumanStopActions(
    pipeline,
    "Content revision did not produce a passing draft: " + items.slice(0, 3).join("; "),
  );
}

interface ContentAiDetectOutcome {
  score: number;
  threshold: number;
  passed: boolean;
  flags: string[];
  draftText: string;
}

function parseAiDetectScore(summary: string | null): { score: number; threshold: number } {
  const match = summary?.match(/AI-slop score (\d+)\/100 \(threshold (\d+)\)/);
  return {
    score: match?.[1] === undefined ? 100 : Number.parseInt(match[1], 10),
    threshold: match?.[2] === undefined ? 35 : Number.parseInt(match[2], 10),
  };
}

function contentAiDetectOutcome(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): { outcome: ContentAiDetectOutcome | null; record: HandoffStageThreadRecord | null } {
  const stageKey = contentAiDetectStageKey(pipeline.fixRound);
  const record = findStageThread(stageThreads, stageKey);
  if (event.type === "content_ai_detect.completed" && event.stageKey === stageKey) {
    return {
      outcome: {
        score: event.score,
        threshold: event.threshold,
        passed: event.passed,
        flags: event.flags,
        draftText: event.draftText,
      },
      record,
    };
  }
  if (record === null || record.status !== "completed") {
    return { outcome: null, record };
  }
  const parsed = parseAiDetectScore(record.summary);
  return {
    outcome: {
      score: parsed.score,
      threshold: parsed.threshold,
      passed: record.verdict === "pass",
      flags: record.blockers,
      draftText: latestContentDraftText(stageThreads),
    },
    record,
  };
}

export function progressContentAiDetect(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffPlannerAction[] {
  const stageKey = contentAiDetectStageKey(pipeline.fixRound);
  const { outcome, record } = contentAiDetectOutcome(pipeline, stageThreads, event);
  if (outcome === null) {
    if (record !== null && record.status === "running") {
      return [];
    }
    return [{
      type: "run_content_ai_detect",
      stageKey,
      draftText: latestContentDraftText(stageThreads),
    }];
  }
  const scoreText = "AI-slop score " + String(outcome.score) + "/100 (threshold " + String(outcome.threshold) + ")";
  if (outcome.passed) {
    const voiceRecord = findStageThread(stageThreads, contentVoiceReviewStageKey(pipeline.fixRound));
    const unresolvedVoiceBlockers = voiceRecord === null ? [] : contentVoiceBlockers(voiceRecord);
    if (unresolvedVoiceBlockers.length > 0) {
      if (canContinueContentRevision(pipeline, stageThreads, unresolvedVoiceBlockers)) {
        return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, unresolvedVoiceBlockers);
      }
      return contentHumanStopActions(
        pipeline,
        scoreText + "; remaining voice-review items: " + unresolvedVoiceBlockers.join("; "),
      );
    }
    const draftPreview = singleLinePreview(outcome.draftText, 500);
    return completePipelineActions(
      pipeline,
      "content post is ready to publish; " + scoreText +
        (draftPreview === "" ? "" : ". Ready draft: " + draftPreview),
    );
  }
  const revisionItems = outcome.flags.length > 0
    ? outcome.flags
    : [LOWER_THE_SCORE];
  if (canContinueContentRevision(pipeline, stageThreads, revisionItems)) {
    return spawnContentReviseActions(pipeline, pipeline.fixRound + 1, revisionItems);
  }
  const flagText = outcome.flags.length > 0 ? outcome.flags.join("; ") : "risk score exceeded the configured threshold";
  return contentHumanStopActions(
    pipeline,
    scoreText + "; AI-detection flags: " + flagText,
  );
}
