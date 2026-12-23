import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS } from "@/src/contracts/host";
import type { HandoffPipelineStatus } from "@/src/contracts/handoff-schemas";
import type { NightLessonProposal } from "@/src/contracts/night-reviewer-schemas";
import { createHandoffSqliteRepo, type HandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import {
  DEFAULT_MAX_NEW_LESSONS_PER_NIGHT,
  createNightLessonsSqliteRepo,
  createNightModelClientRepo,
  createNightReviewerService,
  type NightLessonsSqliteRepo,
  type NightReviewerService,
} from "@/src/modules/night-reviewer/server";
import { createLogger } from "@/src/shared/logger";

const fakeModelPath = fileURLToPath(
  new URL("./fixtures/night-reviewer/scenarios/fake-night-model.mjs", import.meta.url),
);

type FakeHost = ReturnType<typeof createFakePluginHost>;

interface FakeNightModelLogEntry {
  index: number;
  type: string;
  mode: string;
  argv: string[];
  stdin: string;
  systemPrompt: string;
  model: string | null;
}

interface SeedRunOptions {
  runId: string;
  status?: HandoffPipelineStatus;
  error?: string | null;
  remarks?: string[];
  stageError?: string | null;
  summary?: string;
}

interface NightIntegrationHarness {
  root: string;
  host: FakeHost;
  handoffRepo: HandoffSqliteRepo;
  lessonsRepo: NightLessonsSqliteRepo;
  service: NightReviewerService;
  scenarioPath: string;
  logPath: string;
  writeScenario: (rules: Array<Record<string, unknown>>) => void;
  readLog: () => FakeNightModelLogEntry[];
  seedRun: (options: SeedRunOptions) => ReturnType<HandoffSqliteRepo["getPipelineByRunId"]>;
  dispose: () => Promise<void>;
}

function makeHarness(serviceOptions: {
  pipelineScanLimit?: number;
  pipelineScanPageSize?: number;
  staleRunningMs?: number;
  maxNewLessonsPerNight?: number;
} = {}): NightIntegrationHarness {
  const root = mkdtempSync(join(tmpdir(), "night-reviewer-integration-"));
  const dataDir = join(root, "bb-data");
  const scenarioPath = join(root, "scenario.json");
  const logPath = join(root, "model-calls.jsonl");
  writeFileSync(scenarioPath, JSON.stringify({ rules: [] }), "utf8");
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  const logger = createLogger("NightReviewerIntegrationTest", { sink: () => undefined });
  let now = 1_800_000_000_000;
  const nowFn = (): number => {
    now += 1;
    return now;
  };
  const lessonsRepo = createNightLessonsSqliteRepo(host.bb, { nowFn, logger });
  const handoffRepo = createHandoffSqliteRepo(host.bb, { nowFn, logger });
  const modelCaller = createNightModelClientRepo(host.bb, {
    allowLocalHostFallback: true,
    logger,
    localHostOptions: {
      executable: {
        command: process.execPath,
        argsPrefix: [fakeModelPath],
      },
      env: {
        ...process.env,
        CLAUDE_FAKE_SCENARIO_FILE: scenarioPath,
        CLAUDE_FAKE_LOG_FILE: logPath,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "user-profile"),
      },
    },
  });
  const service = createNightReviewerService({
    nightLessonsRepo: lessonsRepo,
    handoffRepo,
    modelCaller,
    listModelHostIds: () => ["local"],
    getModelName: () => "claude-haiku-5-5",
    nowFn,
    logger,
    modelTimeoutMs: 5000,
    probeTimeoutMs: 5000,
    ...serviceOptions,
  });

  return {
    root,
    host,
    handoffRepo,
    lessonsRepo,
    service,
    scenarioPath,
    logPath,
    writeScenario(rules) {
      writeFileSync(scenarioPath, JSON.stringify({ rules }), "utf8");
    },
    readLog() {
      if (!existsSync(logPath)) {
        return [];
      }
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as FakeNightModelLogEntry);
    },
    seedRun(options) {
      const pipeline = handoffRepo.createPipeline({
        runId: options.runId,
        projectId: "project-night-integration",
        environmentId: null,
        workspaceRoot: null,
        hostId: null,
        parentThreadId: null,
        routeKind: "feature",
        workType: "backend",
        title: `Invented night review run ${options.runId}`,
        goal: `Exercise the night reviewer with invented run ${options.runId}.`,
        qualityLoopMode: "blockers-only",
        maxFixRounds: 1,
        autoEscalateFailures: 1,
        maxParallelWorkers: 1,
        pilotFirstRequired: false,
        parallelResearchEnabled: false,
        allowGreenAutoAdvance: false,
        stage: "wave_exec",
        waveTasks: [],
      });
      const status = options.status ?? "failed";
      handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status,
        error: options.error ?? null,
        completedAt: status === "completed" || status === "failed" || status === "awaiting_human" ? nowFn() : null,
      });
      const threadId = `thr_${options.runId}`;
      handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "wave_exec",
        stageKey: `wave_exec:${options.runId}`,
        threadId,
        role: "coder",
        modelRole: "code-worker",
      });
      const remarks = options.remarks ?? [
        "The worker claimed the focused verification passed but never ran it.",
      ];
      handoffRepo.completeStageThread({
        threadId,
        status: "completed",
        verdict: remarks.length > 0 || options.stageError ? "fail" : "pass",
        summary: options.summary ?? "The invented worker stage finished and left review evidence.",
        blockers: remarks,
        error: options.stageError ?? null,
      });
      return handoffRepo.getPipelineByRunId(options.runId);
    },
    async dispose() {
      try {
        await host.harness.lifecycle.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

function lesson(overrides: Partial<NightLessonProposal> = {}): NightLessonProposal {
  return {
    mistake: "claimed completion without checking the focused verification",
    title: "Check the focused verification before claiming completion",
    when: "when finishing an orchestrated coding task that has a focused verification command",
    cause: "The worker marked the stage complete without inspecting the focused verification result, so the failure reached review.",
    rule: "Write down the focused verification result and inspect it before claiming completion.",
    ownerRu: "Исполнитель сказал, что проверка пройдена, но не запускал её. Урок: сначала смотреть результат проверки.",
    target: "agent",
    scope: "universal",
    evidence: ["s1.b1"],
    sameAs: null,
    ...overrides,
  };
}

function markerLesson(overrides: Partial<NightLessonProposal> = {}): NightLessonProposal {
  return lesson({
    mistake: "wrote the duplicate marker before the order was stored",
    title: "Write duplicate markers only after the order transaction succeeds",
    cause: "The duplicate marker appeared even though the order save failed, so a later attempt was skipped incorrectly.",
    rule: "Write the duplicate marker only after the order transaction succeeds.",
    ownerRu: "Метка появлялась даже когда заказ не сохранялся. Урок: ставить её только после успешного сохранения.",
    ...overrides,
  });
}

function extractRule(match: string, lessons: NightLessonProposal[]): Record<string, unknown> {
  return {
    type: "extract",
    match,
    payload: { lessons, skipped: [] },
  };
}

function repeatJudgeRule(match: string, quote: string): Record<string, unknown> {
  return {
    type: "judge",
    match,
    payload: {
      newMistake: "wrote the duplicate marker too early",
      closest: "*",
      oldMistake: "wrote the duplicate marker too early",
      quote,
      covered: true,
    },
  };
}

function confirmRule(match: string, same: boolean): Record<string, unknown> {
  return {
    type: "confirm",
    match,
    payload: {
      stepInA: "wrote a duplicate marker before saving",
      stepInB: same ? "wrote a duplicate marker before saving" : "retried an empty model reply",
      same,
    },
  };
}

function checkRule(
  match: string,
  occurrence: number,
  results: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    type: "check",
    match,
    occurrence,
    payload: { results },
  };
}

async function expectHarnessCleanup(harness: NightIntegrationHarness): Promise<void> {
  await harness.dispose();
}

describe("night-reviewer service flow with a fake model executable", () => {
  it("marks a clean terminal run reviewed with zero model calls", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-clean", status: "completed", remarks: [], error: null });

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night).toMatchObject({ runsRead: 1, newLessons: 0, repeats: 0 });
      expect(harness.readLog()).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-clean")).not.toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("accepts an extract answer that lists more than 50 skipped remarks", async () => {
    const harness = makeHarness();
    try {
      const remarks = Array.from(
        { length: 20 },
        (_, index) => `Invented remark number ${index + 1}: the worker skipped one focused verification step.`,
      );
      harness.seedRun({ runId: "run-many-skipped", remarks });
      const skipped = Array.from({ length: 55 }, (_, index) => ({
        evidence: `s1.b${(index % 19) + 2}`,
        reason: "a one-off detail of this invented run",
      }));
      harness.writeScenario([
        {
          type: "extract",
          match: "run-many-skipped",
          payload: { lessons: [lesson()], skipped },
        },
      ]);

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night).toMatchObject({ runsRead: 1, newLessons: 1 });
      expect(harness.lessonsRepo.getRunReviewState("run-many-skipped")).not.toBeNull();
      expect(harness.lessonsRepo.listLessons()).toHaveLength(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("accepts skipped evidence arrays and malformed skipped entries without losing lessons", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-skipped-lenient" });
      harness.writeScenario([
        {
          type: "extract",
          match: "run-skipped-lenient",
          payload: {
            lessons: [lesson()],
            skipped: [
              {
                evidence: ["s1.b1", "s1.b2"],
                reason: "the invented duplicate details do not change the lesson",
                extra: "ignored model detail",
              },
              { evidence: "s1.b1", reason: "a string evidence id remains valid" },
              { reason: "this malformed entry is missing evidence" },
              { evidence: ["s1.b1"] },
              "not an object",
              null,
            ],
          },
        },
      ]);

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night).toMatchObject({ runsRead: 1, newLessons: 1 });
      expect(harness.lessonsRepo.getRunReviewState("run-skipped-lenient")).not.toBeNull();
      expect(harness.lessonsRepo.listLessons()).toHaveLength(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("leaves a run unreviewed when the extracted lessons list is malformed", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-malformed-lessons" });
      harness.writeScenario([
        {
          type: "extract",
          match: "run-malformed-lessons",
          payload: {
            lessons: [{ ...lesson(), rule: 42 }],
            skipped: [{ evidence: ["s1.b1"], reason: "skipped shape is not the problem" }],
          },
        },
      ]);

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night?.runsRead).toBe(1);
      expect(result.night?.skippedRuns.some((entry) =>
        entry.runId === "run-malformed-lessons" && entry.reason.includes("run left unreviewed")
      )).toBe(true);
      expect(harness.lessonsRepo.getRunReviewState("run-malformed-lessons")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("makes zero model calls and zero changes on a second night over unchanged runs", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-unchanged" });
      harness.writeScenario([extractRule("run-unchanged", [lesson()])]);

      const first = await harness.service.runNight();
      expect(first.ok).toBe(true);
      expect(harness.lessonsRepo.listLessons()).toHaveLength(1);
      const callsAfterFirst = harness.readLog().length;
      const statesAfterFirst = harness.lessonsRepo.listRunReviewStates();
      const lessonsAfterFirst = harness.lessonsRepo.listLessons({ includeHidden: true });
      const latestAfterFirst = harness.lessonsRepo.getLatestNight();

      const second = await harness.service.runNight();

      expect(second).toEqual({ ok: true, reasonCode: "nothing_to_review", night: null });
      expect(harness.readLog()).toHaveLength(callsAfterFirst);
      expect(harness.lessonsRepo.listRunReviewStates()).toEqual(statesAfterFirst);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual(lessonsAfterFirst);
      expect(harness.lessonsRepo.getLatestNight()?.nightId).toBe(latestAfterFirst?.nightId);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("reads a changed run again without raising the run count for the same run", async () => {
    const harness = makeHarness();
    try {
      const seeded = harness.seedRun({ runId: "run-changed" });
      expect(seeded).not.toBeNull();
      harness.writeScenario([
        extractRule("run-changed", [markerLesson()]),
        repeatJudgeRule("duplicate marker", "after the order transaction succeeds"),
        confirmRule("duplicate marker", true),
      ]);

      const first = await harness.service.runNight();
      expect(first.ok).toBe(true);
      const firstState = harness.lessonsRepo.getRunReviewState("run-changed");
      expect(firstState).not.toBeNull();
      expect(harness.lessonsRepo.listLessons()).toHaveLength(1);

      handoffRepoChangeError(harness, "run-changed", "the order save failed again with a new invented detail");
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.runCount).toBe(1);
      expect(stored[0]?.runIds).toEqual(["run-changed"]);
      expect(harness.lessonsRepo.listVariants([stored[0]?.lessonId ?? ""])).toHaveLength(1);
      const secondState = harness.lessonsRepo.getRunReviewState("run-changed");
      expect(secondState?.evidenceHash).not.toBe(firstState?.evidenceHash);
      expect(second.night?.repeats).toBe(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("raises the count when a true repeat is confirmed in a different run", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-repeat-base" });
      harness.writeScenario([extractRule("run-repeat-base", [markerLesson()])]);
      const first = await harness.service.runNight();
      expect(first.ok).toBe(true);
      expect(harness.lessonsRepo.listLessons()).toHaveLength(1);

      harness.seedRun({ runId: "run-repeat-next" });
      harness.writeScenario([
        extractRule("run-repeat-next", [markerLesson({
          title: "Confirm the order transaction before writing duplicate markers",
          cause: "A second invented run wrote the duplicate marker even though the order save failed.",
        })]),
        repeatJudgeRule("duplicate marker", "after the order transaction succeeds"),
        confirmRule("duplicate marker", true),
      ]);
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.runCount).toBe(2);
      expect(stored[0]?.runIds).toEqual(["run-repeat-base", "run-repeat-next"]);
      expect(harness.lessonsRepo.listVariants([stored[0]?.lessonId ?? ""])).toHaveLength(1);
      expect(second.night?.repeats).toBe(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("stores a judged but unconfirmed pair as a separate lesson with relatedTo", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-related-base" });
      harness.writeScenario([extractRule("run-related-base", [markerLesson()])]);
      expect((await harness.service.runNight()).ok).toBe(true);
      const existing = harness.lessonsRepo.listLessons()[0];
      expect(existing).toBeDefined();

      harness.seedRun({ runId: "run-related-next" });
      harness.writeScenario([
        extractRule("run-related-next", [markerLesson({
          title: "Retry once when the model returns an empty answer",
          cause: "The worker stopped after one empty model answer even though a bounded retry was available.",
          rule: "Retry an empty model answer once and record the outcome before abandoning the stage.",
        })]),
        repeatJudgeRule("empty model answer", "after the order transaction succeeds"),
        confirmRule("empty model answer", false),
      ]);
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(2);
      const related = stored.find((entry) => entry.title.includes("Retry once"));
      expect(related?.relatedTo).toBe(existing?.lessonId);
      expect(related?.runCount).toBe(1);
      expect(existing?.runCount).toBe(1);
      expect(second.night?.newLessons).toBe(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("merges through the reverse judge when the forward judge misses the repeat", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-reverse-base" });
      harness.writeScenario([extractRule("run-reverse-base", [markerLesson()])]);
      expect((await harness.service.runNight()).ok).toBe(true);

      harness.seedRun({ runId: "run-reverse-next" });
      const reverseTitle = "Confirm the transaction before writing the marker";
      harness.writeScenario([
        extractRule("run-reverse-next", [markerLesson({
          title: reverseTitle,
          rule: "Write the marker only after the transaction succeeds.",
        })]),
        {
          type: "judge",
          match: `NEW\n${reverseTitle}`,
          payload: {
            newMistake: "wrote the marker too early",
            closest: "*",
            oldMistake: "wrote the duplicate marker too early",
            quote: "",
            covered: false,
          },
        },
        {
          type: "judge",
          match: `EXISTING\nN: ${reverseTitle}`,
          payload: {
            newMistake: "wrote the duplicate marker too early",
            closest: "N",
            oldMistake: "wrote the marker too early",
            quote: "after the transaction succeeds",
            covered: true,
          },
        },
        confirmRule("marker", true),
      ]);
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.runCount).toBe(2);
      const judgeCalls = harness.readLog().filter((entry) => entry.type === "judge");
      expect(judgeCalls).toHaveLength(2);
      expect(harness.readLog().filter((entry) => entry.type === "confirm")).toHaveLength(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("applies a valid checker correction before storing the lesson", async () => {
    const harness = makeHarness();
    try {
      const originalRule = "Write down the output before finishing the stage.";
      const correctedRule = "Write down the focused verification result and inspect it before finishing the stage.";
      harness.seedRun({ runId: "run-check-correction" });
      harness.writeScenario([
        extractRule("run-check-correction", [lesson({ rule: originalRule })]),
        checkRule("run-check-correction", 1, [{
          id: "P1",
          ok: false,
          wrong: "The original rule did not say which result must be inspected.",
          fix: { rule: correctedRule },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.rule).toBe(correctedRule);
      expect(stored[0]?.rule).not.toBe(originalRule);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("applies a changing checker fix even when the checker marks the lesson ok", async () => {
    const harness = makeHarness();
    try {
      const originalRule = "Write down the output before finishing the stage.";
      const correctedRule = "Write down the focused verification result and inspect it before finishing the stage.";
      harness.seedRun({ runId: "run-check-ok-fix" });
      harness.writeScenario([
        extractRule("run-check-ok-fix", [lesson({ rule: originalRule })]),
        checkRule("run-check-ok-fix", 1, [{
          id: "P1",
          ok: true,
          wrong: "",
          fix: { rule: correctedRule },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.rule).toBe(correctedRule);
      expect(stored[0]?.rule).not.toBe(originalRule);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("retries an invalid checker fix even when the checker marks the lesson ok", async () => {
    const harness = makeHarness();
    try {
      const correctedRule = "Inspect the focused verification output before finishing the stage.";
      harness.seedRun({ runId: "run-check-ok-invalid-fix" });
      harness.writeScenario([
        extractRule("run-check-ok-invalid-fix", [lesson()]),
        checkRule("run-check-ok-invalid-fix", 1, [{
          id: "P1",
          ok: true,
          wrong: "",
          fix: { rule: "Retry" },
          drop: false,
        }]),
        checkRule("run-check-ok-invalid-fix", 2, [{
          id: "P1",
          ok: true,
          wrong: "",
          fix: { rule: correctedRule },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.rule).toBe(correctedRule);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("retries an invalid checker correction once and accepts a valid retry", async () => {
    const harness = makeHarness();
    try {
      const invalidRule = "Open src/example.ts before finishing the stage.";
      const correctedRule = "Inspect the focused verification output before finishing the stage.";
      harness.seedRun({ runId: "run-check-retry" });
      harness.writeScenario([
        extractRule("run-check-retry", [lesson()]),
        checkRule("run-check-retry", 1, [{
          id: "P1",
          ok: false,
          wrong: "The rule was too broad.",
          fix: { rule: invalidRule },
          drop: false,
        }]),
        checkRule("run-check-retry", 2, [{
          id: "P1",
          ok: false,
          wrong: "The first correction was not reusable.",
          fix: { rule: correctedRule },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.rule).toBe(correctedRule);
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("drops a lesson when the retried checker correction is still unusable", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-check-drop" });
      harness.writeScenario([
        extractRule("run-check-drop", [lesson()]),
        checkRule("run-check-drop", 1, [{
          id: "P1",
          ok: false,
          wrong: "The rule was too broad.",
          fix: { rule: "Open src/example.ts before finishing the stage." },
          drop: false,
        }]),
        checkRule("run-check-drop", 2, [{
          id: "P1",
          ok: false,
          wrong: "The correction still is not reusable.",
          fix: {},
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-check-drop")).not.toBeNull();
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("keeps the original lesson when an empty checker rejection is approved on retry", async () => {
    const harness = makeHarness();
    try {
      const originalLesson = lesson();
      harness.seedRun({ runId: "run-check-empty-rejection-approved" });
      harness.writeScenario([
        extractRule("run-check-empty-rejection-approved", [originalLesson]),
        checkRule("run-check-empty-rejection-approved", 1, [{
          id: "P1",
          ok: false,
          wrong: "The lesson needs another look.",
          fix: {},
          drop: false,
        }]),
        checkRule("run-check-empty-rejection-approved", 2, [{
          id: "P1",
          ok: true,
          wrong: "",
          fix: {},
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        title: originalLesson.title,
        cause: originalLesson.cause,
        rule: originalLesson.rule,
        ownerRu: originalLesson.ownerRu,
      });
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("drops a lesson when empty checker rejections give no usable correction twice", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-check-empty-rejection-twice" });
      harness.writeScenario([
        extractRule("run-check-empty-rejection-twice", [lesson()]),
        checkRule("run-check-empty-rejection-twice", 1, [{
          id: "P1",
          ok: false,
          wrong: "The lesson needs another look.",
          fix: {},
          drop: false,
        }]),
        checkRule("run-check-empty-rejection-twice", 2, [{
          id: "P1",
          ok: false,
          wrong: "The lesson still needs another look.",
          fix: {},
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-check-empty-rejection-twice")).not.toBeNull();
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("does not keep an uncorrected lesson when an invalid changing fix is approved empty on retry", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-check-invalid-fix-approved-empty" });
      harness.writeScenario([
        extractRule("run-check-invalid-fix-approved-empty", [lesson()]),
        checkRule("run-check-invalid-fix-approved-empty", 1, [{
          id: "P1",
          ok: false,
          wrong: "The rule was too broad.",
          fix: { rule: "Open src/example.ts before finishing the stage." },
          drop: false,
        }]),
        checkRule("run-check-invalid-fix-approved-empty", 2, [{
          id: "P1",
          ok: true,
          wrong: "",
          fix: {},
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-check-invalid-fix-approved-empty")).not.toBeNull();
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("never merges agent and orchestrator lessons even when their wording is close", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-target-orchestrator" });
      harness.writeScenario([
        extractRule("run-target-orchestrator", [markerLesson({
          target: "orchestrator",
          title: "Validate machine output before storing it as a remark",
          cause: "The orchestrator stored structured machine output as a remark and later readers mistook it for a failure.",
          rule: "Classify machine-generated output before storing it as a reviewer remark.",
        })]),
      ]);
      expect((await harness.service.runNight()).ok).toBe(true);
      const callsAfterFirst = harness.readLog().length;

      harness.seedRun({ runId: "run-target-agent" });
      harness.writeScenario([
        extractRule("run-target-agent", [markerLesson({
          target: "agent",
          title: "Validate machine output before storing it as a remark",
          cause: "The agent stored structured machine output as a remark and later readers mistook it for a failure.",
          rule: "Classify machine-generated output before storing it as a reviewer remark.",
        })]),
      ]);
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      const newCalls = harness.readLog().slice(callsAfterFirst);
      expect(newCalls.some((entry) => entry.type === "judge" || entry.type === "confirm")).toBe(false);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(2);
      expect(new Set(stored.map((entry) => entry.target))).toEqual(new Set(["agent", "orchestrator"]));
      expect(stored.every((entry) => entry.relatedTo === null)).toBe(true);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("keeps a rejected lesson hidden while still using it to absorb a later repeat", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-rejected-base" });
      harness.writeScenario([extractRule("run-rejected-base", [markerLesson()])]);
      expect((await harness.service.runNight()).ok).toBe(true);
      const existing = harness.lessonsRepo.listLessons()[0];
      expect(existing).toBeDefined();
      expect(harness.service.hideLesson({ lessonId: existing?.lessonId ?? "" }).ok).toBe(true);
      expect(harness.service.listLessons().lessons).toEqual([]);

      harness.seedRun({ runId: "run-rejected-repeat" });
      harness.writeScenario([
        extractRule("run-rejected-repeat", [markerLesson({
          title: "Confirm the order transaction before writing duplicate markers",
        })]),
        repeatJudgeRule("duplicate marker", "after the order transaction succeeds"),
        confirmRule("duplicate marker", true),
      ]);
      const second = await harness.service.runNight();

      expect(second.ok).toBe(true);
      expect(harness.service.listLessons().lessons).toEqual([]);
      const hidden = harness.service.listLessons({ includeHidden: true }).lessons;
      expect(hidden).toHaveLength(1);
      expect(hidden[0]?.hidden).toBe(true);
      expect(hidden[0]?.runCount).toBe(2);
      expect(hidden[0]?.runIds).toEqual(["run-rejected-base", "run-rejected-repeat"]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("refuses an invented evidence id without storing the lesson", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-invented-evidence" });
      harness.writeScenario([
        extractRule("run-invented-evidence", [lesson({ evidence: ["s9.b4"] })]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.newLessons).toBe(0);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-invented-evidence")).not.toBeNull();
      expect(harness.readLog().some((entry) => entry.type === "check")).toBe(false);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("leaves runs unreviewed when the model answer fails or is malformed", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-model-malformed" });
      harness.seedRun({ runId: "run-model-error" });
      harness.writeScenario([
        { type: "extract", match: "run-model-malformed", mode: "malformed" },
        { type: "extract", match: "run-model-error", mode: "error", message: "invented model failure" },
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.runsRead).toBe(2);
      expect(result.night?.skippedRuns).toHaveLength(2);
      expect(result.night?.skippedRuns.map((entry) => entry.runId).sort()).toEqual([
        "run-model-error",
        "run-model-malformed",
      ]);
      expect(harness.lessonsRepo.getRunReviewState("run-model-malformed")).toBeNull();
      expect(harness.lessonsRepo.getRunReviewState("run-model-error")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("stops at its limit of new lessons and leaves the remaining runs for the next night", async () => {
    expect(DEFAULT_MAX_NEW_LESSONS_PER_NIGHT).toBe(10);
    // Every run starts several processes; the limit is the same rule with three lessons as with ten.
    const harness = makeHarness({ maxNewLessonsPerNight: 3 });
    try {
      for (let index = 1; index <= 5; index += 1) {
        harness.seedRun({ runId: `run-cap-${String(index).padStart(2, "0")}` });
      }
      harness.writeScenario([
        {
          type: "extract",
          payload: {
            lessons: [lesson()],
            skipped: [],
          },
        },
      ]);

      const first = await harness.service.runNight();

      expect(first.night?.skippedRuns.filter((entry) => entry.reason.startsWith("review failed"))).toEqual([]);
      expect(first).toMatchObject({ ok: true, reasonCode: "lesson_cap_reached" });
      expect(first.night?.newLessons).toBe(3);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(3);
      expect(harness.lessonsRepo.listRunReviewStates()).toHaveLength(3);
      const capSkips = first.night?.skippedRuns.filter((entry) => entry.reason.includes("new-lesson limit")) ?? [];
      expect(capSkips).toHaveLength(2);
      const leftRunIds = capSkips.map((entry) => entry.runId);
      for (const runId of leftRunIds) {
        expect(harness.lessonsRepo.getRunReviewState(runId)).toBeNull();
      }

      const backfill = await harness.service.runNight({ backfill: true });
      expect(backfill.ok).toBe(true);
      // One faulty model call leaves its run for the next night; this names the fault.
      expect(backfill.night?.skippedRuns.filter((entry) => entry.reason.startsWith("review failed"))).toEqual([]);
      expect(harness.lessonsRepo.listRunReviewStates()).toHaveLength(5);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("returns already_running for a simultaneous second start and completes only one night", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-concurrent" });
      harness.writeScenario([
        {
          type: "extract",
          match: "run-concurrent",
          mode: "slow",
          delayMs: 300,
          payload: { lessons: [], skipped: [] },
        },
      ]);

      const firstPromise = harness.service.runNight();
      const second = await harness.service.runNight();
      const first = await firstPromise;

      expect(second).toEqual({ ok: false, reasonCode: "already_running", night: null });
      expect(first.ok).toBe(true);
      expect(first.night?.status).toBe("completed");
      expect(harness.lessonsRepo.getRunningNight()).toBeNull();
      expect(harness.lessonsRepo.getLatestNight()?.nightId).toBe(first.night?.nightId);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("stores nothing in dry-run mode while still reporting the would-be result", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-dry" });
      harness.writeScenario([extractRule("run-dry", [lesson()])]);

      const result = await harness.service.runNight({ dryRun: true });

      expect(result).toMatchObject({ ok: true, reasonCode: "dry_run_completed" });
      expect(result.night).toMatchObject({ dryRun: true, runsRead: 1, newLessons: 1 });
      expect(result.proposedLessons).toHaveLength(1);
      expect(result.proposedLessons?.[0]).toMatchObject({
        runId: "run-dry",
        decision: "new",
        title: "Check the focused verification before claiming completion",
        rule: "Write down the focused verification result and inspect it before claiming completion.",
      });
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
      expect(harness.lessonsRepo.getRunReviewState("run-dry")).toBeNull();
      expect(harness.lessonsRepo.getLatestNight()).toBeNull();
      expect(harness.readLog().length).toBeGreaterThan(0);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("does not reclaim or mutate a stale running night in dry-run mode", async () => {
    const harness = makeHarness({ staleRunningMs: 10 });
    try {
      harness.seedRun({ runId: "run-dry-stale" });
      const crashed = harness.lessonsRepo.beginNight({ nightId: "night-dry-stale", startedAt: 1 });

      const result = await harness.service.runNight({ dryRun: true });

      expect(result).toMatchObject({ ok: true, reasonCode: "dry_run_completed" });
      expect(harness.lessonsRepo.getNight(crashed.nightId)).toMatchObject({
        status: "running",
        completedAt: null,
        error: null,
      });
      expect(harness.lessonsRepo.getRunReviewState("run-dry-stale")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("reclaims a stale running night left by a crash instead of blocking every later night", async () => {
    const harness = makeHarness({ staleRunningMs: 10 });
    try {
      harness.seedRun({ runId: "run-after-crash", status: "completed", remarks: [], error: null });
      const crashed = harness.lessonsRepo.beginNight({ nightId: "night-crashed", startedAt: 1 });

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(harness.lessonsRepo.getNight(crashed.nightId)).toMatchObject({
        status: "failed",
        error: "stale running night reclaimed after a crash or process restart",
      });
      expect(harness.lessonsRepo.getRunningNight()).toBeNull();
      expect(harness.lessonsRepo.getRunReviewState("run-after-crash")).not.toBeNull();
      expect(harness.lessonsRepo.getLatestNight()?.nightId).toBe(result.night?.nightId);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("pages the pipeline scan so backfill reaches runs beyond the scan limit", async () => {
    const harness = makeHarness({ pipelineScanLimit: 2, pipelineScanPageSize: 2 });
    try {
      for (const runId of ["run-page-1", "run-page-2", "run-page-3"]) {
        harness.seedRun({ runId, status: "completed", remarks: [], error: null });
      }

      const normal = await harness.service.runNight();
      expect(normal).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(normal.night?.runsRead).toBe(2);
      expect(harness.lessonsRepo.getRunReviewState("run-page-1")).toBeNull();

      const backfill = await harness.service.runNight({ backfill: true });

      expect(backfill).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(backfill.night?.runsRead).toBe(1);
      expect(harness.lessonsRepo.getRunReviewState("run-page-1")).not.toBeNull();
      expect(harness.lessonsRepo.listRunReviewStates()).toHaveLength(3);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("reaches an older unreviewed run on a later normal night after paging past reviewed runs", async () => {
    const harness = makeHarness({ pipelineScanLimit: 2, pipelineScanPageSize: 2 });
    try {
      for (const runId of ["run-normal-page-1", "run-normal-page-2", "run-normal-page-3"]) {
        harness.seedRun({ runId, status: "completed", remarks: [], error: null });
      }

      const first = await harness.service.runNight();
      expect(first).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(first.night?.runsRead).toBe(2);
      expect(harness.lessonsRepo.getRunReviewState("run-normal-page-1")).toBeNull();

      const second = await harness.service.runNight();

      expect(second).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(second.night?.runsRead).toBe(1);
      expect(harness.lessonsRepo.getRunReviewState("run-normal-page-1")).not.toBeNull();
      expect(harness.lessonsRepo.listRunReviewStates()).toHaveLength(3);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("leaves a run unreviewed when a covered judge answer names a closest lesson that was not offered", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-judge-base" });
      harness.writeScenario([extractRule("run-judge-base", [markerLesson()])]);
      expect((await harness.service.runNight()).ok).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(1);

      harness.seedRun({ runId: "run-judge-invented-closest" });
      harness.writeScenario([
        extractRule("run-judge-invented-closest", [markerLesson({
          title: "Confirm the order transaction before writing duplicate markers",
        })]),
        {
          type: "judge",
          match: "duplicate marker",
          payload: {
            newMistake: "wrote the duplicate marker too early",
            closest: "nls_not_offered",
            oldMistake: "wrote the duplicate marker too early",
            quote: "after the order transaction succeeds",
            covered: true,
          },
        },
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.skippedRuns.some((entry) =>
        entry.runId === "run-judge-invented-closest" && entry.reason.includes("closest lesson")
      )).toBe(true);
      expect(harness.lessonsRepo.getRunReviewState("run-judge-invented-closest")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(1);
      expect(harness.lessonsRepo.listVariants()).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("leaves a run unreviewed when an uncovered judge answer names a closest lesson that was not offered", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-judge-false-base" });
      harness.writeScenario([extractRule("run-judge-false-base", [markerLesson()])]);
      expect((await harness.service.runNight()).ok).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(1);

      harness.seedRun({ runId: "run-judge-false-invented-closest" });
      harness.writeScenario([
        extractRule("run-judge-false-invented-closest", [markerLesson({
          title: "Confirm the order transaction before writing duplicate markers",
        })]),
        {
          type: "judge",
          match: "duplicate marker",
          payload: {
            newMistake: "wrote the duplicate marker too early",
            closest: "nls_not_offered",
            oldMistake: "no existing mistake applies",
            quote: "",
            covered: false,
          },
        },
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.skippedRuns.some((entry) =>
        entry.runId === "run-judge-false-invented-closest" && entry.reason.includes("closest lesson")
      )).toBe(true);
      expect(harness.lessonsRepo.getRunReviewState("run-judge-false-invented-closest")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("retries the checker when any nonempty correction field is invalid instead of keeping the old rule", async () => {
    const harness = makeHarness();
    try {
      const correctedRule = "Validate the delivery result before saving the completion claim.";
      harness.seedRun({ runId: "run-check-invalid-field" });
      harness.writeScenario([
        extractRule("run-check-invalid-field", [lesson()]),
        checkRule("run-check-invalid-field", 1, [{
          id: "P1",
          ok: false,
          wrong: "The rule did not require validating delivery before saving.",
          fix: { rule: "Retry", title: "Validate delivery before saving" },
          drop: false,
        }]),
        checkRule("run-check-invalid-field", 2, [{
          id: "P1",
          ok: false,
          wrong: "The first correction was too short to be actionable.",
          fix: { rule: correctedRule },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(2);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.rule).toBe(correctedRule);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("bounds the extract lesson book and omits hidden lessons so the host input limit is not exceeded", async () => {
    const harness = makeHarness();
    try {
      const seedNight = harness.lessonsRepo.beginNight({ nightId: "night-bulk-lessons" });
      const bulkLessons = Array.from({ length: 1000 }, (_, index) => {
        const titlePrefix = index === 999 ? `Hidden lesson ${index}` : `Visible lesson ${index}`;
        const rulePrefix = `Rule ${index} records the verification result before completion`;
        return {
          lessonId: `nls_${String(index).padStart(36, "0")}`,
          title: titlePrefix.padEnd(60, "x").slice(0, 60),
          when: "when finishing an invented orchestrated coding run",
          cause: "An invented bulk lesson keeps the repeat book large enough to test input budgeting.",
          rule: rulePrefix.padEnd(100, "x").slice(0, 100),
          ownerRu: "Придуманный массовый урок. Урок: сначала записывать результат проверки.",
          target: "agent" as const,
          scope: "universal" as const,
          evidence: ["s1"],
        };
      });
      harness.lessonsRepo.commitRunReview({
        nightId: seedNight.nightId,
        runId: "run-bulk-lesson-seed",
        evidenceHash: "bulk-seed-hash",
        newLessons: bulkLessons,
      });
      harness.lessonsRepo.finishNight({ nightId: seedNight.nightId, status: "completed" });
      expect(harness.lessonsRepo.hideLesson(bulkLessons[999]?.lessonId ?? "")).not.toBeNull();

      harness.seedRun({ runId: "run-large-lesson-book" });
      harness.writeScenario([]);
      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(harness.lessonsRepo.getRunReviewState("run-large-lesson-book")).not.toBeNull();
      const extractCalls = harness.readLog().filter((entry) => entry.type === "extract");
      expect(extractCalls).toHaveLength(1);
      expect(extractCalls[0]?.stdin.length).toBeLessThanOrEqual(NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS);
      expect(extractCalls[0]?.stdin).toContain("Visible lesson 998");
      expect(extractCalls[0]?.stdin).not.toContain("Visible lesson 0");
      expect(extractCalls[0]?.stdin).not.toContain("Hidden lesson 999");
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("reviews a run whose only remark starts with a bracketed severity tag like [P1]", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({
        runId: "run-bracket-remark",
        remarks: ["[P1] The worker claimed tests passed but never ran the focused suite."],
      });
      harness.writeScenario([extractRule("run-bracket-remark", [lesson()])]);

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night).toMatchObject({ runsRead: 1, newLessons: 1 });
      expect(harness.readLog().some((entry) => entry.type === "extract")).toBe(true);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(1);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("leaves a run unreviewed when a valid CLI envelope carries a truncated result string", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-truncated-result" });
      harness.writeScenario([
        {
          type: "extract",
          match: "run-truncated-result",
          mode: "ok",
          result: '[{"lessons":[],"skipped":[]},',
        },
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.runsRead).toBe(1);
      expect(result.night?.newLessons).toBe(0);
      expect(result.night?.skippedRuns.some((entry) =>
        entry.runId === "run-truncated-result" && entry.reason.includes("malformed")
      )).toBe(true);
      expect(harness.lessonsRepo.getRunReviewState("run-truncated-result")).toBeNull();
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toEqual([]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("retries and drops checker corrections whose ownerRu or cause exceed contract length limits", async () => {
    const harness = makeHarness();
    try {
      const validOwnerRu = "Исполнитель пропустил проверку. Урок: сначала смотреть результат проверки.";
      harness.seedRun({ runId: "run-check-owner-len" });
      harness.seedRun({ runId: "run-check-cause-len" });
      harness.writeScenario([
        extractRule("run-check-owner-len", [lesson()]),
        checkRule("run-check-owner-len", 1, [{
          id: "P1",
          ok: false,
          wrong: "The Russian summary was too vague.",
          fix: { ownerRu: "Исправление: " + "я".repeat(806) },
          drop: false,
        }]),
        checkRule("run-check-owner-len", 2, [{
          id: "P1",
          ok: false,
          wrong: "Shortened the Russian summary to fit the contract.",
          fix: { ownerRu: validOwnerRu },
          drop: false,
        }]),
        extractRule("run-check-cause-len", [lesson()]),
        checkRule("run-check-cause-len", 1, [{
          id: "P1",
          ok: false,
          wrong: "The cause lacked detail.",
          fix: { cause: "The worker skipped focused tests " + "c".repeat(1168) },
          drop: false,
        }]),
        checkRule("run-check-cause-len", 2, [{
          id: "P1",
          ok: false,
          wrong: "The cause is still too long.",
          fix: { cause: "The worker skipped focused tests " + "d".repeat(1168) },
          drop: false,
        }]),
      ]);

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.ownerRu).toBe(validOwnerRu);
      expect(stored[0]?.runIds).toEqual(["run-check-owner-len"]);
      expect(harness.lessonsRepo.getRunReviewState("run-check-owner-len")).not.toBeNull();
      expect(harness.lessonsRepo.getRunReviewState("run-check-cause-len")).not.toBeNull();
      expect(harness.readLog().filter((entry) => entry.type === "check")).toHaveLength(4);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("reviews an oversized 22-stage run within the host user-text limit instead of failing every night", async () => {
    const harness = makeHarness();
    try {
      const pipeline = harness.handoffRepo.createPipeline({
        runId: "run-22-stages-huge",
        projectId: "project-night-integration",
        environmentId: null,
        workspaceRoot: null,
        hostId: null,
        parentThreadId: null,
        routeKind: "feature",
        workType: "backend",
        title: "Invented 22-stage oversized run",
        goal: "Verify oversized evidence stays under the host model input limit.",
        qualityLoopMode: "blockers-only",
        maxFixRounds: 1,
        autoEscalateFailures: 1,
        maxParallelWorkers: 1,
        pilotFirstRequired: false,
        parallelResearchEnabled: false,
        allowGreenAutoAdvance: false,
        stage: "wave_exec",
        waveTasks: [],
      });
      harness.handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status: "failed",
        error: null,
        completedAt: 1_800_000_000_500,
      });
      for (let stageIndex = 1; stageIndex <= 22; stageIndex += 1) {
        const threadId = `thr_huge_${stageIndex}`;
        harness.handoffRepo.insertStageThreadSync({
          pipelineId: pipeline.pipelineId,
          stage: "wave_exec",
          stageKey: `wave_exec:N${stageIndex}`,
          threadId,
          role: "coder",
          modelRole: "code-worker",
        });
        const remarks = Array.from({ length: 20 }, (_, remarkIndex) =>
          `Stage ${stageIndex} remark ${remarkIndex + 1}: worker missed verification ` +
          "evidence ".repeat(48).trim(),
        );
        harness.handoffRepo.completeStageThread({
          threadId,
          status: "completed",
          verdict: "fail",
          summary: `Stage ${stageIndex} finished with review remarks.`,
          blockers: remarks,
          error: null,
        });
      }

      harness.writeScenario([extractRule("run-22-stages-huge", [lesson()])]);
      const first = await harness.service.runNight();

      expect(first).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(first.night).toMatchObject({ runsRead: 1, newLessons: 1, skipped: 0 });
      expect(harness.lessonsRepo.getRunReviewState("run-22-stages-huge")).not.toBeNull();
      const modelCalls = harness.readLog().filter((entry) => entry.type === "extract" || entry.type === "check");
      expect(modelCalls).toHaveLength(2);
      for (const call of modelCalls) {
        expect(call.stdin.length).toBeLessThanOrEqual(NIGHT_REVIEW_MODEL_USER_TEXT_MAX_CHARS);
      }

      const second = await harness.service.runNight();
      expect(second).toEqual({ ok: true, reasonCode: "nothing_to_review", night: null });
    } finally {
      await expectHarnessCleanup(harness);
    }
  });

  it("skips the night and stores the reason when no host has a working Claude login", async () => {
    const harness = makeHarness();
    try {
      harness.seedRun({ runId: "run-no-login" });
      harness.writeScenario([
        { type: "probe", mode: "not_logged_in" },
      ]);

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "no_working_model_host" });
      expect(result.night?.skipReason).toContain("no host has a working Claude CLI login");
      expect(result.night?.runsRead).toBe(0);
      expect(harness.lessonsRepo.getRunReviewState("run-no-login")).toBeNull();
      expect(harness.lessonsRepo.getLatestNight()?.nightId).toBe(result.night?.nightId);
      expect(harness.readLog().map((entry) => entry.type)).toEqual(["probe"]);
    } finally {
      await expectHarnessCleanup(harness);
    }
  });
});

function handoffRepoChangeError(harness: NightIntegrationHarness, runId: string, error: string): void {
  const pipeline = harness.handoffRepo.getPipelineByRunId(runId);
  expect(pipeline).not.toBeNull();
  harness.handoffRepo.updatePipelineState({
    pipelineId: pipeline?.pipelineId ?? "",
    error,
    status: "failed",
  });
}
