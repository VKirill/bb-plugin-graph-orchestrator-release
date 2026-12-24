/** Repairs after a review, card by card: cards that share nothing are repaired side by side. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, cardRepairKey, cardsOfRepair } from "@/src/contracts/stage-keys";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { createLogger } from "@/src/shared/logger";
import { splitFindingLabel } from "../autonomy-and-feedback";
import { joinRelated } from "../join-related";
import { handoffOwnsPathsOverlap, ownedPathRoot } from "../route-plan";
import { agentsLeft, makeSpawnAction, recordFailureReason } from "./actions";
import { collectReviewEvidence, findingKey, numberedBlockersOfRound } from "./findings";
import { spawnBoundedRetries } from "./infrastructure";
import { runStage0Actions } from "./judge-start";
import { ownerOnlyStopActions } from "./owner-stops";
import { mayRepairCards, repairAttemptOf } from "./repair-counts";
import { fixerModelRole } from "./repairs";
import type { HandoffPlannerAction, HandoffPromptContext, HandoffReviewForm } from "./types";
import { uniqueStrings } from "./verdict-text";

const log = createLogger("HandoffStateMachine");

type Reviews = ReadonlyMap<string, HandoffReviewForm> | undefined;

/** Cards that have to be repaired by one agent, with their numbered findings. */
export interface CardGroup {
  nodeIds: string[];
  findings: string[];
}

/**
 * The open findings of a review round by the cards they are about. Null when one of them is about the whole change,
 * when nobody said which card it is about, or when a card does not say which files are its own.
 */
export function openCardGroups(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: Reviews,
): CardGroup[] | null {
  if (pipeline.waveTasks.length < 2 || pipeline.routeKind === "docs") return null;
  const { records } = collectReviewEvidence(stageThreads, { ...pipeline, fixRound: round, closingRound: 0 }, acceptedFindingIds);
  const taskOf = new Map(pipeline.waveTasks.map(task => [task.nodeId, task]));
  const groups: CardGroup[] = [];
  for (const finding of numberedBlockersOfRound(pipeline, stageThreads, round, acceptedFindingIds)) {
    const key = findingKey(splitFindingLabel(finding).text);
    const nodeIds = uniqueStrings(records.flatMap(record => record.blockers
      .filter(item => findingKey(item) === key)
      .flatMap(item => [...(reviews?.get(record.threadId)?.tasksByFinding.get(item) ?? [WHOLE_CHANGE])])));
    if (nodeIds.length === 0 || nodeIds.some(id => {
      const task = taskOf.get(id);
      return task === undefined || task.ownsPaths.every(path => ownedPathRoot(path) === "");
    })) return null;
    groups.push({ nodeIds, findings: [finding] });
  }
  const tasksIn = (group: CardGroup): HandoffWaveTask[] => group.nodeIds.map(id => taskOf.get(id)!);
  const belongTogether = (left: CardGroup, right: CardGroup): boolean =>
    left.nodeIds.some(id => right.nodeIds.includes(id)) ||
    tasksIn(left).some(a => tasksIn(right).some(b => handoffOwnsPathsOverlap(a.ownsPaths, b.ownsPaths)));
  const joined = joinRelated(
    groups.map(({ nodeIds, findings }) => ({ nodeIds: uniqueStrings(nodeIds).sort(), findings })),
    belongTogether,
    all => ({
      nodeIds: uniqueStrings(all.flatMap(({ nodeIds }) => nodeIds)).sort(),
      findings: uniqueStrings(all.flatMap(({ findings }) => findings)),
    }),
  );
  if (joined.length === 0 || joined.some(({ nodeIds }) => cardRepairKey(round + 1, nodeIds) === null)) return null;
  return joined;
}

function startCardRepairs(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
  groups: readonly CardGroup[],
): HandoffPlannerAction {
  const repairing: HandoffPipelineRecord = { ...pipeline, stage: "fixer", fixRound: round, closingRound: 0 };
  return makeSpawnAction("fixer", repairing, groups.map(({ nodeIds, findings }) => {
    const stageKey = cardRepairKey(round, nodeIds)!;
    const attempt = repairAttemptOf(repairing, stageThreads, stageKey, null);
    return {
      stageKey,
      role: "code-worker" as const,
      modelRole: fixerModelRole(pipeline, attempt),
      title: pipeline.title + " — " + nodeIds.join(", ") + " repair " + String(attempt),
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers: findings },
    };
  }));
}

