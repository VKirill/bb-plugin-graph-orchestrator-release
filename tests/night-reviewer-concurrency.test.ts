import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { HandoffPipelineStatus } from "@/src/contracts/handoff-schemas";
import type { NightLessonProposal } from "@/src/contracts/night-reviewer-schemas";
import {
  NIGHT_REVIEWER_CHECK_PROMPT,
  NIGHT_REVIEWER_CONFIRM_PROMPT,
  NIGHT_REVIEWER_EXTRACT_PROMPT,
  NIGHT_REVIEWER_JUDGE_PROMPT,
} from "@/src/modules/night-reviewer";
import { createHandoffSqliteRepo, type HandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import {
  createNightLessonsSqliteRepo,
  createNightReviewerService,
  type NightLessonsSqliteRepo,
  type NightModelCaller,
  type NightReviewerService,
} from "@/src/modules/night-reviewer/server";
import { createLogger } from "@/src/shared/logger";

type FakeHost = ReturnType<typeof createFakePluginHost>;

type ModelCallKind = "extract" | "check" | "judge" | "confirm";

interface RecordedModelCall {
  kind: ModelCallKind;
  userText: string;
}

interface ScriptedJudgeControl {
  delayMs?: number;
  failureMessage?: string;
  covered?: boolean;
  quote?: string;
}

interface ScriptedModelOptions {
  delayMs?: number;
  lessonsForRun: (userText: string) => NightLessonProposal[];
  judgeCovered?: boolean;
  judgeQuote?: string;
  judgeControl?: (userText: string) => ScriptedJudgeControl | undefined;
  confirmSame?: boolean | ((userText: string) => boolean);
}

interface ScriptedModel {
  caller: NightModelCaller;
  calls: RecordedModelCall[];
  settledCalls: RecordedModelCall[];
  maxActive: () => number;
  maxActiveForKind: (kind: ModelCallKind) => number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function kindFromSystemPrompt(systemPrompt: string): ModelCallKind {
  if (systemPrompt === NIGHT_REVIEWER_EXTRACT_PROMPT) return "extract";
  if (systemPrompt === NIGHT_REVIEWER_CHECK_PROMPT) return "check";
  if (systemPrompt === NIGHT_REVIEWER_JUDGE_PROMPT) return "judge";
  if (systemPrompt === NIGHT_REVIEWER_CONFIRM_PROMPT) return "confirm";
  throw new Error("unexpected system prompt in scripted night model");
}

function candidateIdsFromJudgeInput(userText: string): string[] {
  const existingIndex = userText.indexOf("\nEXISTING\n");
  if (existingIndex < 0) return [];
  const section = userText.slice(existingIndex + "\nEXISTING\n".length);
  const ids: string[] = [];
  for (const line of section.split("\n")) {
    const match = /^([\w-]+): /.exec(line);
    if (match !== null) {
      ids.push(match[1] ?? "");
    }
  }
  return ids;
}

function proposalIdsFromCheckInput(userText: string): string[] {
  const ids: string[] = [];
  for (const match of userText.matchAll(/"id":\s*"(P\d+)"/g)) {
    ids.push(match[1] ?? "");
  }
  return [...new Set(ids)];
}

// An in-process model that answers like a well-behaved reviewer after a fixed
// delay, while recording how many calls were active at the same time. The slow
// answers make overlapping run processing observable in the call log.
function createScriptedModel(options: ScriptedModelOptions): ScriptedModel {
  const delayMs = options.delayMs ?? 60;
  const calls: RecordedModelCall[] = [];
  const settledCalls: RecordedModelCall[] = [];
  let active = 0;
  let maxActive = 0;
  const activeByKind: Record<ModelCallKind, number> = { extract: 0, check: 0, judge: 0, confirm: 0 };
  const maxActiveByKind: Record<ModelCallKind, number> = { extract: 0, check: 0, judge: 0, confirm: 0 };

  const caller: NightModelCaller = {
    async runNightReviewModel(input) {
      const kind = kindFromSystemPrompt(input.systemPrompt);
      active += 1;
      maxActive = Math.max(maxActive, active);
      activeByKind[kind] += 1;
      maxActiveByKind[kind] = Math.max(maxActiveByKind[kind], activeByKind[kind]);
      calls.push({ kind, userText: input.userText });
      try {
        const judgeControl = kind === "judge" ? options.judgeControl?.(input.userText) : undefined;
        const callDelayMs = judgeControl?.delayMs ?? delayMs;
        await sleep(callDelayMs);
        if (kind === "extract") {
          return {
            ok: true as const,
            json: { lessons: options.lessonsForRun(input.userText), skipped: [] } as Record<string, unknown>,
            tokensIn: 0,
            tokensOut: 0,
            ms: callDelayMs,
          };
        }
        if (kind === "check") {
          const results = proposalIdsFromCheckInput(input.userText).map((id) => ({
            id,
            ok: true,
            wrong: "",
            fix: {},
            drop: false,
          }));
          return {
            ok: true as const,
            json: { results } as Record<string, unknown>,
            tokensIn: 0,
            tokensOut: 0,
            ms: callDelayMs,
          };
        }
        if (kind === "judge") {
          if (judgeControl?.failureMessage !== undefined) {
            return {
              ok: false as const,
              code: "model_error" as const,
              message: judgeControl.failureMessage,
            };
          }
          const candidates = candidateIdsFromJudgeInput(input.userText);
          const closest = candidates[0] ?? "none";
          const covered = judgeControl?.covered ?? options.judgeCovered === true;
          return {
            ok: true as const,
            json: {
              newMistake: "scripted mistake",
              closest,
              oldMistake: "scripted mistake",
              quote: covered ? judgeControl?.quote ?? options.judgeQuote ?? "" : "",
              covered: covered && closest !== "none",
            } as Record<string, unknown>,
            tokensIn: 0,
            tokensOut: 0,
            ms: callDelayMs,
          };
        }
        const confirmSame = typeof options.confirmSame === "function"
          ? options.confirmSame(input.userText)
          : options.confirmSame === true;
        return {
          ok: true as const,
          json: {
            stepInA: "scripted step",
            stepInB: "scripted step",
            same: confirmSame,
          } as Record<string, unknown>,
          tokensIn: 0,
          tokensOut: 0,
          ms: callDelayMs,
        };
      } finally {
        active -= 1;
        activeByKind[kind] -= 1;
        settledCalls.push({ kind, userText: input.userText });
      }
    },
    async probeNightReviewModel() {
      return { ok: true as const, ms: 1 };
    },
  };

  return {
    caller,
    calls,
    settledCalls,
    maxActive: () => maxActive,
    maxActiveForKind: (kind) => maxActiveByKind[kind],
  };
}

interface SeedRunOptions {
  runId: string;
  status?: HandoffPipelineStatus;
  remarks?: string[];
}

interface ConcurrencyHarness {
  root: string;
  host: FakeHost;
  handoffRepo: HandoffSqliteRepo;
  lessonsRepo: NightLessonsSqliteRepo;
  service: NightReviewerService;
  model: ScriptedModel;
  seedRun: (options: SeedRunOptions) => void;
  dispose: () => Promise<void>;
}

function makeHarness(
  model: ScriptedModel,
  serviceOptions: {
    maxNewLessonsPerNight?: number;
  } = {},
): ConcurrencyHarness {
  const root = mkdtempSync(join(tmpdir(), "night-reviewer-concurrency-"));
  const dataDir = join(root, "bb-data");
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  const logger = createLogger("NightReviewerConcurrencyTest", { sink: () => undefined });
  let now = 1_800_000_000_000;
  const nowFn = (): number => {
    now += 1;
    return now;
  };
  const lessonsRepo = createNightLessonsSqliteRepo(host.bb, { nowFn, logger });
  const handoffRepo = createHandoffSqliteRepo(host.bb, { nowFn, logger });
  const service = createNightReviewerService({
    nightLessonsRepo: lessonsRepo,
    handoffRepo,
    modelCaller: model.caller,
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
    model,
    seedRun(options) {
      const pipeline = handoffRepo.createPipeline({
        runId: options.runId,
        projectId: "project-night-concurrency",
        environmentId: null,
        workspaceRoot: null,
        hostId: null,
        parentThreadId: null,
        routeKind: "feature",
        workType: "backend",
        title: `Invented concurrency run ${options.runId}`,
        goal: `Exercise parallel night review with invented run ${options.runId}.`,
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
        error: null,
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
        `Invented remark for ${options.runId}: the worker claimed the focused verification passed but never ran it.`,
      ];
      handoffRepo.completeStageThread({
        threadId,
        status: "completed",
        verdict: "fail",
        summary: "The invented worker stage finished and left review evidence.",
        blockers: remarks,
        error: null,
      });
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

function distinctLesson(marker: string): NightLessonProposal {
  return lesson({
    mistake: `shipped the ${marker} change without a migration for it`,
    title: `Add the migration together with the ${marker} change`,
    when: "when a storage shape change ships in an orchestrated coding task",
    cause: `The ${marker} change shipped without its migration, so existing rows kept the old shape and reads failed.`,
    rule: `Ship the migration in the same change as the ${marker} storage shape change.`,
    ownerRu: `Изменение ${marker} вышло без миграции. Урок: миграцию добавлять вместе с изменением.`,
  });
}

function draftFromProposal(proposal: NightLessonProposal) {
  const { mistake: _mistake, sameAs: _sameAs, ...draft } = proposal;
  return draft;
}

describe("night-reviewer parallel run processing", () => {
  it("overlaps the review of several runs while never exceeding six concurrent model calls", async () => {
    const runIds = Array.from({ length: 9 }, (_, index) => `run-overlap-${index + 1}`);
    const model = createScriptedModel({
      delayMs: 80,
      lessonsForRun: () => [lesson()],
    });
    const harness = makeHarness(model);
    try {
      for (const runId of runIds) {
        harness.seedRun({ runId });
      }

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(result.night?.runsRead).toBe(runIds.length);
      expect(result.night?.status).toBe("completed");
      for (const runId of runIds) {
        expect(harness.lessonsRepo.getRunReviewState(runId)).not.toBeNull();
      }
      expect(model.maxActive()).toBeGreaterThan(1);
      expect(model.maxActive()).toBeLessThanOrEqual(6);
    } finally {
      await harness.dispose();
    }
  });

  it("folds the same mistake found by two overlapping runs into one lesson with both runs", async () => {
    const sharedRule = "Write the duplicate marker only after the order transaction succeeds.";
    const model = createScriptedModel({
      delayMs: 80,
      lessonsForRun: () => [
        lesson({
          mistake: "wrote the duplicate marker before the order was stored",
          title: "Write duplicate markers only after the order transaction succeeds",
          cause: "The duplicate marker appeared even though the order save failed, so a later attempt was skipped incorrectly.",
          rule: sharedRule,
          ownerRu: "Метка появлялась даже когда заказ не сохранялся. Урок: ставить её только после успешного сохранения.",
        }),
      ],
      judgeCovered: true,
      judgeQuote: "duplicate marker only after the order",
      confirmSame: true,
    });
    const harness = makeHarness(model);
    try {
      harness.seedRun({ runId: "run-twin-alpha" });
      harness.seedRun({ runId: "run-twin-beta" });

      const result = await harness.service.runNight();

      expect(result.ok).toBe(true);
      expect(model.maxActive()).toBeGreaterThan(1);
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.runCount).toBe(2);
      expect([...(stored[0]?.runIds ?? [])].sort()).toEqual(["run-twin-alpha", "run-twin-beta"]);
      expect(result.night?.newLessons).toBe(1);
      expect(result.night?.repeats).toBe(1);
      expect(harness.lessonsRepo.getRunReviewState("run-twin-alpha")).not.toBeNull();
      expect(harness.lessonsRepo.getRunReviewState("run-twin-beta")).not.toBeNull();
    } finally {
      await harness.dispose();
    }
  });

  it("starts no new run once the new-lesson cap is stored, while in-progress runs finish", async () => {
    const runIds = Array.from({ length: 6 }, (_, index) => `run-cap-${index + 1}`);
    const markers = new Map(runIds.map((runId, index) => [runId, `capmark${index + 1}`]));
    const model = createScriptedModel({
      delayMs: 60,
      lessonsForRun: (userText) => {
        for (const [runId, marker] of markers) {
          if (userText.includes(`Invented remark for ${runId}:`)) {
            return [distinctLesson(marker)];
          }
        }
        return [];
      },
    });
    const harness = makeHarness(model, { maxNewLessonsPerNight: 2 });
    try {
      for (const runId of runIds) {
        harness.seedRun({ runId });
      }

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "lesson_cap_reached" });
      expect(result.night?.newLessons).toBe(2);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(2);
      const capSkips = result.night?.skippedRuns.filter((entry) => entry.reason.includes("new-lesson limit")) ?? [];
      expect(capSkips).toHaveLength(4);
      for (const skipped of capSkips) {
        expect(harness.lessonsRepo.getRunReviewState(skipped.runId)).toBeNull();
      }
      const extractCalls = model.calls.filter((call) => call.kind === "extract");
      expect(extractCalls).toHaveLength(2);

      const backfill = await harness.service.runNight({ backfill: true });
      expect(backfill.ok).toBe(true);
      expect(harness.lessonsRepo.listRunReviewStates()).toHaveLength(runIds.length);
    } finally {
      await harness.dispose();
    }
  });

  it("rewrites same-run merge and related references when the committed-pool recheck folds their target", async () => {
    const sharedRule = "Write the duplicate marker only after the order transaction succeeds.";
    const duplicate = lesson({
      mistake: "wrote the duplicate marker before the order was stored",
      title: "Write duplicate markers only after the order transaction succeeds",
      cause: "The duplicate marker appeared even though the order save failed, so a later attempt was skipped incorrectly.",
      rule: sharedRule,
      ownerRu: "Метка появлялась даже когда заказ не сохранялся. Урок: ставить её только после успешного сохранения.",
    });
    const related = distinctLesson("aliasrelated");
    const model = createScriptedModel({
      delayMs: 50,
      lessonsForRun: (userText) => {
        if (userText.includes("Invented remark for run-alias-source:")) {
          return [duplicate];
        }
        if (userText.includes("Invented remark for run-alias-follower:")) {
          return [duplicate, { ...duplicate }, related];
        }
        return [];
      },
      judgeCovered: true,
      judgeQuote: "duplicate marker only after the order",
      confirmSame: (userText) => !userText.includes(related.title),
    });
    const harness = makeHarness(model);
    try {
      harness.seedRun({ runId: "run-alias-source" });
      harness.seedRun({ runId: "run-alias-follower" });

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night?.skipped).toBe(0);
      expect(harness.lessonsRepo.getRunReviewState("run-alias-source")).not.toBeNull();
      expect(harness.lessonsRepo.getRunReviewState("run-alias-follower")).not.toBeNull();
      const stored = harness.lessonsRepo.listLessons({ includeHidden: true });
      expect(stored).toHaveLength(2);
      const canonical = stored.find((entry) => entry.rule === sharedRule);
      expect(canonical).toBeDefined();
      expect(canonical?.runCount).toBe(2);
      expect([...(canonical?.runIds ?? [])].sort()).toEqual(["run-alias-follower", "run-alias-source"]);
      const relatedStored = stored.find((entry) => entry.title === related.title);
      expect(relatedStored).toBeDefined();
      expect(relatedStored?.relatedTo).toBe(canonical?.lessonId);
    } finally {
      await harness.dispose();
    }
  });

  it("runs independent committed-pool recheck judges for one run in parallel", async () => {
    const source = distinctLesson("deltasource");
    const first = distinctLesson("recheckalpha");
    const second = distinctLesson("recheckbeta");
    const model = createScriptedModel({
      delayMs: 70,
      lessonsForRun: (userText) => {
        if (userText.includes("Invented remark for run-recheck-source:")) {
          return [source];
        }
        if (userText.includes("Invented remark for run-recheck-follower:")) {
          return [first, second];
        }
        return [];
      },
    });
    const harness = makeHarness(model);
    try {
      harness.seedRun({ runId: "run-recheck-source" });
      harness.seedRun({ runId: "run-recheck-follower" });

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night?.skipped).toBe(0);
      expect(harness.lessonsRepo.listLessons({ includeHidden: true })).toHaveLength(3);
      expect(model.maxActiveForKind("judge")).toBe(2);
    } finally {
      await harness.dispose();
    }
  });

  it("waits for every parallel forward judge to settle before leaving a failed run unreviewed", async () => {
    const quickFailure = lesson({
      title: "Quick failing judge proposal keeps the original mistake visible",
      rule: "Inspect the quick failing judge outcome before storing a reusable lesson.",
    });
    const slowSuccess = lesson({
      title: "Slow judge proposal keeps verification evidence visible",
      rule: "Inspect the slow judge outcome before storing a reusable lesson.",
    });
    const model = createScriptedModel({
      delayMs: 20,
      lessonsForRun: () => [quickFailure, slowSuccess],
      judgeControl: (userText) => {
        if (userText.includes(quickFailure.title)) {
          return { delayMs: 10, failureMessage: "invented fast judge failure" };
        }
        if (userText.includes(slowSuccess.title)) {
          return { delayMs: 350, covered: false };
        }
        return { covered: false };
      },
    });
    const harness = makeHarness(model);
    try {
      const seedNight = harness.lessonsRepo.beginNight({ nightId: "night-seeded-repeat-pool" });
      harness.lessonsRepo.commitRunReview({
        nightId: seedNight.nightId,
        runId: "run-seeded-repeat-pool",
        evidenceHash: "seeded-repeat-pool-hash",
        newLessons: [{
          ...draftFromProposal(lesson()),
          lessonId: "nls_seeded_repeat_pool",
        }],
      });
      harness.lessonsRepo.finishNight({ nightId: seedNight.nightId, status: "completed" });
      harness.seedRun({ runId: "run-unstable-judge" });

      const result = await harness.service.runNight();

      expect(result).toMatchObject({ ok: true, reasonCode: "completed" });
      expect(result.night?.skippedRuns.some((entry) => entry.runId === "run-unstable-judge")).toBe(true);
      expect(harness.lessonsRepo.getRunReviewState("run-unstable-judge")).toBeNull();
      expect(
        model.settledCalls.filter((call) => call.kind === "judge" && call.userText.includes(slowSuccess.title)),
      ).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  });
});
