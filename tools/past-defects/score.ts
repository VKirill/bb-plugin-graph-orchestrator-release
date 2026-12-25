import type { FindingEffect, ReviewFinding, StageResult } from "@/src/contracts/stage-result-schemas";
import type { Defect, Place } from "./cases";

/**
 * So far beyond the lines of a defect a finding may reach: reviewers point at the call or at the head of a function. One
 * that names a wider stretch covers the defect by chance: in the first trial such a finding was about something else.
 */
export const LINE_TOLERANCE = 10;

const FILE = /[\w@.()[\]/\\-]*\w\.(?:tsx?|mts|cts|[cm]?jsx?|json|css|md|sql)(?![\w/\\])/g;
const RANGE = "L?\\d+(?:\\s*[-–—]\\s*L?\\d+)?";
/** `a.ts:12-20, 31`, `a.ts#L12`, `a.ts (line 12)`, and further on `lines 12 and 40` or a bare `:45` for the same file. */
const LINES = new RegExp(
  "(?:^[`'\"*)\\]]*[:#]|(?<=[\\s(`,;]):|\\blines?\\s+)(" + RANGE + "(?:\\s*(?:,|and|&)\\s*:?" + RANGE + "(?![\\w.]|\\s+[a-z]))*)", "gi",
);

/** The places a finding names, in its own order. */
export function namedPlaces(text: string): Place[] {
  const files = [...text.matchAll(FILE)];
  return files.flatMap((match, index) => {
    const file = match[0].replaceAll("\\", "/").replace(/^[([]+|^\.\//g, "");
    const rest = text.slice(match.index + match[0].length, files[index + 1]?.index);
    return [...rest.matchAll(LINES)].flatMap(([, list]) => [...list!.matchAll(new RegExp(RANGE, "gi"))].flatMap(([range]) => {
      const [from = 0, to = from] = [...range.matchAll(/\d+/g)].map(Number);
      return from < 1 || to < from ? [] : [{ file, lines: [from, to] as [number, number] }];
    }));
  });
}

/** A reviewer may shorten a path or write it in full; both end alike. */
function sameFile(named: string, file: string): boolean {
  return named === file || file.endsWith("/" + named) || named.endsWith("/" + file);
}

/** How far the named lines reach beyond those of the defect, at either end. */
function reach(named: Place, place: Place): number {
  return sameFile(named.file, place.file) ? Math.max(0, place.lines[0] - named.lines[0], named.lines[1] - place.lines[1]) : Infinity;
}

/** The defect a finding points at. Between two near ones the nearer counts, then the one named first. */
function defectOf(finding: ReviewFinding, defects: readonly Defect[]): string | null {
  const hits = namedPlaces(finding.problem).flatMap((named) => defects.map(({ id, places }) => ({
    id, gap: Math.min(...places.map((place) => reach(named, place))),
  }))).filter(({ gap }) => gap <= LINE_TOLERANCE);
  return hits.reduce<{ id: string; gap: number } | null>((best, hit) => (best === null || hit.gap < best.gap ? hit : best), null)?.id ?? null;
}

const EFFECTS_THAT_HOLD_NOTHING: ReadonlySet<FindingEffect> = new Set(["rare_case", "outside_change"]);

/** A harmless effect holds nothing, and neither does a number that says the owner accepted the finding earlier. */
export function holdsTheRun(finding: ReviewFinding): boolean {
  return !EFFECTS_THAT_HOLD_NOTHING.has(finding.effect) && finding.number?.startsWith("A") !== true;
}

export interface DefectScore {
  id: string;
  outcome: "found" | "missed" | "no answer";
  /** The findings that were counted, for whoever doubts the rule. */
  findings: ReviewFinding[];
  /** The reviewer saw it and called it something that holds nothing. That is a miss: nobody would have repaired it. */
  noted: ReviewFinding[];
}

export interface ChangeScore {
  defects: DefectScore[];
  /** Findings that would hold the run and belong to no known defect. In a clean change these are the false alarms. */
  others: ReviewFinding[];
  notedOthers: ReviewFinding[];
}

/** `result: null` is a review without an answer. It says nothing about the reviewer's eye, so it is no miss. */
export function scoreChange(defects: readonly Defect[], result: StageResult | null): ChangeScore {
  const findings = (result?.findings ?? []).map((finding) => ({ finding, defect: defectOf(finding, defects), holds: holdsTheRun(finding) }));
  const pick = (defect: string | null, holds: boolean): ReviewFinding[] =>
    findings.filter((entry) => entry.defect === defect && entry.holds === holds).map(({ finding }) => finding);
  return {
    defects: defects.map(({ id }) => {
      const found = pick(id, true);
      return { id, outcome: result === null ? "no answer" : found.length > 0 ? "found" : "missed", findings: found, noted: pick(id, false) };
    }),
    others: pick(null, true),
    notedOthers: pick(null, false),
  };
}