/**
 * Starts the repairs of the cards that have one left. A card without one waits for the others, so that it leaves the
 * run only once the rest is accepted. Null when the findings do not divide by cards or no card has a repair left.
 */
export function repairByCardActions(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  most: number,
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: Reviews,
): HandoffPlannerAction[] | null {
  const due = (openCardGroups(pipeline, stageThreads, pipeline.fixRound, acceptedFindingIds, reviews) ?? [])
    .filter(({ nodeIds }) => mayRepairCards(pipeline, stageThreads, nodeIds, most));
  if (due.length === 0) return null;
  const round = pipeline.fixRound + 1;
  log.info("repair", "Bounded repair by card starts", { runId: pipeline.runId, round, groups: due.length });
  return [
    { type: "mark_status", stage: "fixer", fixRound: round, error: null },
    startCardRepairs(pipeline, stageThreads, round, due.slice(0, Math.min(pipeline.maxParallelWorkers, agentsLeft(pipeline, stageThreads)))),
  ];
}

/** The latest attempt of every card repair of a round. */
export function cardRepairsOfRound(
  stageThreads: readonly HandoffStageThreadRecord[],
  round: number,
): HandoffStageThreadRecord[] {
  const latest = new Map<string, HandoffStageThreadRecord>();
  for (const record of stageThreads) {
    if (cardsOfRepair(record.stageKey)?.round === round) latest.set(baseStageKeyOf(record.stageKey), record);
  }
  return [...latest.values()];
}

/**
 * Goes on once every card repair of the round has ended. What a repair could not close is not decided here: the
 * checks and the reviewers look at the result in any case and name what is still open.
 */
export function progressCardRepairs(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  records: readonly HandoffStageThreadRecord[],
  most: number,
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: Reviews,
): HandoffPlannerAction[] {
  const running = records.filter(({ status }) => status === "running").length;
  const again = spawnBoundedRetries(
    pipeline, stageThreads, records.filter(({ status }) => status === "failed" || status === "archived"),
    record => ({ error: "The previous attempt broke off: " + recordFailureReason(record) + " Its edits are still in the files; go on from there." }),
  );
  if (again.length > 0) return again;
  // Those that found no free place at first, or were not stored when the server stopped.
  const before = { ...pipeline, fixRound: pipeline.fixRound - 1 };
  const started = new Set(records.flatMap(({ stageKey }) => cardsOfRepair(stageKey)!.nodeIds));
  const waiting = (openCardGroups(pipeline, stageThreads, before.fixRound, acceptedFindingIds, reviews) ?? [])
    .filter(({ nodeIds }) => !nodeIds.some(id => started.has(id)) && mayRepairCards(before, stageThreads, nodeIds, most));
  const free = Math.max(0, pipeline.maxParallelWorkers - running);
  if (waiting.length > 0 && free > 0) {
    return [startCardRepairs(pipeline, stageThreads, pipeline.fixRound, waiting.slice(0, Math.min(free, agentsLeft(pipeline, stageThreads))))];
  }
  if (running > 0) return [];
  const ownerStop = ownerOnlyStopActions(pipeline, records.filter(({ verdict }) => verdict !== "pass"), "fixer", "Fix");
  return ownerStop ?? runStage0Actions(pipeline);
}

/** What the agent of a card repair has to know; also for one that takes over from an agent that broke off. */
export function cardRepairContext(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
  acceptedFindingIds: ReadonlySet<string> | undefined,
  reviews: Reviews,
): { blockers: string[]; allOpen: string[]; cardRepair: NonNullable<HandoffPromptContext["cardRepair"]> } | null {
  const repair = cardsOfRepair(stageKey);
  if (repair === null) return null;
  const groups = openCardGroups(pipeline, stageThreads, repair.round - 1, acceptedFindingIds, reviews) ?? [];
  return {
    blockers: groups.filter(({ nodeIds }) => nodeIds.some(id => repair.nodeIds.includes(id))).flatMap(({ findings }) => findings),
    allOpen: numberedBlockersOfRound(pipeline, stageThreads, repair.round - 1, acceptedFindingIds),
    cardRepair: {
      tasks: pipeline.waveTasks.filter(({ nodeId }) => repair.nodeIds.includes(nodeId)),
      // Whoever has open findings may be at work beside this agent, now or in a moment.
      others: pipeline.waveTasks.filter(({ nodeId }) => !repair.nodeIds.includes(nodeId) &&
        groups.some(({ nodeIds }) => nodeIds.includes(nodeId))),
    },
  };
}
