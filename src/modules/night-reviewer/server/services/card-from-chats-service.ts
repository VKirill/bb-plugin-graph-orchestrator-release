import type { ProjectCard } from "@/src/contracts/project-card-schemas";
import type { OwnerWords, RecentChat } from "@/src/modules/core-bridge/server";
import { findWords, type FromChats } from "@/src/modules/pm-room/server";
import type { StructuredLogger } from "@/src/shared/logger";
import { redactForOutside } from "@/src/shared/redaction";
import { CARD_FROM_CHATS_PROMPT, type CardFromChats, cardFromChatsInput, cardFromChatsSchema } from "../../models/card-from-chats";
import type { NightModelCaller } from "../repositories/night-model-client-repo";

export interface CardFromChatsDeps {
  listChats(): Promise<RecentChat[]>;
  readOwnerWords(threadId: string, signal: AbortSignal | undefined): Promise<OwnerWords[] | null>;
  /** Null for a chat of which nobody can say what project it is about, or whose project is not set up. */
  cardOfChat(chat: { projectId: string; threadId: string; signal: AbortSignal | undefined }): Promise<CardOfChat | null>;
  propose(input: { projectId: string; workspaceRoot: string; hostId: string; found: FromChats }): Promise<number>;
  modelCaller: Pick<NightModelCaller, "runNightReviewModel">;
  modelName(): Promise<string>;
  /** Machines on which the model may answer when the one of the project cannot. */
  listModelHostIds(signal: AbortSignal | undefined): Promise<readonly string[]>;
  nowFn(): number;
  logger: StructuredLogger;
}

/** Chats in several folders of one program have one card, and one `key`. */
interface CardOfChat { key: string; workspaceRoot: string; hostId: string; card: ProjectCard }
interface Said extends OwnerWords { threadId: string }
interface DayOfProject { projectId: string; of: CardOfChat; said: Said[] }

const A_DAY_MS = 24 * 60 * 60_000;
const MODEL_MS = 90_000;
/** A message that long is a pasted text and not what the owner says about the project. */
const LONGEST_MESSAGE = 6000;

/** "@shop_bot" stands in "@shop_bot_test" too, and is another bot. */
function standsWhole(address: string, text: string): boolean {
  for (let at = text.indexOf(address); at !== -1; at = text.indexOf(address, at + 1)) {
    if (!/[\p{L}\p{N}_@/.-]$/u.test(text.slice(0, at)) && !/^(?:[\p{L}\p{N}_/-]|\.[\p{L}\p{N}])/u.test(text.slice(at + address.length))) return true;
  }
  return false;
}

const isCyrillic = (text: string): boolean => /\p{Script=Cyrillic}/u.test(text);

/** Only what stands in the messages: a model may tell what was never said. Told in another language, a rule keeps the words of the owner. */
function whatWasSaid({ links, rules }: CardFromChats, said: readonly Said[]): FromChats {
  return {
    links: links.filter(({ address }) => said.some(({ text }) => standsWhole(address.trim(), text))),
    rules: rules.flatMap(({ kind, text, quote }) => {
      const found = said.flatMap((one) => findWords(quote, [one], one.threadId) ?? [])[0];
      return found === undefined ? [] : [{ kind, text: isCyrillic(text) === isCyrillic(quote) ? text : quote.slice(0, 300), said: found }];
    }),
  };
}

export function createCardFromChatsService(deps: CardFromChatsDeps): { runNight(signal?: AbortSignal): Promise<{ projects: number; proposed: number; failed: number }> } {
  const { logger } = deps;

  /** What the owner said today, by the project it is about. */
  async function daysOfProjects(signal: AbortSignal | undefined): Promise<DayOfProject[]> {
    const since = deps.nowFn() - A_DAY_MS;
    const days = new Map<string, DayOfProject>();
    for (const { threadId, projectId, isOfOwner } of await deps.listChats()) {
      if (!isOfOwner || projectId === "global") continue;
      try {
        const words = (await deps.readOwnerWords(threadId, signal))?.filter(({ text, at }) => at !== null && at >= since && text.trim() !== "" && text.length <= LONGEST_MESSAGE) ?? [];
        if (words.length === 0) continue;
        const of = await deps.cardOfChat({ projectId, threadId, signal });
        if (of === null) continue;
        const day = days.get(of.key) ?? { projectId, of, said: [] };
        day.said.push(...words.map((one) => ({ ...one, threadId })));
        days.set(of.key, day);
      } catch (error) {
        logger.warn("cardFromChats", "A chat could not be read", { threadId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return [...days.values()];
  }

  async function read({ of, said }: DayOfProject, signal: AbortSignal | undefined): Promise<CardFromChats> {
    const latestFirst = [...said].sort((left, right) => (right.at ?? 0) - (left.at ?? 0));
    const userText = redactForOutside(cardFromChatsInput(of.card, latestFirst.map(({ text }) => redactForOutside(text))));
    const model = await deps.modelName();
    let problem = "no machine is connected";
    for (const hostId of new Set([of.hostId, ...await deps.listModelHostIds(signal)])) {
      signal?.throwIfAborted();
      const answer = await deps.modelCaller.runNightReviewModel({ model, systemPrompt: CARD_FROM_CHATS_PROMPT, userText, timeoutMs: MODEL_MS }, { hostId, timeoutMs: MODEL_MS, ...(signal === undefined ? {} : { signal }) });
      if (answer.ok) return cardFromChatsSchema.parse(answer.json);
      problem = answer.code + ": " + answer.message;
    }
    throw new Error("The model did not answer: " + problem);
  }

  return {
    async runNight(signal) {
      const result = { projects: 0, proposed: 0, failed: 0 };
      for (const day of await daysOfProjects(signal)) {
        signal?.throwIfAborted();
        const { projectId, of: { workspaceRoot, hostId } } = day;
        try {
          result.proposed += await deps.propose({ projectId, workspaceRoot, hostId, found: whatWasSaid(await read(day, signal), day.said) });
          result.projects += 1;
        } catch (error) {
          result.failed += 1;
          logger.warn("cardFromChats", "What was said about a project today could not be read", { projectId, workspaceRoot, error: error instanceof Error ? error.message : String(error) });
        }
      }
      logger.info("cardFromChats", "The chats of the day were read for the project cards", result);
      if (result.failed > 0 && result.projects === 0) throw new Error("No project card could be looked after tonight");
      return result;
    },
  };
}
