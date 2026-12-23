/**
 * BB gives an agent its tools and instructions when its session starts, and a running session keeps them. So a switch the
 * owner turns in the middle of a chat would do nothing until BB happens to start that session anew. This does it with the
 * next message that finds the chat idle: the message waits for a moment, the old session is let go, and the message starts
 * a new one with the same history.
 */
import type { StructuredLogger } from "@/src/shared/logger";
import { sessionHears } from "../../models/session-hears";
import type { MessageOnItsWay, Passage } from "../repositories/chat-session-repo";

const PROCEED: Passage = { action: "proceed" };
const ASK_AGAIN_MS = 1_000;
/** BB does not ask about a queued message twice within a second, and looks at the clock only every ten. */
const BB_ASKS_AGAIN_MS = 1_100;
/** So long nothing else goes ahead of the message that has waited. It may have been deleted meanwhile. */
const ITS_TURN_MS = 3_000;
/** BB gives up on a stop after four minutes at most. This is for a stop of which nothing is ever heard. */
const LONGEST_WAIT_MS = 300_000;

export interface SessionRenewal {
  /** The next turn of this chat needs a new session. */
  settingsChanged(threadId: string): void;
  /** The chat was deleted. */
  forget(threadId: string): void;
  /** Whether the agent of a chat has new tools but still its first instructions. Asked once, it is told and forgotten. */
  takeUnbriefed(threadId: string): boolean;
  /** Answers from memory. */
  passageOf(message: Pick<MessageOnItsWay, "threadId" | "hostId" | "providerId" | "isFirst" | "isChatFree" | "isHeldHere">): Passage;
}

interface Renewal {
  askedAt: number;
  /** Null while the session is being let go. */
  doneAt: number | null;
}

export function createSessionRenewal(deps: {
  release(chat: { threadId: string; hostId: string | null }): Promise<"released" | "kept">;
  askAgain(): Promise<void>;
  /** The chats that still wait for a new session, kept over a restart of the hub: their sessions live on another machine. */
  marks: { read(): Promise<string[]>; add(threadId: string): Promise<void>; remove(threadId: string): Promise<void> };
  nowFn(): number;
  logger: Pick<StructuredLogger, "warn">;
}): SessionRenewal {
  const outdated = new Set<string>();
  const keep = (saved: Promise<unknown>): void => {
    saved.catch((error: unknown) => { deps.logger.warn("marks", "Which chats need a new session was not saved", { error: error instanceof Error ? error.message : String(error) }); });
  };
  keep(deps.marks.read().then((threadIds) => { for (const threadId of threadIds) outdated.add(threadId); }));
  const renewals = new Map<string, Renewal>();
  const unbriefed = new Set<string>();

  async function renew({ providerId, ...chat }: { threadId: string; hostId: string | null; providerId: string | null }, renewal: Renewal): Promise<void> {
    const { threadId } = chat;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("BB did not say whether the session is gone.")), LONGEST_WAIT_MS);
    });
    // Taken off first: what the owner changes meanwhile asks for the next renewal.
    outdated.delete(threadId);
    try {
      if (await Promise.race([deps.release(chat), tooLong]) === "kept") outdated.add(threadId);
      else {
        if (!outdated.has(threadId)) keep(deps.marks.remove(threadId));
        if (sessionHears(providerId) === "tools") unbriefed.add(threadId);
      }
    } catch (error) {
      outdated.add(threadId);
      deps.logger.warn("renewSession", "The session of a chat could not be renewed", { threadId, error: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(timer);
    }
    renewal.doneAt = deps.nowFn();
    await deps.askAgain().catch(() => undefined);
    setTimeout(() => {
      if (renewals.get(threadId) === renewal) void deps.askAgain().catch(() => undefined);
    }, Math.max(0, renewal.askedAt + BB_ASKS_AGAIN_MS - deps.nowFn()));
  }

  return {
    settingsChanged(threadId) {
      outdated.add(threadId);
      keep(deps.marks.add(threadId));
    },
    forget(threadId) {
      renewals.delete(threadId);
      unbriefed.delete(threadId);
      if (outdated.delete(threadId)) keep(deps.marks.remove(threadId));
    },
    takeUnbriefed: (threadId) => unbriefed.delete(threadId),
    passageOf({ threadId, hostId, providerId, isFirst, isChatFree, isHeldHere }) {
      // A session that hears nothing new is not worth starting anew.
      if ((isFirst || sessionHears(providerId) === "nothing") && outdated.delete(threadId)) keep(deps.marks.remove(threadId));
      const now = deps.nowFn();
      let renewal = renewals.get(threadId);
      if (renewal !== undefined && renewal.doneAt !== null && (isHeldHere || now >= renewal.doneAt + ITS_TURN_MS)) {
        renewals.delete(threadId);
        if (isHeldHere) return PROCEED;
        renewal = undefined;
      }
      if (renewal === undefined) {
        // In a busy chat, or without its machine, BB keeps the message itself and asks again when it can go out.
        if (!outdated.has(threadId) || !isChatFree) return PROCEED;
        renewal = { askedAt: now, doneAt: null };
        renewals.set(threadId, renewal);
        void renew({ threadId, hostId, providerId }, renewal);
      }
      renewal.askedAt = now;
      return { action: "wait", reason: "Передаю агенту новые настройки оркестратора", recheckAt: now + ASK_AGAIN_MS };
    },
  };
}
