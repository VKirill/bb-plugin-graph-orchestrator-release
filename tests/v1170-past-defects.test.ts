import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ReviewFinding, StageResult } from "@/src/contracts/stage-result-schemas";
import { casesSchema, changesOf, loadCases, type Defect } from "@/tools/past-defects/cases";
import { readAnswer } from "@/tools/past-defects/model";
import { LINE_TOLERANCE, holdsTheRun, namedPlaces, scoreChange } from "@/tools/past-defects/score";

const root = fileURLToPath(new URL("..", import.meta.url));

function defect(id: string, file: string, lines: [number, number]): Defect {
  return {
    id, kind: "race", commit: "a".repeat(40), fix: "b".repeat(40), places: [{ file, lines }],
    wrong: "An invented thing that is wrong.", hurts: "Somebody invented meets it.", effect: "ordinary_use",
  };
}
function finding(problem: string, effect: ReviewFinding["effect"] = "ordinary_use"): ReviewFinding {
  return { problem, scenario: "Somebody does it at src/run.ts:100", effect };
}
const review = (...findings: ReviewFinding[]): StageResult => ({ status: findings.length > 0 ? "fail" : "pass", summary: "Read it.", blockers: [], findings });
const near = defect("near", "src/run.ts", [100, 110]);
const next = defect("next", "src/run.ts", [118, 125]);

describe("the list of past defects", () => {
  it("is valid and large enough to say something", async () => {
    const cases = await loadCases(root);
    expect(cases.defects.length).toBeGreaterThanOrEqual(20);
    expect(cases.clean.length).toBeGreaterThanOrEqual(4);
    expect(new Set(cases.defects.map(({ kind }) => kind)).size).toBeGreaterThanOrEqual(8);
    // Several defects of one change are looked for in one review.
    expect(changesOf(cases).flatMap(({ defects }) => defects)).toHaveLength(cases.defects.length);
    expect(cases.defects.map(({ effect }) => holdsTheRun(finding("x", effect)))).not.toContain(false);
  });

  it("refuses what the score could not tell apart", () => {
    const clean = [{ id: "clean", commit: "c".repeat(40), about: "An invented clean change" }];
    const accepts = (defects: unknown[]): boolean => casesSchema.safeParse({ defects, clean }).success;
    expect(accepts([near, next])).toBe(true);
    expect(accepts([near, { ...next, places: [{ file: "src/run.ts", lines: [110, 125] }] }])).toBe(false);
    expect(accepts([near, { ...next, id: "near" }])).toBe(false);
    expect(accepts([{ ...near, commit: "c".repeat(40) }])).toBe(false);
    expect(accepts([{ ...near, effect: "rare_case" }])).toBe(false);
  });
});

describe("the places a finding names", () => {
  it.each([
    ["src/run.ts:12 fails", [[12, 12]]],
    ["`src/run.ts`:12-20 fails", [[12, 20]]],
    ["src/run.ts:12:5 fails", [[12, 12]]],
    ["src/run.ts:12–20, 31: both fail", [[12, 20], [31, 31]]],
    ["src/run.ts#L12-L20 fails", [[12, 20]]],
    ["src/run.ts (lines 12 and 40) fails", [[12, 12], [40, 40]]],
    ["src/run.ts:12 calls it, and :45 drops it after 3 tries", [[12, 12], [45, 45]]],
    ["src/run.ts:12, 3 callers fail", [[12, 12]]],
    ["src/run.ts fails on 12 files", []],
  ])("are read from %s", (text, lines) => {
    expect(namedPlaces(text)).toEqual(lines.map((range) => ({ file: "src/run.ts", lines: range })));
  });

  it("belong to the file named before them", () => {
    expect(namedPlaces("src/a.ts:1 and src\\b.tsx:2")).toEqual([{ file: "src/a.ts", lines: [1, 1] }, { file: "src/b.tsx", lines: [2, 2] }]);
  });
});

describe("the score", () => {
  const outcome = (...findings: ReviewFinding[]) => scoreChange([near], review(...findings)).defects[0]!.outcome;

  it("counts a finding at the lines or close by, with the path short or in full", () => {
    expect(outcome(finding("src/run.ts:105 fails"))).toBe("found");
    expect(outcome(finding("run.ts:105 fails"))).toBe("found");
    expect(outcome(finding("/copies/review/src/run.ts:105 fails"))).toBe("found");
    expect(outcome(finding(`src/run.ts:${String(110 + LINE_TOLERANCE)} fails`))).toBe("found");
    expect(outcome(finding(`src/run.ts:${String(111 + LINE_TOLERANCE)} fails`))).toBe("missed");
    expect(outcome(finding("src/rerun.ts:105 fails"))).toBe("missed");
    // A whole function around the defect proves nothing.
    expect(outcome(finding("src/run.ts:85-112 fails"))).toBe("missed");
    expect(outcome(finding("src/run.ts:95-112 fails"))).toBe("found");
    // The place in the scenario is only where somebody meets it.
    expect(outcome(finding("It fails somewhere"))).toBe("missed");
    expect(outcome()).toBe("missed");
  });

  it("does not count what holds nothing, but shows that it was seen", () => {
    const [score] = scoreChange([near], review(finding("src/run.ts:105 fails", "rare_case"))).defects;
    expect(score).toMatchObject({ outcome: "missed", findings: [], noted: [{ effect: "rare_case" }] });
  });

  it("gives a finding to the nearest of two defects and leaves the rest to a person", () => {
    const score = scoreChange([near, next], review(finding("src/run.ts:119 fails"), finding("src/other.ts:5 fails")));
    expect(score.defects.map(({ id, outcome: result }) => [id, result])).toEqual([["near", "missed"], ["next", "found"]]);
    expect(score.others.map(({ problem }) => problem)).toEqual(["src/other.ts:5 fails"]);
  });

  it("takes no answer for a miss nowhere", () => {
    expect(scoreChange([near], null).defects[0]!.outcome).toBe("no answer");
  });
});

describe("the answer of a command", () => {
  const form = review(finding("src/run.ts:105 fails"));
  const claude = (extra: object): string => JSON.stringify({ type: "result", total_cost_usd: 0.5, modelUsage: { "model-a": {} }, ...extra });

  it("is the form alone, or what Claude Code puts around it", () => {
    expect(readAnswer("Starting\n" + JSON.stringify(form))).toEqual({ result: form, problem: null, costUsd: null, models: [] });
    expect(readAnswer(claude({ structured_output: form }))).toEqual({ result: form, problem: null, costUsd: 0.5, models: ["model-a"] });
  });

  it.each([
    ["nothing", ""],
    ["an error", claude({ is_error: true, result: "limit reached" })],
    ["text without the form", claude({ result: "All good" })],
    ["a review that was not possible", claude({ structured_output: { status: "blocked", summary: "No patch file." } })],
    ["a refusal without a finding", claude({ structured_output: { status: "fail", summary: "Bad.", findings: [] } })],
  ])("is none when it holds %s", (_, output) => {
    expect(readAnswer(output)).toMatchObject({ result: null, problem: expect.any(String) });
  });
});
