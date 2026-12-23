/** The session of an agent: what is on its way to it, and starting it anew. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface MessageOnItsWay {
  threadId: string;
  /** What the sender wrote, without what plugins add for the agent only. */
  text: string;
  /** The skills called in it by a pill. */
  skills: string[];
  /** Written by the owner in a chat of their own, not sent by an agent, a plugin or BB. */
  isOfOwner: boolean;
  /** The first message of a chat: it has no session yet. */
  isFirst: boolean;
  /** Not started by another chat. */
  isRoot: boolean;
  /** Nothing runs or starts in the chat, and its machine is there. BB asks about every other message too, long before it can go out. */
  isChatFree: boolean;
  /** This plugin has kept the message waiting, and BB asks about it again. */
  isHeldHere: boolean;
  /** Kept until a time its sender chose. */
  isForLater: boolean;
  hostId: string | null;
  providerId: string | null;
}

/** "wait" keeps the message in the queue of the chat, where the owner reads the reason. */
export type Passage = { action: "proceed" } | { action: "wait"; reason: string; recheckAt: number };

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json => typeof value === "object" && value !== null ? value as Json : {};
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(asJson) : [];
/** A failed chat is not: a retry of its own may be planned there, and BB would put a message this plugin keeps behind it. */
const isFree = (status: unknown): boolean => status === "idle";

/**
 * Asked before every message of every chat in BB. A handler that throws or thinks for long would hold back the owner's
 * messages everywhere, so it has to answer from memory, and whatever goes wrong here lets the message through.
 */
export function onMessageOnItsWay(bb: BbPluginApi, decide: (message: MessageOnItsWay) => Passage, onError: (error: unknown) => void): boolean {
  const hooks = asJson(asJson(bb)["experimental_hooks"]);
  const on = hooks["on"];
  if (typeof on !== "function") return false;
  on.call(hooks, "message.dispatch", (context: unknown): Passage => {
    try {
      const { thread, input, initiator, senderThreadId, originPluginId, parentThreadId, host, queuedMessages } = asJson(context);
      const [{ id, status, providerId }, { id: hostId, status: hostStatus }] = [asJson(thread), asJson(host)];
      if (typeof id !== "string") return { action: "proceed" };
      const written = list(asJson(input)["blocks"]).filter(({ type, visibility }) => type === "text" && visibility !== "agent-only");
      const queued = list(queuedMessages);
      const waitingOn = asJson(queued[0]?.["waitingOn"]);
      return decide({
        threadId: id, hostId: typeof hostId === "string" ? hostId : null, providerId: typeof providerId === "string" ? providerId : null,
        isRoot: (parentThreadId ?? null) === null, isFirst: status === "pending", isChatFree: isFree(status) && hostStatus === "connected",
        text: written.flatMap(({ text }) => typeof text === "string" ? [text] : []).join("\n"),
        skills: written.flatMap(({ mentions }) => list(mentions)).map(({ resource }) => asJson(resource))
          .flatMap(({ kind, source, name }) => kind === "command" && source === "skill" && typeof name === "string" ? [name] : []),
        isOfOwner: initiator === "user" && [senderThreadId, originPluginId, parentThreadId].every((value) => (value ?? null) === null),
        isHeldHere: waitingOn["kind"] === "plugin" && waitingOn["pluginId"] === asJson(bb)["pluginId"],
        isForLater: queued.some(({ sendAt }) => typeof sendAt === "number" && sendAt > Date.now()),
      });
    } catch (error) {
      onError(error);
      return { action: "proceed" };
    }
  });
  return true;
}

/** Has BB ask again about the messages this plugin keeps waiting. */
export async function askAgainAboutMessages(bb: BbPluginApi): Promise<void> {
  const hooks = asJson(asJson(bb)["experimental_hooks"]);
  const recheck = hooks["recheck"];
  if (typeof recheck === "function") await recheck.call(hooks, "message.dispatch");
}

const AT_WORK = ["pending", "running", "paused"];
const UNANSWERED = ["pending", "resolving"];

/**
 * Lets go of the session of an idle chat. The next message starts it anew, with its history and with the tools and
 * instructions that hold by then. A stop would also end what the agent left running and close every card nobody has
 * answered yet, and it would interrupt a turn: with any of these the session is "kept". Settles once BB is done with it,
 * because a stop still on its way interrupts whatever has begun by then.
 */
export async function releaseSession(bb: BbPluginApi, { threadId, hostId }: { threadId: string; hostId: string | null }): Promise<"released" | "kept"> {
  const { threads: area, hosts } = asJson(asJson(bb)["sdk"]);
  const threads = asJson(area);
  /** Undefined where this BB has no such call. */
  const ask = async (owner: unknown, name: string, args: Json): Promise<unknown> => {
    const call = asJson(owner)[name];
    return typeof call === "function" ? await call.call(owner, args) : undefined;
  };
  const [tasks, chat] = await Promise.all([ask(threads["experimental_backgroundTasks"], "list", { threadId }), ask(threads, "get", { threadId })]);
  const cards = await ask(threads["interactions"], "list", { threadId });
  if (list(asJson(tasks)["backgroundTasks"]).some(({ taskStatus }) => AT_WORK.includes(String(taskStatus)))) return "kept";
  if (list(Array.isArray(cards) ? cards : asJson(cards)["interactions"]).some(({ status }) => UNANSWERED.includes(String(status)))) return "kept";
  if (!isFree(asJson(asJson(chat)["thread"] ?? chat)["status"])) return "kept";
  if (typeof threads["stop"] !== "function") throw new Error("This BB cannot let go of a session.");
  await ask(threads, "stop", { threadId });
  // BB answers as if all was well when the machine is gone. The session may be there again when it comes back.
  if (hostId === null) return "released";
  const host = asJson(await ask(hosts, "get", { hostId }));
  return (host["status"] ?? "connected") === "connected" ? "released" : "kept";
}
