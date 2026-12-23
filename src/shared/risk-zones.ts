/**
 * Places where a mistake costs most, as paths and patterns. One rule says which files lie in them: for a request, for the
 * change a run made, and for the setup that names them. Pure.
 */

/** Every file counts. Any other pattern of nothing but wildcards counts for none: it says no place and is mostly a slip. */
export const WHOLE_FOLDER = "./**";

/** One spelling per file: `src/./a.ts`, `src//a.ts` and `src\\a.ts` are all `src/a.ts`. */
export function normalizeRepoPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".").join("/");
}

/** Two spellings that differ only in case are one file on macOS and Windows. */
export function repoPathKey(raw: string): string {
  return normalizeRepoPath(raw).toLowerCase();
}

/** What stands between the `**` of a zone. */
function partsOf(zone: string): string[][] {
  return normalizeRepoPath(zone).split(/(?:^|\/)\*{2,}(?=\/|$)/).map((part) => part.split("/").filter((segment) => segment !== "")).filter((part) => part.length > 0);
}

const namesAPlace = (parts: readonly (readonly string[])[]): boolean => parts.some((part) => part.some((segment) => /[^*?]/.test(segment)));

function segmentMatches(segment: string, pattern: string): boolean {
  if (!/[*?]/.test(pattern)) return segment.toLowerCase() === pattern.toLowerCase();
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp("^" + source + "$", "i").test(segment);
}

/** Where the part ends when it stands in the path from `from` on, as early as it can. Null when it does not. */
function endOfPart(part: readonly string[], segments: readonly string[], from: number): number | null {
  for (let start = from; start + part.length <= segments.length; start += 1) {
    if (part.every((name, offset) => segmentMatches(segments[start + offset]!, name))) return start + part.length;
  }
  return null;
}

/**
 * A zone matches whole folder or file names, so `auth/**` does not catch `src/authors/list.ts`. It matches at
 * any depth, and `**` stands for any number of folders: `src/**\/vault/**` catches `src/lib/vault/index.ts`.
 */
export function matchesRiskZone(rawPath: string, zone: string): boolean {
  if (zone === WHOLE_FOLDER) return true;
  const parts = partsOf(zone);
  if (!namesAPlace(parts)) return false;
  const segments = normalizeRepoPath(rawPath).split("/");
  let from: number | null = 0;
  for (const part of parts) {
    from = endOfPart(part, segments, from);
    if (from === null) return false;
  }
  return true;
}

/** What is left of a zone behind the way into a folder: of `apps/bot/src/pay/**` behind `apps/bot` it is `src/pay/**`. */
function restsOf(zone: string, way: readonly string[]): string[] {
  const parts = partsOf(zone);
  if (!namesAPlace(parts)) return [];
  const ending = /(?:^|\/)\*{2,}$/.test(normalizeRepoPath(zone)) ? "/**" : "";
  const spelled = (start: "" | "**/", left: readonly (readonly string[])[]): string =>
    namesAPlace(left) ? start + left.map((part) => part.join("/")).join("/**/") + ending : WHOLE_FOLDER;
  let passed = 0;
  let from = 0;
  for (; passed < parts.length; passed += 1) {
    const end = endOfPart(parts[passed]!, way, from);
    if (end === null) break;
    from = end;
  }
  const rests = passed === 0 ? [] : [spelled("**/", parts.slice(passed))];
  // The next part may begin on the way and end in the folder.
  const [next = [], ...later] = parts.slice(passed);
  for (let start = from; start < way.length; start += 1) {
    const onTheWay = way.slice(start);
    if (onTheWay.length < next.length && onTheWay.every((name, offset) => segmentMatches(name, next[offset]!))) {
      rests.push(spelled("", [next.slice(onTheWay.length), ...later]));
    }
  }
  return rests;
}

/**
 * The zones of the top of a repository for work in a folder inside it; `way` leads down to that folder: "apps/bot".
 * Work names its files from the folder while it is planned and from the top once its change is measured, so each zone
 * stays as it is and stands there a second time as it reads from the folder. That one may cover more than the first, as
 * it matches at any depth, and never less.
 */
export function zonesSeenFrom(way: string, zones: readonly string[]): string[] {
  const names = normalizeRepoPath(way).split("/");
  return [...new Set(zones.flatMap((zone) => [zone, ...restsOf(zone, names)]))];
}
