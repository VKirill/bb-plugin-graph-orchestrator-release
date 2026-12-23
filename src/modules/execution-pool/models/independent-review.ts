/** Whoever reads the code is trained by another company than whoever wrote it last. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { STAGES_THAT_CHANGE_FILES } from "@/src/contracts/stage-keys";
import { makerOfModel } from "@/src/shared/model-maker";
import { reviewersOfCurrentRound } from "./handoff/reviewers";

/** These judge the code itself; the others compare it with the request. One independent reader per round is enough. */
export const READERS_OF_CODE: ReadonlySet<string> = new Set(["code-critic", "visual-critic"]);

type Who = Pick<HandoffStageThreadRecord, "stage" | "stageKey" | "modelRole" | "providerId" | "model">;

const makersOf = (records: readonly Who[]): string[] =>
  [...new Set(records.flatMap(({ providerId, model }) => makerOfModel(providerId, model) ?? []))];

/** The makers of whoever wrote since the reviews of the round before. Oldest record first. */
export function authorsUnderReview(
  pipeline: Pick<HandoffPipelineRecord, "fixRound" | "closingRound">,
  stageThreads: readonly HandoffStageThreadRecord[],
): string[] {
  const now = new Set(reviewersOfCurrentRound(pipeline, stageThreads));
  const lastReview = stageThreads.reduce((last, record, index) => (record.stage === "review_fanout" && !now.has(record) ? index : last), -1);
  return makersOf(stageThreads.slice(lastReview + 1).filter(({ stage }) => STAGES_THAT_CHANGE_FILES.has(stage)));
}

/** The rounds of a run whose code nobody but its own maker has read, as the stage key names them. */
export function roundsReadByTheirAuthor(stageThreads: readonly HandoffStageThreadRecord[]): string[] {
  const rounds: string[] = [];
  let authors: Who[] = [];
  let readers: Who[] = [];
  const close = (): void => {
    const writers = makersOf(authors);
    if (readers.length > 0 && writers.length > 0 && makersOf(readers).every((maker) => writers.includes(maker))) {
      rounds.push(readers[0]!.stageKey.split(":")[1] ?? "r0");
    }
    readers = [];
  };
  for (const record of stageThreads) {
    if (STAGES_THAT_CHANGE_FILES.has(record.stage)) {
      if (readers.length > 0) { close(); authors = []; }
      authors.push(record);
    } else if (record.stage === "review_fanout") readers.push(record);
  }
  close();
  return rounds;
}
