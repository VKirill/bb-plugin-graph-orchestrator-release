/** The chats in which something was said lately, of every project. */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export interface RecentChat {
  threadId: string;
  /** "global" for a chat without a project. */
  projectId: string;
  title: string;
  updatedAt: number;
  /** Not started by another chat. */
  isOfOwner: boolean;
}

type Json = Record<string, unknown>;
const asJson = (value: unknown): Json => typeof value === "object" && value !== null ? value as Json : {};
const named = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;

const PAGE = 100;
const MOST_PAGES = 6;

/** Those of the owner first, then the latest. `isWhole` is false when BB did not give the list to its end. */
export async function listRecentChats(
  bb: BbPluginApi, { projectId, sinceMs, most, nowMs }: { projectId?: string | undefined; sinceMs: number; most: number; nowMs: number },
): Promise<{ chats: RecentChat[]; isWhole: boolean }> {
  const threads = asJson(asJson((bb as unknown as Json)["sdk"])["threads"]);
  const list = threads["list"];
  if (typeof list !== "function") return { chats: [], isWhole: false };
  const found = new Map<string, Json>();
  let isWhole = true;
  // BB orders its list by projects, so recent chats of the last project stand on the last page.
  for (let page = 0; page < MOST_PAGES; page += 1) {
    let answer: unknown;
    try {
      answer = await (list as (args: Json) => Promise<unknown>).call(threads, {
        limit: PAGE, offset: page * PAGE, archived: false, ...(projectId === undefined ? {} : { projectId }),
      });
    } catch {
      isWhole = false;
      break;
    }
    const rows = [answer, asJson(answer)["threads"], asJson(answer)["items"]].find((value): value is unknown[] => Array.isArray(value)) ?? [];
    const before = found.size;
    for (const row of rows.map(asJson)) {
      const id = named(row["id"]);
      if (id !== null && !found.has(id)) found.set(id, row);
    }
    if (rows.length < PAGE || found.size === before) break;
  }
  const chats = [...found].map(([threadId, row]): RecentChat => ({
    threadId, projectId: named(row["projectId"]) ?? "global", title: named(row["title"]) ?? named(row["titleFallback"]) ?? "Untitled thread",
    updatedAt: typeof row["updatedAt"] === "number" ? row["updatedAt"] : nowMs, isOfOwner: (row["parentThreadId"] ?? null) === null,
  }));
  return {
    isWhole,
    chats: chats.filter(({ updatedAt }) => updatedAt >= sinceMs)
      .sort((left, right) => Number(right.isOfOwner) - Number(left.isOfOwner) || right.updatedAt - left.updatedAt).slice(0, most),
  };
}
