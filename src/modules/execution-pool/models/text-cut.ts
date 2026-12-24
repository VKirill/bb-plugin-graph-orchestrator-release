/** Shortens a text for a place that has a limit, without ending in the middle of a sentence where that can be helped. */

/** The beginning of a too long text, up to its last whole sentence or line; up to a word when there is none near. */
export function cutAtSentence(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const last = [...head.matchAll(/[.!?…](?=\s)|\n/g)].at(-1);
  if (last !== undefined && last.index >= limit / 2) return head.slice(0, last.index + 1).trimEnd();
  const room = head.slice(0, Math.max(0, limit - 1));
  const space = room.lastIndexOf(" ");
  return (space >= limit / 2 ? room.slice(0, space) : room).trimEnd() + "…";
}
