import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import type { GitDeliveryReceipt } from "@/src/modules/execution-pool";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  registerHandoffCli,
  type HandoffDriverService,
  type HandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";

const TEST_NOW_MS = 1_770_000_000_000;

function migrateHandoffSchema(db: Database.Database): void {
  for (const sql of [
    ...HANDOFF_MIGRATION_STATEMENTS,
    ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
    ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
    ...HANDOFF_V160_MIGRATION_STATEMENTS,
    ...HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
  ]) {
    try {
      db.exec(sql);
    } catch (error) {
      if (error instanceof Error && error.message.includes("duplicate column name")) {
        continue;
      }
      throw error;
    }
  }
}

function judgePassText(summary = "invented evidence is green"): string {
  return [
    "Judge evidence reviewed.",
    "HANDOFF_LANE: green",
    "HANDOFF_STATUS: pass",
    "HANDOFF_SUMMARY: " + summary,
    "HANDOFF_BLOCKERS: []",
    "HANDOFF_STOP_REASON: none",
    "HANDOFF_OWNER_NEED: none",
  ].join("\n");
}

function deliveryReceipt(overrides: Partial<GitDeliveryReceipt>): GitDeliveryReceipt {
  return {
    ok: true,
    skipped: false,
    branchName: "feat/invented-run",
    baseBranch: "main",
    commitSha: "abc123",
    pushed: true,
    prUrl: "https://example.invalid/pr/1",
    prCommented: false,
    mergedToBase: false,
    branchDeleted: false,
    worktreeCleaned: true,
    summary: "Git delivery: invented branch pushed",
    ...overrides,
  };
}

interface ContinueHarness {
  db: Database.Database;
  bb: BbPluginApi;
  handoffRepo: HandoffSqliteRepo;
  driver: HandoffDriverService;
  spawns: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  noticeDeliveries: boolean[];
  deliverCalls: number;
  setNow(value: number): void;
  advanceMs(value: number): void;
  close(): void;
}

function createHarness(options?: {
  noticeDeliveryPlan?: boolean[];
  deliverAndCleanup?: () => Promise<GitDeliveryReceipt>;
  parentChatNotifications?: "errors-and-human" | "all" | "off";
}): ContinueHarness {
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  let now = TEST_NOW_MS;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => now });
  const spawns: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  const noticeDeliveries: boolean[] = [];
  let spawnCount = 0;
  let deliverCalls = 0;
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        spawnCount += 1;
        const threadId = "thr_continue_spawn_" + String(spawnCount);
        spawns.push({ ...params, threadId });
        return {
          ok: true,
          threadId,
          reused: false,
          role: params.role,
          modelRole: params.modelRole,
          providerId: "invented-provider",
          model: "invented-model",
          policyEnforcement: "stock-advisory" as const,
          via: "stock-sqlite-key" as const,
        };
      }),
    },
    coreBridgeService: {
      notifyThread: vi.fn(async params => {
        notices.push(params as unknown as Record<string, unknown>);
        const planned = options?.noticeDeliveryPlan?.[noticeDeliveries.length] ?? true;
        noticeDeliveries.push(planned);
        return {
          delivered: planned,
          via: planned ? "vk-system-notice" as const : "stock-send-unavailable" as const,
        };
      }),
      publishRealtime: vi.fn(),
    },
    runStage0Check: async () => ({ ok: true, summary: "STAGE0 invented exit=0" }),
    ...(options?.deliverAndCleanup === undefined
      ? {}
      : {
          deliverAndCleanup: async () => {
            deliverCalls += 1;
            return options.deliverAndCleanup!();
          },
        }),
    getSettings: () => ({ slopFreeZones: [], parentChatNotifications: options?.parentChatNotifications ?? "errors-and-human" }),
    nowFn: () => now,
  });
  return {
    db,
    bb,
    handoffRepo,
    driver,
    spawns,
    notices,
    noticeDeliveries,
    get deliverCalls() {
      return deliverCalls;
    },
    setNow(value: number) {
      now = value;
    },
    advanceMs(value: number) {
      now += value;
    },
    close() {
      db.close();
    },
  } as ContinueHarness;
}

