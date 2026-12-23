/** Whoever wrote a card repairs it first, in the chat in which it was written. */
import type { HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { cardsOfRepair, chatOf, retryNumberOf } from "@/src/contracts/stage-keys";
import type { HandoffSpawnThreadPlan } from "./handoff-state-machine";

/** Said before the task of a repair that goes to its own author. */
export const OWN_WORK_NOTE = "You wrote this earlier in this chat, so you know why it is as it is. Reviewers have read it since, and other agents may " +
  "have changed files: look at what is there now before you edit. Your earlier form is closed; hand in a new one for this repair.";

/**
 * The finished chat that wrote the one card this repair is about, or null when somebody else has to look: a repair of
 * several cards, a stronger model, or another attempt after this chat broke off.
 */
export function chatOfTheAuthor(
  repair: Pick<HandoffSpawnThreadPlan, "stageKey" | "nodeId" | "modelRole">,
  stageThreads: readonly HandoffStageThreadRecord[],
  configured: { providerId: string; model: string } | null,
): HandoffStageThreadRecord | null {
  const cards = cardsOfRepair(repair.stageKey)?.nodeIds ?? (repair.nodeId === null ? [] : [repair.nodeId]);
  if (cards.length !== 1 || retryNumberOf(repair.stageKey) > 0) return null;
  const isAboutTheCard = ({ stageKey, nodeId }: HandoffStageThreadRecord): boolean =>
    (cardsOfRepair(stageKey)?.nodeIds ?? (nodeId === null ? [] : [nodeId])).includes(cards[0]!);
  const last = stageThreads.filter((record) => (record.stage === "wave_exec" || record.stage === "fixer") && isAboutTheCard(record)).at(-1);
  if (last === undefined || last.status !== "completed" || last.modelRole !== repair.modelRole) return null;
  // The chat has served a later stage already, or the owner chose another model since.
  if (chatOf(last.threadId) !== last.threadId) return null;
  return configured !== null && (configured.providerId !== last.providerId || configured.model !== last.model) ? null : last;
}
