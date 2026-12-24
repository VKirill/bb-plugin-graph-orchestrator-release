/** How often something was repaired, and whether another repair is allowed. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, cardsOfRepair } from "@/src/contracts/stage-keys";
import { mayStartAnotherAgent } from "./actions";
import { findStageThread, singletonStageKey } from "./stage-keys";

/** Repairs after checks or reviews that one card gets at most. */
export const MOST_REPAIRS_OF_A_CARD = 2;

export interface FixTierBudget {
  twoTier: boolean;
  coderAttempts: number;
  fixerAttempts: number;
  totalBudget: number;
}

export function resolveFixTierBudget(pipeline: HandoffPipelineRecord): FixTierBudget {
  if (pipeline.coderFixAttempts !== undefined || pipeline.fixerEscalationAttempts !== undefined) {
    const coderAttempts = Math.max(0, pipeline.coderFixAttempts ?? 0);
    const fixerAttempts = Math.max(0, pipeline.fixerEscalationAttempts ?? 0);
    return {
      twoTier: true,
      coderAttempts,
      fixerAttempts,
      totalBudget: coderAttempts + fixerAttempts,
    };
  }
  return {
    twoTier: false,
    coderAttempts: 0,
    fixerAttempts: pipeline.maxFixRounds,
    totalBudget: pipeline.maxFixRounds,
  };
}

/** Repairs of one task while the coders are at work, before anybody has read the change. */
export function repairsOfOneTask(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string,
): number {
  // An agent that was started again after it broke off is still the same repair.
  const own = new Set(stageThreads
    .filter(({ stage, nodeId: task }) => task === nodeId && (stage === "fixer" || stage === "recovery_architect"))
    .map(({ stageKey }) => baseStageKeyOf(stageKey)));
  return own.size +
    (pipeline.closingHistory ?? []).filter(({ originStage, originNodeId }) => originStage === "wave_exec" && originNodeId === nodeId).length;
}

/** What each repair after checks or reviews was about, one entry per round. */
function repairRounds(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): Array<"whole" | string[]> {
  const rounds: Array<"whole" | string[]> = [];
  for (let round = 1; round <= pipeline.fixRound; round += 1) {
    const whole = findStageThread(stageThreads, singletonStageKey("fixer", round)) ??
      findStageThread(stageThreads, singletonStageKey("recovery_architect", round));
    if (whole !== null) {
      if (whole.nodeId === null) rounds.push("whole");
      continue;
    }
    const cards = stageThreads.map(({ stageKey }) => cardsOfRepair(stageKey)).filter(repair => repair?.round === round);
    if (cards.length > 0) rounds.push(cards.flatMap(repair => repair!.nodeIds));
  }
  return rounds;
}

/**
 * Repairs of a card after checks or reviews, counted anew once a task left: what is open after that was not open
 * before. A repair of the whole change counts for every card.
 */
export function repairsOfCard(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string,
): number {
  const history = pipeline.closingHistory ?? [];
  const lastLeft = Math.max(0, ...history.filter(({ originStage }) => originStage === "review_fanout").map(({ round }) => round));
  const closing = history.filter(({ round, originStage }) => round > lastLeft && originStage === undefined &&
    findStageThread(stageThreads, singletonStageKey("fixer", 0, round)) !== null).length;
  if (lastLeft > 0) return closing;
  return closing + repairRounds(pipeline, stageThreads).filter(about => about === "whole" || about.includes(nodeId)).length;
}

/** Repairs so far: of one task of a coder, or with null after checks and reviews. */
export function repairsSoFar(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string | null,
): number {
  return nodeId !== null ? repairsOfOneTask(pipeline, stageThreads, nodeId) : repairRounds(pipeline, stageThreads).length;
}

/** The first, second, ... repair of the same thing: one task of a coder, some cards, or the whole change. */
export function repairAttemptOf(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
  nodeId: string | null,
): number {
  const own = baseStageKeyOf(stageKey);
  const others = stageThreads.filter(record => baseStageKeyOf(record.stageKey) !== own);
  const cards = nodeId === null ? cardsOfRepair(stageKey) : null;
  return 1 + (cards === null
    ? repairsSoFar(pipeline, others, nodeId)
    : Math.max(...cards.nodeIds.map(id => repairsOfCard(pipeline, others, id))));
}

/** Rounds of review and repair a run may take; every card has its own, smaller number of repairs. */
function roundsLeft(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): boolean {
  return repairRounds(pipeline, stageThreads).length < resolveFixTierBudget(pipeline).totalBudget * 2;
}

/** Whether one task of a coder, or with null the whole change, may be repaired once more. */
export function mayRepairAgain(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeId: string | null,
): boolean {
  if (!mayStartAnotherAgent(pipeline, stageThreads)) return false;
  const { totalBudget } = resolveFixTierBudget(pipeline);
  return nodeId !== null
    ? repairsOfOneTask(pipeline, stageThreads, nodeId) < totalBudget
    : roundsLeft(pipeline, stageThreads) &&
      repairRounds(pipeline, stageThreads).filter(about => about === "whole").length < totalBudget;
}

/** Whether these cards may be repaired once more. Together they have what the one with the most left has. */
export function mayRepairCards(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  nodeIds: readonly string[],
  most: number,
): boolean {
  const limit = Math.min(most, resolveFixTierBudget(pipeline).totalBudget);
  return mayStartAnotherAgent(pipeline, stageThreads) && roundsLeft(pipeline, stageThreads) &&
    nodeIds.some(id => repairsOfCard(pipeline, stageThreads, id) < limit);
}