function seedGreenJudge(harness: ContinueHarness, runId: string): {
  pipeline: HandoffPipelineRecord;
  judgeThreadId: string;
} {
  const pipeline = harness.handoffRepo.createPipeline({
    runId,
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: "/invented/workspace",
    hostId: null,
    parentThreadId: "thr_parent_invented",
    routeKind: "feature",
    workType: "backend",
    title: "Invented continue-and-notify pipeline",
    goal: "Verify autonomous continue and guaranteed notices with invented evidence.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    waveTasks: [],
  });
  const stage0 = harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "stage0_verify",
    stageKey: "stage0_verify:r0",
    threadId: "thr_stage0_" + runId,
    role: "host",
    modelRole: "stage0-zero-llm",
  });
  harness.handoffRepo.completeStageThread({
    threadId: stage0.threadId,
    status: "completed",
    verdict: "pass",
    summary: "STAGE0 check=npm test exit=0",
    blockers: [],
    error: null,
  });
  const judge = harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "merge_judge",
    stageKey: "merge_judge:r0",
    threadId: "thr_judge_" + runId,
    role: "critic",
    modelRole: "merge-judge",
  });
  return { pipeline, judgeThreadId: judge.threadId };
}

function pipelineFor(harness: ContinueHarness, runId: string): HandoffPipelineRecord {
  const pipeline = harness.handoffRepo.getPipelineByRunId(runId);
  if (pipeline === null) {
    throw new Error("missing invented pipeline " + runId);
  }
  return pipeline;
}

