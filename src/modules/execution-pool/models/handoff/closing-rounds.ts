/** The rounds after the ordinary repairs: how many were used and what they still have to close. */
import { type HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";

function maxHistoricalClosingRound(pipeline: HandoffPipelineRecord): number {
  return (pipeline.closingHistory ?? []).reduce(
    (max, entry) => Math.max(max, entry.round),
    0,
  );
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
