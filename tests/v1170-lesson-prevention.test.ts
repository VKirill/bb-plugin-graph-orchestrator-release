import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { stageResultInputSchema } from "@/src/contracts/stage-result-schemas";
import { nightReviewerCheckResponseSchema, nightReviewerExtractResponseSchema, type NightLessonDraft, type NightLessonRecord } from "@/src/contracts/night-reviewer-schemas";
import { SHIFT_LEFT_RULE, stageResultProblems } from "@/src/modules/execution-pool";
import { buildEvidence, extract, lessonRequest, validateLesson } from "@/src/modules/night-reviewer";
import { createNightLessonsSqliteRepo } from "@/src/modules/night-reviewer/server";

const draft: NightLessonDraft = {
  title: "Cut a text at a whole sentence", when: "when a text is shortened", cause: "A rule ended in the middle of a word.",
  rule: "Shorten a text at the end of a sentence.", ownerRu: "Правило оборвалось на полуслове.", target: "agent", scope: "universal",
  evidence: ["s1.b1"], prevention: { stage: "structure", how: "One helper shortens every text." },
};
const record: NightLessonRecord = {
  ...draft, lessonId: "one", relatedTo: null, hidden: false, runCount: 1, runIds: ["run-one"], nightId: "night", createdAt: 1, updatedAt: 1,
};
const rule = { stage: "rule" as const, how: "Write it down.", whyNotEarlier: "Nothing checks prose." };

describe("the owner's shift-left rule in the night review", () => {
  it("reaches the model word for word", () => {
    expect(extract).toContain(SHIFT_LEFT_RULE);
  });

  it("keeps a lesson whose prevention is unusable, without the prevention", () => {
    const read = (prevention: unknown) => nightReviewerExtractResponseSchema.parse({
      lessons: [{ ...draft, mistake: "cut a text in the middle", sameAs: null, prevention }], skipped: [],
    }).lessons[0]!.prevention;
    expect(read(draft.prevention)).toEqual(draft.prevention);
    expect(read(rule)).toEqual(rule);
    // As the night model really writes it.
    for (const whyNotEarlier of [null, "", " "]) expect(read({ ...draft.prevention, whyNotEarlier })).toEqual(draft.prevention);
    expect(read({ ...rule, whyNotEarlier: "" })).toBeNull();
    expect([read({ stage: "rule", how: "Write it down." }), read("structure"), read(null)]).toEqual([null, null, null]);
  });

  it("leaves out a field nobody asked for instead of losing the answer", () => {
    const { lessons } = nightReviewerExtractResponseSchema.parse({ note: "x", lessons: [{ ...draft, mistake: "m", sameAs: null, confidence: 1 }], skipped: [] });
    expect(lessons[0]).not.toHaveProperty("confidence");
    const { results } = nightReviewerCheckResponseSchema.parse({
      results: [{ id: "P1", ok: false, wrong: "The evidence is another.", fix: { evidence: ["s2"], rule: "Better." }, drop: false }],
    });
    expect(results[0]!.fix).toEqual({ rule: "Better." });
  });

  it("offers work for structure and checks at once, for a rule only when the mistake came back", () => {
    expect(lessonRequest(record)?.button).toBe("Исключить ошибку");
    expect(lessonRequest({ ...record, prevention: { ...rule, stage: "check" } })?.button).toBe("Добавить проверку");
    expect(lessonRequest({ ...record, prevention: rule })).toBeNull();
    const agreed = lessonRequest({ ...record, prevention: rule, runCount: 2 })!;
    expect(agreed.prompt).toContain("до ответа файл не меняй");
    expect(agreed.prompt).toContain(rule.whyNotEarlier);
    expect(lessonRequest({ ...record, prevention: null })).toBeNull();
    expect(lessonRequest({ ...record, target: "orchestrator" })?.prompt).toContain("в проекте его плагина");
  });
});

