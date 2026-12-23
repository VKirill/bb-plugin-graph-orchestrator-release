import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import registerPluginServer, { ALL_MIGRATION_STATEMENTS } from "@/server";
import { hostContract } from "@/src/contracts/host";
import type { NightLessonRecord, NightReviewerRunOutput } from "@/src/contracts/night-reviewer-schemas";
import type { SettingsGetOutput } from "@/src/contracts/pm-schemas";
import { rpcContract } from "@/src/contracts/rpc";
import { createHandoffSqliteRepo, HANDOFF_V160_MIGRATION_STATEMENTS, registerHandoffCli, type HandoffCliDeps } from "@/src/modules/execution-pool/server";
import { orderNightLessonsForOwner } from "@/src/modules/night-reviewer/server/handlers";

const TEST_NOW_MS = 1_810_000_000_000;

type FakeHost = ReturnType<typeof createFakePluginHost>;

interface WiringEnv {
  root: string;
  host: FakeHost;
  dispose(): Promise<void>;
}

function createWiringEnv(): WiringEnv {
  const root = mkdtempSync(join(tmpdir(), "night-reviewer-wiring-"));
  const host = createFakePluginHost({
    dataDir: join(root, "bb-data"),
    pluginId: "graph-orchestrator",
  });
  registerPluginServer(host.bb, { nowFn: () => TEST_NOW_MS });
  return {
    root,
    host,
    async dispose() {
      try {
        await host.harness.lifecycle.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

function seedQuietCompletedRun(host: FakeHost, runId: string): void {
  const repo = createHandoffSqliteRepo(host.bb, { nowFn: () => TEST_NOW_MS });
  const pipeline = repo.createPipeline({
    runId,
    projectId: "project-night-wiring",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: null,
    routeKind: "fix",
    workType: "backend",
    title: `Invented quiet wiring run ${runId}`,
    goal: "Exercise wiring with an invented run that has no remarks or errors.",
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
  repo.updatePipelineState({
    pipelineId: pipeline.pipelineId,
    status: "completed",
    completedAt: TEST_NOW_MS + 1,
  });
  const threadId = `thr_${runId}`;
  repo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "wave_exec",
    stageKey: `wave_exec:${runId}`,
    threadId,
    role: "coder",
    modelRole: "code-worker",
  });
  repo.completeStageThread({
    threadId,
    status: "completed",
    verdict: "pass",
    summary: "The invented quiet stage passed without review evidence.",
    blockers: [],
    error: null,
  });
}

async function callRpc<T>(env: WiringEnv, method: string, input: unknown): Promise<T> {
  return await env.host.harness.behavior.callRpc(method, input) as T;
}

function makeLesson(overrides: Partial<NightLessonRecord> & Pick<NightLessonRecord, "lessonId" | "nightId" | "createdAt">): NightLessonRecord {
  return {
    title: "Invented lesson title",
    when: "When an invented verification claim appears",
    cause: "The invented worker skipped the required evidence check",
    rule: "Run the focused verification before claiming completion",
    ownerRu: "Сначала запускайте проверку и только потом пишите о готовности.",
    target: "agent",
    scope: "universal",
    evidence: ["s1.b1"],
    relatedTo: null,
    hidden: false,
    runCount: 1,
    runIds: ["run-invented"],
    updatedAt: overrides.createdAt,
    ...overrides,
  };
}

describe("night-reviewer server wiring", () => {
  it("appends night migrations after v160 and exposes the composed stock-BB surface", async () => {
    const env = createWiringEnv();
    try {
      const migrationRows = env.host.bb.storage.database()
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(migrationRows.map((row) => row.id)).toEqual(Array.from({ length: ALL_MIGRATION_STATEMENTS.length }, (_unused, index) => index));
      const finalStatements = ALL_MIGRATION_STATEMENTS.slice(ALL_MIGRATION_STATEMENTS.indexOf(HANDOFF_V160_MIGRATION_STATEMENTS.at(-1)!) + 1).join("\n");
      expect(finalStatements).toContain("night_review_nights");
      expect(finalStatements).toContain("night_review_lessons");
      expect(finalStatements).toContain("night_review_run_states");

      expect(Object.keys(rpcContract)).toEqual(expect.arrayContaining([
        "nightReviewerListLessons",
        "nightReviewerGetLastNight",
        "nightReviewerHideLesson",
        "nightReviewerTakeLesson",
        "nightReviewerRunNight",
      ]));
      expect(Object.keys(hostContract)).toEqual(expect.arrayContaining([
        "runNightReviewModel",
        "probeNightReviewModel",
      ]));

      const schedules = env.host.harness.inspection.registrations.schedules.map((schedule) => ({
        name: schedule.name,
        cron: schedule.cron,
      }));
      expect(schedules).toEqual(expect.arrayContaining([
        { name: "sleep-distiller-nightly", cron: "0 3 * * *" },
        { name: "night-reviewer-nightly", cron: "30 3 * * *" },
      ]));
      expect(schedules.findIndex((schedule) => schedule.name === "night-reviewer-nightly")).toBeGreaterThan(
        schedules.findIndex((schedule) => schedule.name === "sleep-distiller-nightly"),
      );

      const cli = env.host.harness.inspection.registrations.cli;
      expect(cli?.commands.map((command) => command.name)).toEqual(expect.arrayContaining(["lessons", "night-review"]));
    } finally {
      await env.dispose();
    }
  });

  it("serves settings, RPC night flow, last-night summary, and quiet-run hash skipping", async () => {
    const env = createWiringEnv();
    try {
      seedQuietCompletedRun(env.host, "run-quiet-wiring");

      const settings = await callRpc<SettingsGetOutput>(env, "settingsGet", null);
      expect(settings.nightReviewerModel).toBe("claude-haiku-5-5");
      expect(settings.nightlyDistillerEnabled).toBe(true);

      const first = await callRpc<NightReviewerRunOutput>(env, "nightReviewerRunNight", {});
      expect(first).toMatchObject({
        ok: true,
        reasonCode: "completed",
        night: {
          status: "completed",
          model: "claude-haiku-5-5",
          runsRead: 1,
          newLessons: 0,
          repeats: 0,
          dryRun: false,
        },
      });

      const lastNight = await callRpc<{ night: NightReviewerRunOutput["night"] }>(env, "nightReviewerGetLastNight", null);
      expect(lastNight.night?.nightId).toBe(first.night?.nightId);
      expect(lastNight.night?.runsRead).toBe(1);

      const second = await callRpc<NightReviewerRunOutput>(env, "nightReviewerRunNight", {});
      expect(second).toMatchObject({ ok: true, reasonCode: "nothing_to_review", night: null });

      const lessons = await callRpc<{ lessons: unknown[]; latestNight: unknown }>(env, "nightReviewerListLessons", {});
      expect(lessons.lessons).toEqual([]);
      expect(lessons.latestNight).toMatchObject({ nightId: first.night?.nightId });

      const hidden = await callRpc<{ ok: boolean; lesson: unknown }>(env, "nightReviewerHideLesson", { lessonId: "missing" });
      expect(hidden).toEqual({ ok: false, lesson: null });
    } finally {
      await env.dispose();
    }
  });

  it("runs CLI lessons and night-review commands and returns non-zero for already_running", async () => {
    const env = createWiringEnv();
    try {
      seedQuietCompletedRun(env.host, "run-quiet-cli");
      const cli = env.host.harness.inspection.registrations.cli;
      expect(cli).not.toBeNull();
      if (cli === null) {
        throw new Error("graph-orchestrator CLI was not registered");
      }

      const dry = await cli.run(["night-review", "--dry-run", "--json"], {});
      expect(dry.exitCode).toBe(0);
      const dryPayload = JSON.parse(dry.stdout ?? "{}") as NightReviewerRunOutput;
      expect(dryPayload).toMatchObject({
        ok: true,
        reasonCode: "dry_run_completed",
        night: { dryRun: true, runsRead: 1, newLessons: 0 },
      });

      const real = await cli.run(["night-review"], {});
      expect(real.exitCode).toBe(0);
      expect(real.stdout).toContain("night review: completed");
      expect(real.stdout).toContain("runs read: 1");

      const lessons = await cli.run(["lessons"], {});
      expect(lessons.exitCode).toBe(0);
      expect(lessons.stdout).toContain("last night: completed");
      expect(lessons.stdout).toContain("No night-review lessons stored.");

      env.host.bb.storage.database().prepare(
        "INSERT INTO night_review_nights (night_id, status, model, started_at, completed_at, runs_read, new_lessons, repeats, skipped, skipped_runs_json, skip_reason, error, dry_run) " +
          "VALUES ('night_manual_lock', 'running', 'claude-haiku-5-5', ?, NULL, 0, 0, 0, 0, '[]', NULL, NULL, 0)",
      ).run(TEST_NOW_MS + 2);
      const concurrent = await cli.run(["night-review"], {});
      expect(concurrent.exitCode).not.toBe(0);
      expect(concurrent.stderr).toContain("Night review is already running");
    } finally {
      await env.dispose();
    }
  });

  it("prints proposed dry-run lessons in the text output", async () => {
    const root = mkdtempSync(join(tmpdir(), "night-reviewer-cli-format-"));
    const host = createFakePluginHost({
      dataDir: join(root, "bb-data"),
      pluginId: "graph-orchestrator",
    });
    try {
      const proposedLesson = {
        runId: "run-dry-cli",
        decision: "new" as const,
        repeatOf: null,
        relatedTo: null,
        title: "Check the focused verification before claiming completion",
        when: "when finishing an orchestrated coding task",
        cause: "The worker claimed completion without inspecting the focused verification result.",
        rule: "Inspect the focused verification result before claiming completion.",
        ownerRu: "Сначала смотрите результат проверки, потом пишите о готовности.",
        target: "agent" as const,
        scope: "universal" as const,
        evidence: ["s1.b1"],
      };
      registerHandoffCli(host.bb, {
        listOpenPlans: () => [], autonomyLedgerRepo: {} as never,
        handoffDriverService: {} as unknown as HandoffCliDeps["handoffDriverService"],
        coreBridgeService: {
          beginOperation: () => () => undefined,
        } as unknown as HandoffCliDeps["coreBridgeService"],
        getStatusSnapshot: async () => ({ pluginVersion: "test", runtimeMode: "stock", connectedHosts: 0 }),
        getConfiguredModelCount: async () => 0,
        nightReviewer: {
          async runNight() {
            return {
              ok: true,
              reasonCode: "dry_run_completed",
              proposedLessons: [proposedLesson],
              night: {
                nightId: "night-dry-cli",
                status: "completed",
                model: "claude-haiku-5-5",
                startedAt: TEST_NOW_MS,
                completedAt: TEST_NOW_MS + 1,
                runsRead: 1,
                newLessons: 1,
                repeats: 0,
                skipped: 0,
                skippedRuns: [],
                skipReason: null,
                error: null,
                dryRun: true,
              },
            };
          },
          listLessons() {
            return { lessons: [], variants: [], latestNight: null };
          },
          hideLesson() {
            return { ok: false, lesson: null };
          },
          takeLesson() {
            return { ok: false, lesson: null, section: null };
          },
        },
      });
      const cli = host.harness.inspection.registrations.cli;
      expect(cli).not.toBeNull();
      if (cli === null) throw new Error("graph-orchestrator CLI was not registered");

      const result = await cli.run(["night-review", "--dry-run"], {});

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("proposed lessons: 1");
      expect(result.stdout).toContain("+ Check the focused verification before claiming completion");
      expect(result.stdout).toContain("rule: Inspect the focused verification result before claiming completion.");
      expect(result.stdout).toContain("owner: Сначала смотрите результат проверки");
      expect(result.stdout).toContain("dry-run: nothing was stored");
    } finally {
      try {
        await host.harness.lifecycle.dispose();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("orders related lessons as one group with the latest night first", () => {
    const rootLesson = makeLesson({ lessonId: "nls_root", nightId: "night_old", createdAt: 100 });
    const otherOld = makeLesson({ lessonId: "nls_other", nightId: "night_old", createdAt: 150 });
    const childLatest = makeLesson({
      lessonId: "nls_child",
      nightId: "night_latest",
      createdAt: 200,
      relatedTo: "nls_root",
    });
    const ordered = orderNightLessonsForOwner([rootLesson, otherOld, childLatest], "night_latest");
    expect(ordered.map((lesson) => lesson.lessonId)).toEqual(["nls_child", "nls_root", "nls_other"]);
  });
});
