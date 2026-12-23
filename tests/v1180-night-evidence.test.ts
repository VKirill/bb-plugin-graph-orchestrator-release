import { describe, expect, it } from "vitest";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { buildEvidence, isRealRemark, reviewStillCounts } from "@/src/modules/night-reviewer";

const pipeline = {
  runId: "run-one", routeKind: "fix", workType: "backend", status: "completed", title: "T", goal: "G", error: null, updatedAt: 100, liveChecks: [], revert: null,
} as unknown as HandoffPipelineRecord;
const stage = (over: object) => ({ stageKey: "verify", status: "completed", verdict: "fail", summary: "", error: null, blockers: [], updatedAt: 100, ...over }) as unknown as HandoffStageThreadRecord;
const unseen = (count: number, last: string) => Array.from({ length: count }, (_, index) => ({
  nodeId: "n" + String(index), look: `Open page ${String(index)} ` + "and look ".repeat(40), state: "not_seen" as const, note: index === count - 1 ? last : "404",
}));

describe("remarks of a reviewer", () => {
  it("count however short they are", () => {
    const blockers = ["Tests fail", '"Save" does nothing', "Нет теста"];
    const evidence = buildEvidence({ pipeline, stageThreads: [stage({ blockers })] });
    expect(evidence).toMatchObject({ needsReview: true, realRemarks: 3 });
    expect(evidence.text).not.toContain("junk");
    for (const [index, blocker] of blockers.entries()) expect(evidence.ids.get("s1.b" + String(index + 1))).toBe(blocker);
  });

  it("do not count when they say nothing or are pieces of the stage's own output", () => {
    for (const text of ["", "-", "42", "true,", '"src/a.ts",', '"src/a.ts": "x"', '"cut off', "}", "nodeId: \"N1\",", "HANDOFF_STATUS: pass", "```json", "None", "No blockers.", "n/a", "нет", "Нет замечаний"]) {
      expect(isRealRemark(text), text).toBe(false);
    }
  });
});

describe("the hash of a run", () => {
  const hash = (over: object, stages: HandoffStageThreadRecord[] = []) => buildEvidence({ pipeline: { ...pipeline, ...over } as HandoffPipelineRecord, stageThreads: stages });

  it("changes with every part, also with one that is cut in the text for the model", () => {
    const long = "x ".repeat(1500);
    const pairs = [
      ["live check", hash({ liveChecks: unseen(5, "404") }), hash({ liveChecks: unseen(5, "500") })],
      ["undone work", hash({ revert: { commit: "a", message: long + "one" } }), hash({ revert: { commit: "a", message: long + "two" } })],
      ["goal", hash({ goal: long + "one" }), hash({ goal: long + "two" })],
      ["summary", hash({}, [stage({ summary: long + "one" })]), hash({}, [stage({ summary: long + "two" })])],
      ["remark", hash({}, [stage({ blockers: [long + "one"] })]), hash({}, [stage({ blockers: [long + "two"] })])],
    ] as const;
    for (const [part, first, second] of pairs) {
      expect(second.text, part).toBe(first.text);
      expect(second.hash, part).not.toBe(first.hash);
    }
  });
});

describe("a review from an earlier night", () => {
  const since = (over: object, stages: HandoffStageThreadRecord[] = []) => reviewStillCounts({ pipeline: { ...pipeline, ...over } as HandoffPipelineRecord, stageThreads: stages }, 101);

  it("still counts while nothing was written to the run, whatever the hash is made of today", () => {
    expect([since({}, [stage({})]), since({ updatedAt: 101 }), since({}, [stage({ updatedAt: 200 })])]).toEqual([true, false, false]);
  });

  it("is no proof for what came after the delivery, because that leaves the time of the run alone", () => {
    expect([since({ liveChecks: unseen(1, "404") }), since({ revert: { commit: "a", message: "m" } })]).toEqual([false, false]);
  });
});
