/** Whoever wrote the code repairs it first, in the chat in which it was written. */
import type { HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { cardsOfRepair, chatOf, retryNumberOf } from "@/src/contracts/stage-keys";
import type { HandoffSpawnThreadPlan } from "./handoff-state-machine";

/** Said before the task of a repair that goes to its own author. */
export const OWN_WORK_NOTE = "You wrote this earlier in this chat, so you know why it is as it is. Reviewers have read it since, and other agents may " +
  "have changed files: look at what is there now before you edit. Your earlier form is closed; hand in a new one for this repair.";

/** A coder and a first repair are the same work under different settings. The stronger repair is never among them. */
const FIRST_AUTHOR_ROLES: ReadonlySet<string> = new Set(["code-worker", "frontend-worker", "fixer"]);

export type NoAuthorChatReason = "no_author_chat" | "different_model_or_escalation";

export type AuthorChat =
  | { chat: HandoffStageThreadRecord; skipped: null }
  | { chat: null; skipped: NoAuthorChatReason };

type Repair = Pick<HandoffSpawnThreadPlan, "stageKey" | "nodeId" | "modelRole">;
type Configured = { providerId: string; model: string } | null;

/**
 * The finished chat that wrote what this repair is about, or why somebody else has to look. A repair of one card goes to
 * whoever worked on that card last; a repair of several cards, or of the whole change, to whoever of them finished a
 * piece of work last. Another attempt after a broken one, or another model, starts a chat of its own.
 */
export function findAuthorChat(repair: Repair, stageThreads: readonly HandoffStageThreadRecord[], configured: Configured): AuthorChat {
  const none: AuthorChat = { chat: null, skipped: "no_author_chat" };
  if (retryNumberOf(repair.stageKey) > 0) return none;
  const cardsOf = ({ stageKey, nodeId }: Pick<HandoffStageThreadRecord, "stageKey" | "nodeId">): readonly string[] =>
    cardsOfRepair(stageKey)?.nodeIds ?? (nodeId === null ? [] : [nodeId]);
  const cards = cardsOf(repair);
  const written = stageThreads.filter((record) => (record.stage === "wave_exec" || record.stage === "fixer") &&
    (cards.length === 0 || cardsOf(record).some((id) => cards.includes(id))));
  // A chat that has served a later stage already, or still works on one, is not to be had.
  const isFree = ({ status, threadId }: HandoffStageThreadRecord): boolean => status === "completed" && chatOf(threadId) === threadId;
  // For one card nobody stands in for whoever worked on it last.
  const last = cards.length === 1 ? written.at(-1) : written.filter(isFree).at(-1);
  if (last === undefined || !isFree(last)) return none;
  // Under another name of the role only a setting that names this very model keeps the chat.
  const sameKindOfWork = last.modelRole === repair.modelRole ||
    (configured !== null && FIRST_AUTHOR_ROLES.has(last.modelRole) && FIRST_AUTHOR_ROLES.has(repair.modelRole));
  // The owner may have chosen another model since, or the repair asks for a stronger one.
  if (!sameKindOfWork || (configured !== null && (configured.providerId !== last.providerId || configured.model !== last.model))) {
    return { chat: null, skipped: "different_model_or_escalation" };
  }
  return { chat: last, skipped: null };
}
