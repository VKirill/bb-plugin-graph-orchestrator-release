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

/** Whoever presses an answer says what stands on it. */
function wordsOfAnswer(data: Json): Omit<OwnerWords, "at">[] {
  const interaction = asJson(data["interaction"]);
  if (interaction["status"] !== "resolved" || asJson(interaction["payload"])["kind"] !== "user_question") return [];
  const answers = asJson(asJson(interaction["resolution"])["answers"]);
  return list(asJson(interaction["payload"])["questions"]).flatMap((question) => {
    const answer = asJson(answers[String(question["id"])]);
    const selected = Array.isArray(answer["selected"]) ? answer["selected"] : [];
    const chosen = list(question["options"]).filter(({ value }) => selected.includes(value)).flatMap(({ label, description }) => strings([label, description]));
    const [asked] = strings([question["prompt"]]);
    return [...chosen, ...strings([answer["freeText"]])].map((text) => ({ text, ...(asked === undefined ? {} : { asked }) }));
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
  const said: OwnerWords[] = [];
  let beforeSeq: number | undefined;
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const rows = list(await (listEvents as (args: Json) => Promise<unknown>).call(events, {
      threadId, types: TYPES, order: "desc", limit: PAGE, ...(beforeSeq === undefined ? {} : { beforeSeq }), ...(signal === undefined ? {} : { signal }),
    }));
    for (const { type, data, createdAt } of rows) {
      const words = type === "client/turn/requested" ? wordsOfMessage(asJson(data)) : wordsOfAnswer(asJson(data));
      said.push(...words.map((one) => ({ ...one, at: typeof createdAt === "number" ? createdAt : null })));
    }
    const last = rows.at(-1)?.["seq"];
    if (rows.length < PAGE || typeof last !== "number") break;
    beforeSeq = last;
  }
  return said;
}