it("takes a repair of a fault only when it says how its type of mistake is prevented", () => {
  const repair = { nodeId: "K1", title: "K1", prompt: "Repair it.", waveIndex: 0, ownsPaths: ["src/a.ts"], dependsOn: [], repairs: true };
  const problemsOf = (pipeline: object) => (prevention?: unknown) => stageResultProblems(
    "fixer", stageResultInputSchema.parse({ status: "pass", summary: "Repaired.", prevention }), pipeline as HandoffPipelineRecord, 0,
  );
  const problems = problemsOf({ routeKind: "fix", waveTasks: [repair] });
  expect(problems()).toEqual([expect.stringContaining("prevention is missing")]);
  expect(problems({ stage: "check", how: "A test.", whyNotEarlier: "" })).toEqual([expect.stringContaining("whyNotEarlier is missing")]);
  expect([problems(rule), problems({ stage: "structure", how: "A type.", whyNotEarlier: "" })]).toEqual([[], []]);
  // A repair round after a review may say it and need not.
  expect(problemsOf({ routeKind: "feature", waveTasks: [{ ...repair, repairs: false }] })()).toEqual([]);
});

it("reads again a run whose work was undone or never showed up live", () => {
  const pipeline = {
    runId: "run-one", routeKind: "fix", workType: "backend", status: "completed", title: "T", goal: "G", error: null,
  } as unknown as HandoffPipelineRecord;
  const clean = buildEvidence({ pipeline, stageThreads: [] });
  const undone = buildEvidence({ pipeline: { ...pipeline, revert: { commit: "a".repeat(40), message: "Prices vanished" } }, stageThreads: [] });
  const unseen = buildEvidence({
    pipeline: { ...pipeline, liveChecks: ["price", "basket"].map((page) => ({ nodeId: page, look: `Open the ${page} page.`, state: "not_seen" as const, note: "404" })) },
    stageThreads: [],
  });
  expect(unseen.text).toMatch(/price.*basket/);
  expect([clean.needsReview, undone.needsReview, unseen.needsReview]).toEqual([false, true, true]);
  expect(new Set([clean.hash, undone.hash, unseen.hash]).size).toBe(3);
  expect(undone.text).toContain("[run.undone] This work was undone later: Prices vanished");
  expect(validateLesson({ ...draft, mistake: "m", evidence: ["run.undone"] }, undone.ids)).toEqual([]);
});

it("remembers an opened request until the mistake comes back", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "go-"));
  const host = createFakePluginHost({ dataDir, pluginId: "graph-orchestrator" });
  try {
    const repo = createNightLessonsSqliteRepo(host.bb, { nowFn: () => 1000 });
    const { nightId } = repo.beginNight();
    const { newLessons } = repo.commitRunReview({
      nightId, runId: "run-one", evidenceHash: "1", newLessons: [{ ...draft, lessonId: "old", prevention: null }, { ...draft, lessonId: "new" }],
    });
    expect(newLessons.map(({ prevention }) => prevention)).toEqual([null, draft.prevention]);
    expect(repo.takeLesson("new")?.takenAt).toBe(1000);
    expect(repo.takeLesson("gone")).toBeNull();
    // The same run, read again: the mistake did not come back.
    repo.commitRunReview({ nightId, runId: "run-one", evidenceHash: "1b", merges: [{ lessonId: "new", variant: draft }] });
    expect(repo.listLessons().find(({ lessonId }) => lessonId === "new")?.takenAt).toBe(1000);
    const again = { ...draft, prevention: rule };
    const { mergedLessons } = repo.commitRunReview({
      nightId, runId: "run-two", evidenceHash: "2", merges: [{ lessonId: "new", variant: again }, { lessonId: "old", variant: again }],
    });
    // Its own prevention stays; a lesson from before the field gets the one of the repeat.
    expect(mergedLessons.map(({ takenAt, prevention, runCount }) => [takenAt, prevention?.stage, runCount]))
      .toEqual([[null, "structure", 2], [null, "rule", 2]]);
  } finally {
    await host.harness.lifecycle.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
