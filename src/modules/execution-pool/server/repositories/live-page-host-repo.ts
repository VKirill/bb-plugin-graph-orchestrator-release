/** Opens a page of the running product the way a visitor would: no session, no secrets, only reading. */
import { readLivePageHostInputSchema, type LivePageAnswer, type ReadLivePageHostInput } from "@/src/contracts/run-workspace-schemas";
import { errorText } from "./git-commands";

const PAGE_TIMEOUT_MS = 15_000;
const MOST_BYTES = 3 * 1024 * 1024;

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", ndash: "–", mdash: "—", laquo: "«", raquo: "»" };

/** Markup and line breaks may stand anywhere inside a sentence, so spaces are left out on both sides. */
const comparable = (text: string): string => text
  .replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = decimal === undefined ? parseInt(hex!, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  })
  .replace(/\s+/g, "");

/** What stands on the page for a reader. */
const readable = (html: string): string => html
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, "")
  .replace(/<[^>]*>/g, "");

/** `whole` is false when the page is longer than what was read: then a missing text proves nothing. */
async function textOf(response: Response): Promise<{ text: string; whole: boolean }> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let whole = reader === undefined;
  while (reader !== undefined && size < MOST_BYTES) {
    const { done, value } = await reader.read();
    if (done) {
      whole = true;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  await reader?.cancel().catch(() => undefined);
  return { text: Buffer.concat(chunks).toString("utf8"), whole };
}

export async function readLivePageOnHost(
  input: ReadLivePageHostInput,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<LivePageAnswer> {
  const { url, expect } = readLivePageHostInputSchema.parse(input);
  const timeout = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { "cache-control": "no-cache", "user-agent": "live-check" },
      signal: options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]),
    });
    const answered = "The page answered " + String(response.status);
    const { text, whole } = await textOf(response);
    const wanted = comparable(expect);
    const isHtml = /html/i.test(response.headers.get("content-type") ?? "") || /^\s*<(?:!doctype|html)/i.test(text);
    if (response.ok && comparable(isHtml ? readable(text) : text).includes(wanted)) {
      return { result: "shown", status: response.status, detail: answered + " and shows the expected text." };
    }
    const says = (result: "absent" | "unknown", what: string): LivePageAnswer => ({ result, status: response.status, detail: answered + what });
    // A page that is not there lacks the text. One that is closed, broken or too long says nothing about it.
    if (response.status === 404 || response.status === 410) return says("absent", ", so it is not there.");
    if (!response.ok) return says("unknown", ", so nobody can tell what it shows.");
    // A page that is put together in the browser has its texts only in there; whether they are shown, nobody can tell from here.
    if (comparable(text).includes(wanted)) return says("unknown", "; the expected text stands only in its data, not in what a reader sees.");
    return whole ? says("absent", ", but does not show the expected text.") : says("unknown", "; it is too long to be read to its end, and the expected text is not in the first part.");
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? ": " + error.cause.message : "";
    return { result: "unknown", status: null, detail: ("The page could not be opened: " + errorText(error) + cause).slice(0, 300) };
  }
}