describe("v1.9.0 continue command and guaranteed parent notices", () => {
  it("continues a pre-update awaiting-human row through the CLI with one closing round", async () => {
    const harness = createHarness();
    try {
      harness.db.prepare(
        "INSERT INTO handoff_pipelines (pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, " +
          "parent_thread_id, route_kind, work_type, title, goal, quality_loop_mode, max_fix_rounds, " +
          "coder_fix_attempts, fixer_escalation_attempts, auto_escalate_failures, max_parallel_workers, " +
          "pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, " +
          "stage, status, fix_round, current_wave_index, wave_tasks_json, error, created_at, updated_at, completed_at) VALUES " +
          "('hp_old_continue', 'run_old_continue_invented', 'proj-invented', NULL, '/invented/workspace', NULL, " +
          "'thr_parent_invented', 'feature', 'backend', 'Old invented stopped run', 'Verify continue on a pre-update row.', " +
          "'blockers-only', 2, NULL, NULL, 2, 2, 0, NULL, 'low', 0, 1, 'merge_judge', 'awaiting_human', " +
          "0, 0, '[]', 'record the missing invented smoke evidence', 1000, 1000, NULL)",
      ).run();

      const registrations: Array<{ run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> }> = [];
      const cliBb = {
        cli: {
          register: (candidate: { run(argv: string[], ctx: object): Promise<{ exitCode: number; stdout?: string }> }) => {
            registrations.push(candidate);
          },
        },
      } as unknown as BbPluginApi;
      registerHandoffCli(cliBb, {
        listOpenPlans: () => [], autonomyLedgerRepo: {} as never,
        handoffDriverService: harness.driver,
        coreBridgeService: {
          beginOperation: () => () => undefined,
        } as never,
        getStatusSnapshot: async () => ({ pluginVersion: "test", runtimeMode: "stock", connectedHosts: 0 }),
        getConfiguredModelCount: async () => 0,
      });
      const registration = registrations[0];
      if (registration === undefined) {
        throw new Error("graph-orchestrator CLI registration missing");
      }
      const result = await registration.run(["continue", "run_old_continue_invented"], {});
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Continued run_old_continue_invented");

      const continued = pipelineFor(harness, "run_old_continue_invented");
      expect(continued.status).toBe("running");
      expect(continued.stage).toBe("fixer");
      expect(continued.closingRound).toBe(1);
      expect(continued.closingHistory).toEqual([
        { round: 1, openItems: ["C1 record the missing invented smoke evidence"] },
      ]);
      expect(continued.humanStopReason).toBeNull();
      expect(harness.spawns).toHaveLength(1);
      expect(String(harness.spawns[0]?.prompt)).toContain("record the missing invented smoke evidence");
      expect(String(harness.spawns[0]?.title)).toContain("closing round c1/4");

      const second = await harness.driver.continuePipeline({ runId: "run_old_continue_invented" });
      expect(second.ok).toBe(false);
      expect(second.reasonCode).toBe("pipeline_not_awaiting_human");
    } finally {
      harness.close();
    }
  });

  it("preserves wave origin when continuing a stored awaiting-human wave run", async () => {
    const harness = createHarness();
    try {
      const runId = "run_invented_continue_wave_origin";
      const pipeline = harness.handoffRepo.createPipeline({
        runId,
        projectId: "proj-invented",
        environmentId: null,
        workspaceRoot: "/invented/workspace",
        hostId: null,
        parentThreadId: "thr_parent_invented",
        routeKind: "feature",
        workType: "backend",
        title: "Invented stopped wave run",
        goal: "Verify continue keeps the blocked wave node as the closing-round origin.",
        qualityLoopMode: "blockers-only",
        maxFixRounds: 2,
        autoEscalateFailures: 2,
        maxParallelWorkers: 2,
        pilotFirstRequired: true,
        allowGreenAutoAdvance: true,
        stage: "wave_exec",
        waveTasks: [
          {
            nodeId: "pilot",
            title: "Invented pilot",
            prompt: "Implement the invented pilot slice.",
            waveIndex: 0,
            ownsPaths: ["src/invented-pilot.ts"],
            dependsOn: [],
            isPilot: true,
            workType: "backend",
          },
          {
            nodeId: "dependent",
            title: "Invented dependent",
            prompt: "Implement the invented dependent slice.",
            waveIndex: 1,
            ownsPaths: ["src/invented-dependent.ts"],
            dependsOn: ["pilot"],
            workType: "backend",
          },
        ],
      });
      const worker = harness.handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "wave_exec",
        stageKey: "wave_exec:w0:pilot",
        threadId: "thr_continue_wave_pilot",
        role: "code-worker",
        modelRole: "code-worker",
        waveIndex: 0,
        nodeId: "pilot",
      });
      harness.handoffRepo.completeStageThread({
        threadId: worker.threadId,
        status: "completed",
        verdict: "blocked",
        summary: "invented pilot remains blocked",
        blockers: ["repair the invented pilot before dependent work"],
        error: null,
      });
      harness.handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status: "awaiting_human",
        humanStopReason: "no_progress",
      });

      const result = await harness.driver.continuePipeline({ runId });
      expect(result.ok).toBe(true);
      expect(result.pipeline?.closingHistory?.[0]).toMatchObject({
        originStage: "wave_exec",
        originNodeId: "pilot",
      });
    } finally {
      harness.close();
    }
  });

  it("sends a completion notice to the parent in errors-and-human mode", async () => {
    const harness = createHarness({ parentChatNotifications: "errors-and-human" });
    try {
      const runId = "run_invented_completion_notice";
      const seeded = seedGreenJudge(harness, runId);
      await harness.driver.handleThreadIdle({
        threadId: seeded.judgeThreadId,
        lastAssistantText: judgePassText(),
      });

      expect(pipelineFor(harness, runId).status).toBe("completed");
      expect(harness.notices).toHaveLength(1);
      expect(harness.notices[0]).toMatchObject({
        threadId: "thr_parent_invented",
        title: "Autonomous handoff completed",
        level: "info",
      });
    } finally {
      harness.close();
    }
  });

  it("stores an undelivered completion notice once and resends it on the next reconcile", async () => {
    const harness = createHarness({ noticeDeliveryPlan: [false, false, true] });
    try {
      const runId = "run_invented_notice_outbox";
      const seeded = seedGreenJudge(harness, runId);
      await harness.driver.handleThreadIdle({
        threadId: seeded.judgeThreadId,
        lastAssistantText: judgePassText(),
      });

      expect(pipelineFor(harness, runId).status).toBe("completed");
      expect(harness.notices).toHaveLength(2);
      const pending = harness.handoffRepo.listUndeliveredNoticeOutbox();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "completed",
        attempts: 2,
        title: "Autonomous handoff completed",
      });

      harness.advanceMs(60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(3);
      expect(harness.noticeDeliveries).toEqual([false, false, true]);
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(0);

      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(3);
    } finally {
      harness.close();
    }
  });

  it("keeps retrying past twenty attempts with growing pauses and stops only at the 48h horizon", async () => {
    const harness = createHarness({ noticeDeliveryPlan: [false, false, false] });
    try {
      const pipeline = harness.handoffRepo.createPipeline({
        runId: "run_invented_notice_retry_horizon",
        projectId: "proj-invented",
        environmentId: null,
        workspaceRoot: "/invented/workspace",
        hostId: null,
        parentThreadId: "thr_parent_invented",
        routeKind: "feature",
        workType: "backend",
        title: "Invented notice horizon run",
        goal: "Verify the notice retry horizon and backoff.",
        qualityLoopMode: "blockers-only",
        maxFixRounds: 2,
        autoEscalateFailures: 2,
        maxParallelWorkers: 2,
        pilotFirstRequired: false,
        allowGreenAutoAdvance: true,
        stage: "merge_judge",
        waveTasks: [],
      });
      harness.handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status: "completed",
      });
      harness.handoffRepo.upsertNoticeOutbox({
        pipelineId: pipeline.pipelineId,
        eventKey: "completed",
        parentThreadId: "thr_parent_invented",
        title: "Autonomous handoff completed",
        body: "invented completion notice",
        level: "info",
        attempts: 2,
        deliveryError: "invented send failure",
      });

      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(0);

      harness.advanceMs(59_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(0);

      harness.advanceMs(1_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(1);

      harness.advanceMs(119_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(1);

      harness.advanceMs(1_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(2);
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()[0]?.attempts).toBe(4);

      harness.db.prepare(
        "UPDATE handoff_notice_outbox SET attempts = 20, first_attempt_at = ?, last_attempt_at = ? WHERE pipeline_id = ? AND event_key = 'completed'",
      ).run(TEST_NOW_MS, TEST_NOW_MS, pipeline.pipelineId);
      harness.advanceMs(15 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(3);
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()[0]?.attempts).toBe(21);

      const now = TEST_NOW_MS + 60_000 + 120_000 + 15 * 60_000;
      harness.db.prepare(
        "UPDATE handoff_notice_outbox SET first_attempt_at = ?, last_attempt_at = ? WHERE pipeline_id = ? AND event_key = 'completed'",
      ).run(now - 48 * 60 * 60_000 - 1, now - 48 * 60 * 60_000 - 1, pipeline.pipelineId);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.notices).toHaveLength(3);
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(0);
      const row = harness.db.prepare(
        "SELECT delivery_error AS deliveryError FROM handoff_notice_outbox WHERE pipeline_id = ? AND event_key = 'completed'",
      ).get(pipeline.pipelineId) as { deliveryError: string | null } | undefined;
      expect(row?.deliveryError).toContain("notice_outbox_retry_stopped:");
      expect(row?.deliveryError).toContain("48h retry horizon expired");
      expect(row?.deliveryError).not.toContain("attempt cap");
    } finally {
      harness.close();
    }
  });

  it("keeps distinct pending mandatory notices instead of overwriting the first one", () => {
    const harness = createHarness();
    try {
      const seeded = seedGreenJudge(harness, "run_invented_pending_pause_notices");
      harness.handoffRepo.upsertNoticeOutbox({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        parentThreadId: "thr_parent_invented",
        title: "Autonomous handoff paused",
        body: "first invented pause notice",
        level: "info",
        attempts: 2,
        deliveryError: "first invented send failure",
      });
      harness.handoffRepo.upsertNoticeOutbox({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        parentThreadId: "thr_parent_invented",
        title: "Autonomous handoff paused",
        body: "second invented pause notice",
        level: "info",
        attempts: 2,
        deliveryError: "second invented send failure",
      });

      const pending = harness.handoffRepo.listUndeliveredNoticeOutbox();
      expect(pending).toHaveLength(2);
      expect(pending.map(row => row.eventKey)).toEqual(["paused", "paused:occurrence-2"]);
      expect(pending.map(row => row.body)).toEqual([
        "first invented pause notice",
        "second invented pause notice",
      ]);

      harness.handoffRepo.markNoticeOutboxDelivered({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        body: "second invented pause notice",
      });
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(2);
      harness.handoffRepo.markNoticeOutboxDelivered({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        body: "first invented pause notice",
      });
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox().map(row => row.eventKey)).toEqual([
        "paused:occurrence-2",
      ]);
    } finally {
      harness.close();
    }
  });

  it("reopens a delivered outbox key when the same mandatory event happens again", () => {
    const harness = createHarness();
    try {
      const seeded = seedGreenJudge(harness, "run_invented_repeated_pause_notice");
      harness.handoffRepo.upsertNoticeOutbox({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        parentThreadId: "thr_parent_invented",
        title: "Autonomous handoff paused",
        body: "first invented pause notice",
        level: "info",
        attempts: 2,
        deliveryError: "first invented send failure",
      });
      harness.handoffRepo.markNoticeOutboxDelivered({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
      });
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(0);

      harness.handoffRepo.upsertNoticeOutbox({
        pipelineId: seeded.pipeline.pipelineId,
        eventKey: "paused",
        parentThreadId: "thr_parent_invented",
        title: "Autonomous handoff paused",
        body: "second invented pause notice",
        level: "info",
        attempts: 2,
        deliveryError: "second invented send failure",
      });

      const pending = harness.handoffRepo.listUndeliveredNoticeOutbox();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        eventKey: "paused",
        body: "second invented pause notice",
        attempts: 2,
        deliveredAt: null,
        deliveryError: "second invented send failure",
      });
    } finally {
      harness.close();
    }
  });

  it.each(["plan_critic", "spec_architect"] as const)(
    "preserves %s origin on continue and returns to plan approval before waves instead of Stage-0",
    async (stoppedStage) => {
      const harness = createHarness();
      try {
        const runId = "run_invented_continue_" + stoppedStage;
        const pipeline = harness.handoffRepo.createPipeline({
          runId,
          projectId: "proj-invented",
          environmentId: null,
          workspaceRoot: "/invented/workspace",
          hostId: null,
          parentThreadId: "thr_parent_invented",
          routeKind: "feature",
          workType: "backend",
          title: "Invented stopped planning run",
          goal: "Verify continue on a stopped planning stage does not skip to Stage-0.",
          qualityLoopMode: "blockers-only",
          maxFixRounds: 2,
          autoEscalateFailures: 2,
          maxParallelWorkers: 2,
          pilotFirstRequired: false,
          allowGreenAutoAdvance: true,
          stage: stoppedStage,
          waveTasks: [],
        });
        const stoppedRecord = harness.handoffRepo.insertStageThreadSync({
          pipelineId: pipeline.pipelineId,
          stage: stoppedStage,
          stageKey: stoppedStage,
          threadId: "thr_stopped_" + stoppedStage,
          role: stoppedStage === "plan_critic" ? "critic" : "pm-readonly",
          modelRole: stoppedStage === "plan_critic" ? "plan-critic" : "spec-architect",
        });
        harness.handoffRepo.completeStageThread({
          threadId: stoppedRecord.threadId,
          status: "completed",
          verdict: "blocked",
          summary: "planning stopped awaiting clarification",
          blockers: ["clarify the invented module boundary in the plan"],
          error: null,
        });
        harness.handoffRepo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          status: "awaiting_human",
          humanStopReason: "no_progress",
        });

        const continued = await harness.driver.continuePipeline({ runId });
        expect(continued.ok).toBe(true);
        expect(continued.pipeline?.closingHistory?.[0]).toMatchObject({
          round: 1,
          originStage: stoppedStage,
        });
        const closingFixer = harness.handoffRepo.listStageThreads(pipeline.pipelineId)
          .find(record => record.stageKey === "fixer:c1");
        expect(closingFixer?.status).toBe("running");

        await harness.driver.handleThreadIdle({
          threadId: closingFixer!.threadId,
          lastAssistantText: [
            "HANDOFF_STATUS: pass",
            "HANDOFF_SUMMARY: resolved the invented planning prerequisite",
            "HANDOFF_BLOCKERS: []",
          ].join("\n"),
        });

        const afterFixer = pipelineFor(harness, runId);
        const threadsAfterFixer = harness.handoffRepo.listStageThreads(pipeline.pipelineId);
        expect(afterFixer.stage).toBe("spec_architect");
        expect(afterFixer.status).toBe("running");
        expect(afterFixer.closingRound).toBe(0);
        expect(threadsAfterFixer.some(record => record.stage === "stage0_verify")).toBe(false);
        const architectR1 = threadsAfterFixer.find(record => record.stageKey === "spec_architect:r1");
        expect(architectR1?.status).toBe("running");

        await harness.driver.handleThreadIdle({
          threadId: architectR1!.threadId,
          lastAssistantText: [
            "HANDOFF_STATUS: pass",
            "HANDOFF_SUMMARY: revised invented wave plan",
            "HANDOFF_BLOCKERS: []",
            "HANDOFF_WAVE_TASKS: " + JSON.stringify([{
              nodeId: "invented-task",
              title: "Invented task",
              prompt: "Implement the invented task.",
              waveIndex: 0,
              ownsPaths: ["src/invented.ts"],
              dependsOn: [],
              workType: "backend",
            }]),
          ].join("\n"),
        });
        const criticR1 = harness.handoffRepo.listStageThreads(pipeline.pipelineId)
          .find(record => record.stageKey === "plan_critic:r1");
        expect(criticR1?.status).toBe("running");

        await harness.driver.handleThreadIdle({
          threadId: criticR1!.threadId,
          lastAssistantText: [
            "HANDOFF_STATUS: pass",
            "HANDOFF_SUMMARY: revised invented plan approved",
            "HANDOFF_BLOCKERS: []",
          ].join("\n"),
        });
        expect(pipelineFor(harness, runId).stage).toBe("wave_exec");
        expect(
          harness.handoffRepo.listStageThreads(pipeline.pipelineId)
            .find(record => record.stageKey === "wave_exec:w0:invented-task")?.status,
        ).toBe("running");
      } finally {
        harness.close();
      }
    },
  );

  it("delivers both pause notices across pause -> resume -> pause when both initial deliveries fail", async () => {
    const harness = createHarness({
      // Pause #1 fails twice, pause #2 fails twice, then reconcile delivers both pending notices.
      noticeDeliveryPlan: [false, false, false, false, true, true],
    });
    try {
      const runId = "run_invented_pause_resume_pause_both_queued";
      seedGreenJudge(harness, runId);

      expect((await harness.driver.pauseOrResume({ runId, action: "pause" })).ok).toBe(true);
      expect((await harness.driver.pauseOrResume({ runId, action: "resume" })).ok).toBe(true);
      expect((await harness.driver.pauseOrResume({ runId, action: "pause" })).ok).toBe(true);

      const pending = harness.handoffRepo.listUndeliveredNoticeOutbox();
      expect(pending).toHaveLength(2);
      expect(pending.map(row => row.eventKey)).toEqual(["paused", "paused:occurrence-2"]);

      harness.advanceMs(60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(0);
      expect(harness.noticeDeliveries.filter(Boolean)).toHaveLength(2);
    } finally {
      harness.close();
    }
  });

  it("does not drop a queued pause notice when a later pause on the same run succeeds immediately", async () => {
    const harness = createHarness({
      // Pause #1 fails twice (queued), pause #2 succeeds immediately, then reconcile delivers pause #1.
      noticeDeliveryPlan: [false, false, true, true],
    });
    try {
      const runId = "run_invented_pause_resume_pause_second_succeeds";
      seedGreenJudge(harness, runId);

      expect((await harness.driver.pauseOrResume({ runId, action: "pause" })).ok).toBe(true);
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(1);

      expect((await harness.driver.pauseOrResume({ runId, action: "resume" })).ok).toBe(true);
      expect((await harness.driver.pauseOrResume({ runId, action: "pause" })).ok).toBe(true);

      // Pause #1 must still be pending for delivery even though pause #2 had the same body and succeeded.
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(1);
      expect(harness.noticeDeliveries.filter(Boolean)).toHaveLength(1);

      harness.advanceMs(60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.handoffRepo.listUndeliveredNoticeOutbox()).toHaveLength(0);
      expect(harness.noticeDeliveries.filter(Boolean)).toHaveLength(2);
    } finally {
      harness.close();
    }
  });
});
