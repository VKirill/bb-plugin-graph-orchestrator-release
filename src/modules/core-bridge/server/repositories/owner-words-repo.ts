/** What the owner themselves wrote and pressed in a chat. BB keeps it word for word, so an agent's quote can be looked up. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface OwnerWords {
  text: string;
  at: number | null;
  /** The question that was answered with it. It is not theirs: whoever presses "Нет" did not say what it asks. */
  asked?: string;
}

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json => typeof value === "object" && value !== null ? value as Json : {};
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(asJson) : [];
const strings = (values: readonly unknown[]): string[] => values.filter((value): value is string => typeof value === "string" && value.trim() !== "");

/** BB says "user" for whatever is no agent, also for a plugin or an automation. Only the request behind a message names its sender. */
function wordsOfMessage(data: Json): Pick<OwnerWords, "text">[] {
  const isOwner = data["initiator"] === "user" && (data["senderThreadId"] ?? null) === null && (data["originPluginId"] ?? null) === null;
  return !isOwner ? [] : [{ text: strings(list(data["input"]).map((part) => part["type"] === "text" && part["visibility"] !== "agent-only" ? part["text"] : null)).join("\n") }];
}

const said = (chosen: readonly Json[], ownWords: unknown, question: unknown): Omit<OwnerWords, "at">[] => {
  const [asked] = strings([question]);
  return [...chosen.flatMap(({ label, description }) => strings([label, description])), ...strings([ownWords])]
    .map((text) => ({ text, ...(asked === undefined ? {} : { asked }) }));
};

/** The plugin of BB that shows the questions of agents without cards of their own, such as Gemini, Devin and Pi. */
const CARDS_OF_BB = "ask-user-question";

/** Every way to read a line as whole labels, each at most once: "Да, Нет". */
const waysToRead = (line: string, options: readonly Json[]): Json[][] => options.flatMap((option) => {
  const others = options.filter((other) => other !== option);
  const { label } = option;
  if (typeof label !== "string" || label === "" || !line.startsWith(label)) return [];
  if (line === label) return [[option]];
  return line.startsWith(", ", label.length) ? waysToRead(line.slice(label.length + 2), others).map((rest) => [option, ...rest]) : [];
});

/**
 * It keeps an answer as one line, "Да, Нет; мои слова", and says beside it what was typed. Only labels that can be read in
 * one way count as pressed: what stands under an answer was written by an agent and must not become words of the owner.
 */
function readLine(line: string, { options, multiSelect }: Json, typed: { alone: unknown; beside: unknown }): { chosen: Json[]; ownWords: unknown } {
  const tail = typeof typed.beside === "string" ? "; " + typed.beside : "";
  if (line === typed.alone || !line.endsWith(tail)) return { chosen: [], ownWords: line };
  const labels = line.slice(0, line.length - tail.length);
  const ways = waysToRead(labels, list(options)).filter((way) => multiSelect === true || way.length === 1);
  return ways.length === 1 ? { chosen: ways[0]!, ownWords: tail === "" ? null : typed.beside } : { chosen: [], ownWords: line };
}

/** Whoever presses an answer says what stands on it. */
function wordsOfAnswer(data: Json): Omit<OwnerWords, "at">[] {
  const interaction = asJson(data["interaction"]);
  if (interaction["status"] !== "resolved") return [];
  const [payload, resolution] = [asJson(interaction["payload"]), asJson(interaction["resolution"])];
  if (payload["kind"] === "user_question") {
    const answers = asJson(resolution["answers"]);
    return list(payload["questions"]).flatMap((question) => {
      const answer = asJson(answers[String(question["id"])]);
      const selected = Array.isArray(answer["selected"]) ? answer["selected"] : [];
      return said(list(question["options"]).filter(({ value }) => selected.includes(value)), answer["freeText"], question["prompt"]);
    });
  }
  // The form of any other plugin says what that plugin wants it to say.
  if (payload["kind"] !== "plugin" || asJson(interaction["origin"])["pluginId"] !== CARDS_OF_BB) return [];
  const card = asJson(asJson(resolution["description"])["payload"]);
  const answers = asJson(card["answers"]);
  return list(card["questions"]).flatMap((question) => {
    const asked = String(question["question"]);
    const line = answers[asked];
    if (typeof line !== "string") return [];
    const { chosen, ownWords } = readLine(line, question, { alone: card["response"], beside: asJson(asJson(card["annotations"])[asked])["notes"] });
    return said(chosen, ownWords, asked);
  });
}

const PAGE = 100;
const MOST_PAGES = 5;
const TYPES = ["client/turn/requested", "system/interaction/lifecycle"];

/** The latest first. Null when this BB does not keep who sent a message; nobody can say then what the owner said. */
export async function readOwnerWords(bb: BbPluginApi, { threadId, signal }: { threadId: string; signal?: AbortSignal | undefined }): Promise<OwnerWords[] | null> {
  const events = asJson(asJson(asJson((bb as unknown as Json)["sdk"])["threads"])["events"]);
  const listEvents = events["list"];
  if (typeof listEvents !== "function") return null;
  const words: OwnerWords[] = [];
  let beforeSeq: number | undefined;
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const rows = list(await (listEvents as (args: Json) => Promise<unknown>).call(events, {
      threadId, types: TYPES, order: "desc", limit: PAGE, ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(signal === undefined ? {} : { signal }),
    }));
    for (const { type, data, createdAt } of rows) {
      const found = type === "client/turn/requested" ? wordsOfMessage(asJson(data)) : wordsOfAnswer(asJson(data));
      words.push(...found.map((one) => ({ ...one, at: typeof createdAt === "number" ? createdAt : null })));
    }
    const last = rows.at(-1)?.["seq"];
    if (rows.length < PAGE || typeof last !== "number") break;
    beforeSeq = last;
  }
  return words;
}
