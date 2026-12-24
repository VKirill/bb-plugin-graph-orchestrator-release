/** What "go on" and "continue" mean at every stage a run can stop at. */
import type { HandoffPipelineRecord, HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { OWNER_NEED_MAX_CHARS } from "@/src/contracts/handoff-schemas";
import { REPEATED_AFTER_A_STOP, STAGES_THAT_CHANGE_FILES, textHasOnlyRemarksLeft } from "@/src/contracts/stage-keys";
import { finishedTaskIds } from "@/src/contracts/task-progress";
import { createLogger } from "@/src/shared/logger";
import { completePipelineActions, spawnSingletonActions } from "./actions";
import { reviseForLastRemarksActions, runContentAiDetectActions } from "./content-stages";
import { spawnBoundedRetries } from "./infrastructure";
import { runStage0Actions } from "./judge-start";
import { collectReviewEvidence } from "./findings";
import { anotherQuestionActions } from "./owner-stops";
import { spawnFixerActions } from "./repairs";
import { progressReviewFanout, reviewsWithOpenQuestions } from "./review-stage";
import { answerIsMissing, reviewersOfCurrentRound, reviewersToStart } from "./reviewers";
import { findStageThread, latestPlanRevisionRound, requiresStage0Verification, singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction, HandoffPlannerEvent, HandoffTransitionRuntimeContext } from "./types";
import { uniqueStrings } from "./verdict-text";
import { effectiveWaveTasks } from "./wave-graph";
import { progressWaveExecution } from "./wave-stage";

const log = createLogger("HandoffStateMachine");

const WRITES: ReadonlySet<HandoffStage> = new Set([...STAGES_THAT_CHANGE_FILES, "content_draft", "content_revise"]);
const LOOKS: ReadonlySet<HandoffStage> = new Set(["stage0_verify", "review_fanout"]);
/** Where a route has checks, the judge only weighs what others found, and says nothing about files that changed after them. */
const LOOKS_WITHOUT_CHECKS: ReadonlySet<HandoffStage> = new Set([...LOOKS, "merge_judge"]);

const lastOf = (stageThreads: readonly HandoffStageThreadRecord[], stages: ReadonlySet<HandoffStage>): number =>
  stageThreads.reduce((last, record, index) => (stages.has(record.stage) ? index : last), -1);

/** Of every role only its last attempt: an earlier one was answered by it. */
const latestOfEachRole = (records: readonly HandoffStageThreadRecord[]): HandoffStageThreadRecord[] =>
  [...new Map(records.map((record) => [record.modelRole, record])).values()];

/** What the current stage still owes: the last attempt of every role that has neither passed nor is at work. */
export function unfinishedOfStage(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): HandoffStageThreadRecord[] {
  const records = pipeline.stage === "review_fanout"
    ? reviewersOfCurrentRound(pipeline, stageThreads)
    : stageThreads.filter(({ stage }) => stage === pipeline.stage);
  return latestOfEachRole(records)
    .filter(({ status, verdict }) => status !== "running" && verdict !== "pass");
}

/**
 * The owner may accept a result only as somebody has checked and read it: nobody wrote into the files after that, and
 * nobody is still reading. The name of the stage does not say so, because a repair that stops may stand under any.
 */
function wasLookedAt(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): boolean {
  const looks = requiresStage0Verification(pipeline) ? LOOKS : LOOKS_WITHOUT_CHECKS;
  if (lastOf(stageThreads, WRITES) > lastOf(stageThreads, looks)) return false;
  return pipeline.stage === "merge_judge" ||
    (pipeline.stage === "review_fanout" && reviewersToStart(pipeline, stageThreads).length === 0);
}

/**
 * An answer to a question says nothing about the findings of a reviewer that asked none. Whoever asked was shown to the
 * owner; an agent that asked in words only is known by its words in the message.
 */
function hasUnheardFindings(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds: ReadonlySet<string> | undefined,
): boolean {
  if (pipeline.humanStopReason !== "owner_input" && pipeline.humanStopReason !== "no_go") return false;
  const shown = oneLine(pipeline.ownerNeed ?? "");
  const { blockers } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  return reviewsWithOpenQuestions(pipeline, stageThreads, acceptedFindingIds).some((record) => {
    const open = record.blockers.filter((item) => blockers.includes(item));
    return open.length > 0 && (record.ownerStop?.need ?? null) === null && !open.some((item) => shown.includes(oneLine(item)));
  });
}

/** What was asked and never shown, for example in a run an older version stopped. */
export function questionNobodyShowed(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds?: ReadonlySet<string>,
): HandoffPlannerAction[] {
  // The stored text is full, so it cannot tell any more what was shown.
  if ((pipeline.ownerNeed ?? "").length >= OWNER_NEED_MAX_CHARS - 100) return [];
  const records = pipeline.stage === "review_fanout"
    ? reviewsWithOpenQuestions(pipeline, stageThreads, acceptedFindingIds)
    : latestOfEachRole(stageThreads.filter(({ stage }) => stage === pipeline.stage));
  for (const record of records) {
    const actions = anotherQuestionActions(pipeline, record);
    if (actions.length > 0) return actions;
  }
  return [];
}

/** The only place where the owner takes a result with open findings, so it is also where they are remembered. */
function takeResultActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  acceptedFindingIds: ReadonlySet<string> | undefined,
): HandoffPlannerAction[] {
  const { records, blockers } = collectReviewEvidence(stageThreads, pipeline, acceptedFindingIds);
  const judge = findStageThread(stageThreads, singletonStageKey("merge_judge", pipeline.fixRound, pipeline.closingRound ?? 0));
  const findings = uniqueStrings([
    ...blockers.filter((item) => records.some((record) => record.blockers.includes(item))),
    ...(judge === null || answerIsMissing(judge) ? [] : judge.blockers),
  ]);
  const done = completePipelineActions(pipeline, "The owner takes the result as it is" + (findings.length === 0 ? "."
    : ", with " + String(findings.length) + (findings.length === 1 ? " open finding" : " open findings") + ". Later runs leave them alone."));
  return findings.length === 0 ? done : [{ type: "accept_findings", findings }, ...done];
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** @param moreWork the owner wants the open remarks worked on, not the result as it is. */
export function ownerGoesOnActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  { moreWork = false, acceptedFindingIds, reviews }:
    Pick<HandoffTransitionRuntimeContext, "acceptedFindingIds" | "reviews"> & { moreWork?: boolean | undefined } = {},
): HandoffPlannerAction[] {
  const running: HandoffPipelineRecord = { ...pipeline, status: "running", error: null };
  const goOn: HandoffPlannerAction = { type: "mark_status", status: "running", error: null };
  // Every one of these attempts was asked for by the owner.
  const again = (records: readonly HandoffStageThreadRecord[]): HandoffPlannerAction[] =>
    spawnBoundedRetries(running, stageThreads, records, ({ blockers }) => ({
      error: "The run had stopped for the owner, who lets it go on." + (pipeline.ownerNeed === null ? "" : " What was open: " + pipeline.ownerNeed),
      blockers,
    }), Number.POSITIVE_INFINITY);

  if (REPEATED_AFTER_A_STOP.has(pipeline.stage)) {
    const owed = unfinishedOfStage(pipeline, stageThreads);
    if (textHasOnlyRemarksLeft(pipeline, stageThreads)) {
      return moreWork
        ? [goOn, ...reviseForLastRemarksActions(running, stageThreads)]
        : completePipelineActions(pipeline, "the owner takes the text as it is");
    }
    if (pipeline.stage === "content_ai_detect") return [goOn, ...runContentAiDetectActions(running, stageThreads)];
    const actions = again(owed);
    // Nothing may be started any more: the run stays where it is, because going on would skip this work.
    return owed.length > 0 && actions.length === 0 ? [] : [goOn, ...actions];
  }

  const readers = pipeline.stage === "review_fanout" ? reviewersOfCurrentRound(pipeline, stageThreads) : [];
  if (readers.some(({ status }) => status === "running")) return [goOn];
  if (wasLookedAt(pipeline, stageThreads)) {
    return pipeline.stage === "review_fanout" && hasUnheardFindings(pipeline, stageThreads, acceptedFindingIds)
      ? [goOn, ...progressReviewFanout(running, stageThreads, acceptedFindingIds, reviews)]
      : takeResultActions(pipeline, stageThreads, acceptedFindingIds);
  }
  const actions = again(latestOfEachRole(readers).filter(answerIsMissing));
  return [goOn, ...(actions.length > 0 ? actions : runStage0Actions(running))];
}

