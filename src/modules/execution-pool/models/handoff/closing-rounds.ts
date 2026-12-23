/** The rounds after the ordinary repairs: how many were used and what they still have to close. */
import type {
  HandoffClosingHistoryEntry,
  HandoffPipelineRecord,
  HandoffStage,
} from "@/src/contracts/handoff-schemas";
import { uniqueStrings } from "./verdict-text";

function maxHistoricalClosingRound(pipeline: HandoffPipelineRecord): number {
  return (pipeline.closingHistory ?? []).reduce(
    (max, entry) => Math.max(max, entry.round),
    0,
  );
}

export function startClosingRound(
  pipeline: HandoffPipelineRecord,
  openItems: readonly string[],
  origin?: { stage: HandoffStage; nodeId?: string | null },
): HandoffPipelineRecord {
  const nextRound = Math.max(pipeline.closingRound ?? 0, maxHistoricalClosingRound(pipeline)) + 1;
  const normalizedItems = uniqueStrings(openItems);
  const priorHistory = (pipeline.closingHistory ?? []).filter((entry) => entry.round !== nextRound);
  const historyEntry: HandoffClosingHistoryEntry = {
    round: nextRound,
    openItems: normalizedItems,
    ...(origin === undefined ? {} : { originStage: origin.stage }),
    ...(origin?.nodeId !== undefined && origin.nodeId !== null ? { originNodeId: origin.nodeId } : {}),
  };
  return {
    ...pipeline,
    closingRound: nextRound,
    closingHistory: [...priorHistory, historyEntry],
    humanStopReason: null,
    ownerNeed: null,
  };
}

export function activeClosingRound(pipeline: HandoffPipelineRecord): number {
  return Math.max(0, pipeline.closingRound ?? 0);
}

/**
 * Closing rounds already spent by this pipeline. `closingRound` returns to 0 after a repaired wave node,
 * but the ledger keeps every round, so the four-round cap must be measured against the ledger as well.
 */
export function closingRoundsUsed(pipeline: HandoffPipelineRecord): number {
  return Math.max(activeClosingRound(pipeline), maxHistoricalClosingRound(pipeline));
}

export function closingRoundOpenItems(
  pipeline: HandoffPipelineRecord,
  round = activeClosingRound(pipeline),
): string[] {
  return (pipeline.closingHistory ?? []).find((entry) => entry.round === round)?.openItems ?? [];
}
