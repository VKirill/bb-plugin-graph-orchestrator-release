import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { NightLessonDraft } from "@/src/contracts/night-reviewer-schemas";
import {
  createNightLessonsSqliteRepo,
  type NightLessonsSqliteRepo,
} from "../src/modules/night-reviewer/server/repositories/night-lessons-sqlite-repo";

type FakeHost = ReturnType<typeof createFakePluginHost>;

interface StorageFixture {
  dataDir: string;
  host: FakeHost;
  repo: NightLessonsSqliteRepo;
}

function makeLesson(overrides: Partial<NightLessonDraft> = {}): NightLessonDraft {
  return {
    title: "Verify structured output before storing it as a remark",
    when: "when saving reviewer output from an orchestrated stage",
    cause: "Machine output was stored as a remark, so the night reader treated the stage plan as a failure.",
    rule: "Classify structured machine output before storing it as a reviewer remark and keep the raw output in the log.",
    ownerRu: "Служебный журнал выглядел как ошибка. Урок: сохранять замечания отдельно от structured output.",
    target: "orchestrator",
    scope: "universal",
    evidence: ["s1.b1"],
    ...overrides,
  };
}

function makeAgentLesson(overrides: Partial<NightLessonDraft> = {}): NightLessonDraft {
  return makeLesson({
    title: "Run the focused verification before claiming completion",
    when: "when finishing a narrow coding slice with a dedicated test command",
    cause: "The worker claimed completion without running the focused test, so a syntax error reached review.",
    rule: "Run the focused verification command for the edited slice and inspect its output before claiming completion.",
    ownerRu: "Проверка не была запущена, и ошибка дошла до ревью. Урок: сначала запускать узкую проверку.",
    target: "agent",
    ...overrides,
  });
}

function makeStorageFixture(): StorageFixture {
  const dataDir = mkdtempSync(join(tmpdir(), "go-night-lessons-"));
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  const repo = createNightLessonsSqliteRepo(host.bb, {
    nowFn: () => 1_800_000_000_000,
  });
  return { dataDir, host, repo };
}

async function disposeStorageFixture(fixture: StorageFixture): Promise<void> {
  try {
    await fixture.host.harness.lifecycle.dispose();
  } finally {
    rmSync(fixture.dataDir, { recursive: true, force: true });
  }
}

