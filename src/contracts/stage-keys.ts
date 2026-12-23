/** How the key of a stage chat is built and read. The only place that knows it: planner, driver, storage and screens. */
import type { HandoffPipelineRecord, HandoffStage, HandoffStageThreadRecord } from "./handoff-schemas";

const RETRY = /:retry(\d+)$/;
/** What stands before the id of a card. A card may be called "retry1", and then its name is no number of an attempt. */
const BEFORE_A_CARD = /^(?:wave_exec:w\d+|fixer:r\d+:card)$/;
const CARD_REPAIR = /^fixer:r(\d+):card:(.+)$/;
/** The key names its cards, so an id has to be readable in it. */
const READABLE_ID = /^[\w.-]+$/;
const LONGEST_CARD_KEY = 200;

function readAttempt(stageKey: string): { work: string; attempt: number } {
  const match = RETRY.exec(stageKey);
  const work = match === null ? stageKey : stageKey.slice(0, match.index);
  return match === null || BEFORE_A_CARD.test(work) ? { work: stageKey, attempt: 0 } : { work, attempt: Number(match[1]) };
}

/** The key without the number of the attempt. */
export function baseStageKeyOf(stageKey: string): string {
  return readAttempt(stageKey).work;
}

/** 0 for the first attempt, then 1, 2, ... */
export function retryNumberOf(stageKey: string): number {
  return readAttempt(stageKey).attempt;
}

/** An id that ends like the number of an attempt could not be told from one. */
export function readsAsAttempt(nodeId: string): boolean {
  return RETRY.test(nodeId);
}

/** Whether both keys are attempts at the same work. */
export function isSameStageWork(left: string, right: string): boolean {
  return baseStageKeyOf(left) === baseStageKeyOf(right);
}

/** Null when these cards cannot be named in a key; the whole change is repaired by one agent then. */
export function cardRepairKey(round: number, nodeIds: readonly string[]): string | null {
  const key = "fixer:r" + String(round) + ":card:" + nodeIds.join("+");
  return nodeIds.length > 0 && nodeIds.every(id => READABLE_ID.test(id)) && key.length <= LONGEST_CARD_KEY ? key : null;
}

/** The round and the cards of a repair that is about some cards only. */
export function cardsOfRepair(stageKey: string): { round: number; nodeIds: string[] } | null {
  const match = CARD_REPAIR.exec(baseStageKeyOf(stageKey));
  return match === null ? null : { round: Number(match[1]), nodeIds: match[2]!.split("+") };
}

/** These stages hand their work to the next one. When one stops for the owner, that work does not exist yet. */
export const REPEATED_AFTER_A_STOP: ReadonlySet<HandoffStage> = new Set([
  "research_fanout", "content_draft", "content_voice_review", "content_ai_detect", "content_revise",
]);

export const MISSING_STATUS_BLOCKER = "missing_structured_handoff_status";

/** Asked of the owner when the settings say that green work waits for a yes. Stored with the run; the screens have their own words for it. */
export const GREEN_APPROVAL_NEED = "Owner approval is required because green auto-advance is disabled for this installation.";

/** A text that was written and read, with remarks no revision got rid of. An editor that said nothing left none. */
export function textHasOnlyRemarksLeft(
  pipeline: { stage: HandoffStage; humanStopReason?: HandoffPipelineRecord["humanStopReason"] },
  stageThreads: readonly Pick<HandoffStageThreadRecord, "stage" | "status" | "blockers">[],
): boolean {
  if (pipeline.humanStopReason !== "no_progress") return false;
  if (pipeline.stage !== "content_voice_review" && pipeline.stage !== "content_ai_detect") return false;
  const last = stageThreads.filter(({ stage }) => stage === pipeline.stage).at(-1);
  return last?.status === "completed" && last.blockers[0] !== MISSING_STATUS_BLOCKER;
}

/** What broke off here changed no files, so it is started again as it was. Elsewhere an agent first looks at what is half done. */
export const STARTED_AGAIN_ON_THE_MACHINE: ReadonlySet<HandoffStage> = new Set([
  ...REPEATED_AFTER_A_STOP, "stage0_verify", "spec_architect", "plan_critic", "review_fanout", "merge_judge",
]);

/** Agents of these stages change the files of the project. */
export const STAGES_THAT_CHANGE_FILES: ReadonlySet<HandoffStage> = new Set(["wave_exec", "fixer", "recovery_architect"]);

/**
 * A coder repairs in its own chat, so one chat of BB may serve two stages of a run. It belongs to the later one; the row
 * of the earlier one keeps an id made of both. Everything that opens a chat goes through `chatOf`.
 */
export function idOfEarlierStage(threadId: string, stageKey: string): string {
  return threadId + "#" + stageKey;
}

export function chatOf(threadId: string): string {
  return threadId.split("#", 1)[0]!;
}