/**
 * What stayed open goes back to whoever can change it: a plan to its architect, everything else to one more ordinary
 * repair, after which the checks and the reviewers look again. Each call starts one round and no more.
 */
export function ownerRepairActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  { openItems, origin }: Extract<HandoffPlannerEvent, { type: "manual.repair" }>,
): HandoffPlannerAction[] {
  const resumed: HandoffPipelineRecord = {
    ...pipeline, status: "running", closingRound: 0, humanStopReason: null, ownerNeed: null, error: null,
  };
  const leftStop = {
    status: "running" as const, closingRound: 0, infrastructureWaits: {}, humanStopReason: null, ownerNeed: null, error: null,
  };
  const note = (next: HandoffStage): void => log.info("repair", "What stayed open gets one more round", {
    runId: pipeline.runId, from: pipeline.stage, next, round: pipeline.fixRound, openItems: openItems.length,
  });
  if (origin?.stage === "spec_architect" || origin?.stage === "plan_critic") {
    const round = latestPlanRevisionRound(stageThreads) + 1;
    note("spec_architect");
    return [
      { type: "mark_status", stage: "spec_architect", ...leftStop },
      ...spawnSingletonActions({ ...resumed, stage: "spec_architect" }, "spec_architect", "pm-readonly", "spec-architect", round, {
        planRevisionRound: round, blockers: openItems,
      }),
    ];
  }
  const nodeId = origin?.nodeId ?? null;
  const tasks = effectiveWaveTasks(pipeline);
  const done = finishedTaskIds(pipeline, stageThreads);
  // A repair that names no task would go to the checks past the tasks nobody has done yet.
  if (origin?.stage === "wave_exec" && nodeId === null && tasks.some((task) => !done.includes(task.nodeId))) {
    note("wave_exec");
    return [
      { type: "mark_status", stage: "wave_exec", ...leftStop },
      ...progressWaveExecution({ ...resumed, stage: "wave_exec" }, stageThreads),
    ];
  }
  const waveIndex = nodeId === null ? null : tasks.find((task) => task.nodeId === nodeId)?.waveIndex ?? pipeline.currentWaveIndex;
  note("fixer");
  return spawnFixerActions(resumed, stageThreads, pipeline.fixRound + 1, openItems, undefined, false, { nodeId, waveIndex })
    .map((action) => (action.type === "mark_status" ? { ...action, ...leftStop } : action));
}