describe("night-reviewer lesson storage", () => {
  it("commits new lessons, run links, relatedTo links, variants, and evidence hash atomically", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-1", model: "claude-haiku-5-5", startedAt: 100 });
      const first = repo.commitRunReview({
        nightId: "night-1",
        runId: "run-alpha",
        evidenceHash: "hash-alpha-1",
        newLessons: [
          { ...makeLesson(), lessonId: "lesson-orchestrator" },
          { ...makeLesson({ evidence: ["s1.b2"] }), lessonId: "lesson-related" },
        ],
        relatedToLinks: [{ lessonId: "lesson-related", relatedTo: "lesson-orchestrator" }],
        nowMs: 200,
      });

      expect(first.state).toEqual({
        runId: "run-alpha",
        evidenceHash: "hash-alpha-1",
        nightId: "night-1",
        reviewedAt: 200,
      });
      expect(first.newLessons).toHaveLength(2);
      expect(first.newLessons.map((lesson) => lesson.runCount)).toEqual([1, 1]);
      expect(first.affectedLessons.find((lesson) => lesson.lessonId === "lesson-related")?.relatedTo).toBe("lesson-orchestrator");

      const repeatVariant = makeLesson({
        title: "Keep structured logs out of reviewer remarks",
        cause: "A later run stored the same machine output in the remark field.",
        evidence: ["s2.b1"],
      });
      const second = repo.commitRunReview({
        nightId: "night-1",
        runId: "run-beta",
        evidenceHash: "hash-beta-1",
        merges: [{ lessonId: "lesson-orchestrator", variant: repeatVariant }],
        nowMs: 300,
      });
      expect(second.mergedLessons).toHaveLength(1);
      expect(second.mergedLessons[0]?.runCount).toBe(2);
      expect(second.mergedLessons[0]?.runIds).toEqual(["run-alpha", "run-beta"]);
      expect(repo.listVariants(["lesson-orchestrator"])).toHaveLength(1);

      repo.commitRunReview({
        nightId: "night-1",
        runId: "run-beta",
        evidenceHash: "hash-beta-2",
        merges: [{ lessonId: "lesson-orchestrator", variant: { ...repeatVariant, evidence: ["s3.b1"] } }],
        nowMs: 400,
      });
      expect(repo.listLessons({ includeHidden: true }).find((lesson) => lesson.lessonId === "lesson-orchestrator")?.runCount).toBe(2);
      expect(repo.listVariants(["lesson-orchestrator"])).toHaveLength(2);
      expect(repo.getRunReviewState("run-beta")?.evidenceHash).toBe("hash-beta-2");
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("keeps hidden rejected lessons out of the owner list but inside the repeat pool", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-hide", startedAt: 100 });
      repo.commitRunReview({
        nightId: "night-hide",
        runId: "run-hide",
        evidenceHash: "hash-hide",
        newLessons: [{ ...makeAgentLesson(), lessonId: "lesson-hidden" }],
      });

      const hidden = repo.hideLesson("lesson-hidden");
      expect(hidden?.hidden).toBe(true);
      expect(repo.listLessons().map((lesson) => lesson.lessonId)).not.toContain("lesson-hidden");
      expect(repo.listLessons({ includeHidden: true }).map((lesson) => lesson.lessonId)).toContain("lesson-hidden");
      expect(repo.listRepeatPoolLessons("agent").map((lesson) => lesson.lessonId)).toContain("lesson-hidden");
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("rolls back lessons, links, variants, and evidence hash when any part of the run commit fails", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-rollback", startedAt: 100 });

      expect(() =>
        repo.commitRunReview({
          nightId: "night-rollback",
          runId: "run-rollback",
          evidenceHash: "hash-rollback",
          newLessons: [{ ...makeLesson(), lessonId: "lesson-rolled-back" }],
          relatedToLinks: [{ lessonId: "lesson-rolled-back", relatedTo: "missing-lesson" }],
        }),
      ).toThrow(/night lesson not found/);

      expect(repo.listLessons({ includeHidden: true })).toEqual([]);
      expect(repo.listVariants()).toEqual([]);
      expect(repo.getRunReviewState("run-rollback")).toBeNull();
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("never links agent and orchestrator lessons and rolls the whole run commit back", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-targets", startedAt: 100 });
      repo.commitRunReview({
        nightId: "night-targets",
        runId: "run-target-base",
        evidenceHash: "hash-target-base",
        newLessons: [{ ...makeLesson(), lessonId: "lesson-orchestrator-target" }],
      });

      expect(() =>
        repo.commitRunReview({
          nightId: "night-targets",
          runId: "run-target-fail",
          evidenceHash: "hash-target-fail",
          newLessons: [{ ...makeAgentLesson(), lessonId: "lesson-agent-target" }],
          relatedToLinks: [{ lessonId: "lesson-agent-target", relatedTo: "lesson-orchestrator-target" }],
        }),
      ).toThrow(/different targets/);

      expect(repo.getRunReviewState("run-target-fail")).toBeNull();
      expect(repo.listLessons({ includeHidden: true }).map((lesson) => lesson.lessonId)).not.toContain("lesson-agent-target");

      expect(() =>
        repo.commitRunReview({
          nightId: "night-targets",
          runId: "run-target-merge-fail",
          evidenceHash: "hash-target-merge-fail",
          merges: [{ lessonId: "lesson-orchestrator-target", variant: makeAgentLesson() }],
        }),
      ).toThrow(/different targets/);
      expect(repo.getRunReviewState("run-target-merge-fail")).toBeNull();
      expect(repo.listVariants(["lesson-orchestrator-target"])).toEqual([]);
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("reclaims only a stale running night and leaves a fresh running lock intact", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-stale", startedAt: 100 });

      expect(repo.reclaimStaleRunningNight({ staleBefore: 100, completedAt: 150 })).toBeNull();
      expect(repo.getRunningNight()?.nightId).toBe("night-stale");
      expect(repo.touchRunningNight("night-stale", 140)).toBe(true);
      expect(repo.reclaimStaleRunningNight({ staleBefore: 140, completedAt: 150 })).toBeNull();
      expect(repo.getRunningNight()?.nightId).toBe("night-stale");

      const reclaimed = repo.reclaimStaleRunningNight({ staleBefore: 141, completedAt: 150 });
      expect(reclaimed).toMatchObject({
        nightId: "night-stale",
        status: "failed",
        completedAt: 150,
        error: "stale running night reclaimed after a crash or process restart",
      });
      expect(repo.getRunningNight()).toBeNull();
      expect(() => repo.beginNight({ nightId: "night-after-reclaim", startedAt: 160 })).not.toThrow();
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("keeps a latest-night repeat of the oldest visible lesson inside the owner listing limit", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-old", startedAt: 100 });
      repo.commitRunReview({
        nightId: "night-old",
        runId: "run-oldest",
        evidenceHash: "hash-oldest",
        newLessons: [{ ...makeLesson(), lessonId: "lesson-oldest" }],
        nowMs: 100,
      });
      for (let index = 0; index < 500; index += 1) {
        repo.commitRunReview({
          nightId: "night-old",
          runId: `run-filler-${index}`,
          evidenceHash: `hash-filler-${index}`,
          newLessons: [{
            ...makeLesson({ title: `Invented filler lesson ${index} with enough reusable detail` }),
            lessonId: `lesson-filler-${index}`,
          }],
          nowMs: 200 + index,
        });
      }
      repo.finishNight({ nightId: "night-old", completedAt: 800 });
      repo.beginNight({ nightId: "night-latest", startedAt: 900 });
      repo.commitRunReview({
        nightId: "night-latest",
        runId: "run-latest-repeat",
        evidenceHash: "hash-latest-repeat",
        merges: [{
          lessonId: "lesson-oldest",
          variant: makeLesson({
            title: "Keep the oldest repeated lesson visible",
            evidence: ["s2.b1"],
          }),
        }],
        nowMs: 950,
      });

      const listed = repo.listLessons({ limit: 500 });

      expect(listed).toHaveLength(500);
      expect(listed.some((lesson) => lesson.lessonId === "lesson-oldest")).toBe(true);
      const oldest = listed.find((lesson) => lesson.lessonId === "lesson-oldest");
      expect(oldest?.runCount).toBe(2);
    } finally {
      await disposeStorageFixture(fixture);
    }
  });

  it("permits only one running night until the active night is finished", async () => {
    const fixture = makeStorageFixture();
    try {
      const { repo } = fixture;
      repo.beginNight({ nightId: "night-first", startedAt: 100 });
      expect(repo.getRunningNight()?.nightId).toBe("night-first");
      expect(() => repo.beginNight({ nightId: "night-second", startedAt: 200 })).toThrow();

      const finished = repo.finishNight({
        nightId: "night-first",
        completedAt: 300,
        runsRead: 2,
        newLessons: 1,
        repeats: 1,
        skipped: 1,
        skippedRuns: [{ runId: "run-skip", reason: "unchanged evidence" }],
      });
      expect(finished).toMatchObject({
        nightId: "night-first",
        status: "completed",
        runsRead: 2,
        newLessons: 1,
        repeats: 1,
        skipped: 1,
        skipReason: null,
        dryRun: false,
      });
      expect(repo.getRunningNight()).toBeNull();
      expect(() => repo.beginNight({ nightId: "night-second", startedAt: 400 })).not.toThrow();
    } finally {
      await disposeStorageFixture(fixture);
    }
  });
});
