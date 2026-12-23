import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { OWNER_NEED_MAX_CHARS } from "@/src/contracts/handoff-schemas";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  type HandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import {
  planNextHandoffTransition,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";

const TEST_NOW_MS = 1_770_000_000_000;

function migrateHandoffSchema(db: Database.Database): void {
  for (const sql of [
    ...HANDOFF_MIGRATION_STATEMENTS,
    ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
    ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
    ...HANDOFF_V160_MIGRATION_STATEMENTS,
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

function passText(summary: string, extraLines: readonly string[] = []): string {
  return [
    "Checks run: npx vitest run tests/v190-closing-rounds.test.ts (pass).",
    "HANDOFF_STATUS: pass",
    "HANDOFF_SUMMARY: " + summary,
    "HANDOFF_BLOCKERS: []",
    ...extraLines,
  ].join("\n");
}

function judgeText(input: {
  status: "pass" | "fail" | "blocked";
  lane: "green" | "yellow" | "red";
  summary: string;
  blockers: readonly string[];
  stopReason?: "none" | "no_progress" | "owner_input" | "no_go";
  ownerNeed?: string;
}): string {
  return [
    "Judge evidence reviewed.",
    "HANDOFF_LANE: " + input.lane,
    "HANDOFF_STATUS: " + input.status,
    "HANDOFF_SUMMARY: " + input.summary,
    "HANDOFF_BLOCKERS: " + JSON.stringify(input.blockers),
    "HANDOFF_STOP_REASON: " + (input.stopReason ?? "none"),
    "HANDOFF_OWNER_NEED: " + (input.ownerNeed ?? "none"),
  ].join("\n");
}

interface ClosingHarness {
  db: Database.Database;
  bb: BbPluginApi;
  handoffRepo: HandoffSqliteRepo;
  driver: ReturnType<typeof createHandoffDriverService>;
  spawns: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  close(): void;
}

function createClosingHarness(): ClosingHarness {
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => TEST_NOW_MS });
  const spawns: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  let spawnCount = 0;
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        spawnCount += 1;
        const threadId = "thr_closing_spawn_" + String(spawnCount);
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
        return { delivered: true, via: "vk-system-notice" as const };
      }),
      publishRealtime: vi.fn(),
    },
    runStage0Check: async () => ({
      ok: true,
      summary: [
        "STAGE0 cwd=/invented/worktree commit=abc123",
        "STAGE0 check=npm run typecheck exit=0",
        "STAGE0 check=npm test exit=0",
      ].join("\n"),
    }),
    nowFn: () => TEST_NOW_MS,
  });
  return {
    db,
    bb,
    handoffRepo,
    driver,
    spawns,
    notices,
    close() {
      db.close();
    },
  };
}

function seedMergeJudgePipeline(harness: ClosingHarness, runId: string, riskTier: "medium" | "high" = "medium"): {
  pipeline: HandoffPipelineRecord;
  judge: HandoffStageThreadRecord;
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
    title: "Invented closing-round pipeline",
    riskTier,
    goal: "Verify autonomous closing rounds with invented evidence.",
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
  return { pipeline, judge };
}

function statusFor(harness: ClosingHarness, runId: string): {
  pipeline: HandoffPipelineRecord;
  stageThreads: HandoffStageThreadRecord[];
} {
  const status = harness.driver.getStatus({ runId });
  if (status.pipeline === null) {
    throw new Error("missing invented pipeline");
  }
  return { pipeline: status.pipeline, stageThreads: status.stageThreads };
}

function threadByStageKey(
  records: readonly HandoffStageThreadRecord[],
  stageKey: string,
): HandoffStageThreadRecord {
  const record = records.find(candidate => candidate.stageKey === stageKey);
  if (record === undefined) {
    throw new Error("missing stage thread " + stageKey + "; have " + records.map(candidate => candidate.stageKey).join(","));
  }
  return record;
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-closing-test",
    runId: "run-closing-test",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: "backend",
    title: "Invented closing state-machine pipeline",
    goal: "Verify closing-round transitions.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "merge_judge",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    closingRound: 0,
    closingHistory: [],
    humanStopReason: null,
    ownerNeed: null,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord> & {
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
}): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst-" + overrides.stageKey,
    pipelineId: "hp-closing-test",
    role: "critic",
    modelRole: "merge-judge",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "blocked",
    mergeLane: "yellow",
    summary: "invented judge summary",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function spawnActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "spawn_threads" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads");
}

describe("v1.9.0 closing rounds", () => {
  it("starts a closing round for yellow with blockers, walks c1 through critics and judge, and ends green", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-closing-green";
      const seeded = seedMergeJudgePipeline(harness, runId, "high");
      await harness.driver.handleThreadIdle({
        threadId: seeded.judge.threadId,
        lastAssistantText: judgeText({
          status: "blocked",
          lane: "yellow",
          summary: "One exactly located defect remains",
          blockers: ["src/invented.ts must handle the empty result case"],
        }),
      });

      let state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("fixer");
      expect(state.pipeline.status).toBe("running");
      expect(state.pipeline.fixRound).toBe(0);
      expect(state.pipeline.closingRound).toBe(1);
      expect(state.pipeline.closingHistory).toEqual([
        { round: 1, openItems: ["F1 src/invented.ts must handle the empty result case"] },
      ]);
      expect(state.pipeline.humanStopReason).toBeNull();
      expect(state.pipeline.ownerNeed).toBeNull();
      const fixer = threadByStageKey(state.stageThreads, "fixer:c1");
      expect(fixer.modelRole).toBe("fixer-strong");
      expect(String(harness.spawns.at(-1)?.prompt)).toContain("src/invented.ts must handle the empty result case");
      expect(String(harness.spawns.at(-1)?.prompt)).toContain("closing-round fixer c1/4");

      await harness.driver.handleThreadIdle({
        threadId: fixer.threadId,
        lastAssistantText: passText("empty result handling fixed and narrowly verified"),
      });
      state = statusFor(harness, runId);
      expect(threadByStageKey(state.stageThreads, "stage0_verify:c1").verdict).toBe("pass");
      const critics = state.stageThreads.filter(record =>
        record.stage === "review_fanout" && record.stageKey.startsWith("review_fanout:c1:"));
      expect(critics.length).toBeGreaterThan(0);
      for (const critic of critics) {
        await harness.driver.handleThreadIdle({
          threadId: critic.threadId,
          lastAssistantText: passText(critic.modelRole + " closing review is clean"),
        });
      }

      // Payments, access and the like get a judge again after the closing round.
      state = statusFor(harness, runId);
      const closingJudge = threadByStageKey(state.stageThreads, "merge_judge:c1");
      expect(closingJudge.status).toBe("running");
      expect(String(harness.spawns.at(-1)?.prompt)).toContain("closing round c1/4");
      await harness.driver.handleThreadIdle({
        threadId: closingJudge.threadId,
        lastAssistantText: judgeText({
          status: "pass",
          lane: "green",
          summary: "all closing items are verified closed",
          blockers: [],
        }),
      });

      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("done");
      expect(state.pipeline.status).toBe("completed");
      expect(state.pipeline.fixRound).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("turns a yellow zero-blocker judge summary into a missing-check closing item", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-yellow-zero-blockers";
      const seeded = seedMergeJudgePipeline(harness, runId);
      await harness.driver.handleThreadIdle({
        threadId: seeded.judge.threadId,
        lastAssistantText: judgeText({
          status: "pass",
          lane: "yellow",
          summary: "the live smoke check was not rerun after the last fix",
          blockers: [],
        }),
      });

      let state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("fixer");
      expect(state.pipeline.closingRound).toBe(1);
      expect(state.pipeline.closingHistory?.[0]?.openItems[0]).toContain("live smoke check was not rerun");
      expect(String(harness.spawns.at(-1)?.prompt)).toContain("live smoke check was not rerun");
      expect(state.pipeline.status).toBe("running");

      const fixer = threadByStageKey(state.stageThreads, "fixer:c1");
      await harness.driver.handleThreadIdle({
        threadId: fixer.threadId,
        lastAssistantText: passText("missing live smoke check rerun and evidence recorded"),
      });
      state = statusFor(harness, runId);
      expect(threadByStageKey(state.stageThreads, "stage0_verify:c1").verdict).toBe("pass");
      const critics = state.stageThreads.filter(record =>
        record.stage === "review_fanout" && record.stageKey.startsWith("review_fanout:c1:"));
      expect(critics.length).toBeGreaterThan(0);
      for (const critic of critics) {
        expect(harness.driver.submitStageResult(critic.threadId, { status: "pass", summary: "Read the change, found nothing.", findings: [] })).toMatchObject({ ok: true });
        await harness.driver.handleThreadIdle({
          threadId: critic.threadId,
          lastAssistantText: passText(critic.modelRole + " confirms the smoke evidence"),
        });
      }

      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("done");
      expect(state.pipeline.status).toBe("completed");
    } finally {
      harness.close();
    }
  });

  it("stops with no_progress after two consecutive closing rounds without shrinking or changing open items", () => {
    const openItems = ["rerun the invented integration check and record its output"];
    const pipeline = makePipeline({
      closingRound: 2,
      closingHistory: [
        { round: 1, openItems },
        { round: 2, openItems },
      ],
    });
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:c2",
      threadId: "thr-stage0-c2-pass",
      role: "host",
      modelRole: "stage0-zero-llm",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
    });
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:c2",
      threadId: "thr-judge-c2",
      blockers: openItems,
      summary: "the same check is still missing",
    });

    const actions = planNextHandoffTransition(pipeline, [stage0, judge], { type: "manual.resume" });
    expect(spawnActions(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "no_progress",
      ownerNeed: null,
    });
    const notice = actions.find(action => action.type === "notify_parent");
    expect(notice).toMatchObject({
      title: "Autonomous closing rounds stopped without progress",
    });
  });

  it("does not infer an owner stop for ordinary code blockers that merely mention login or password", () => {
    const pipeline = makePipeline();
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-judge-codey",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [judge], {
      type: "thread.idle",
      threadId: "thr-judge-codey",
      lastAssistantText: [
        "HANDOFF_LANE: yellow",
        "HANDOFF_STATUS: fail",
        "HANDOFF_SUMMARY: two code defects remain",
        'HANDOFF_BLOCKERS: ["login form validation drops the password field in src/auth.ts:42", "secret scan helper leaks a debug log line in src/scan.ts:12"]',
      ].join("\n"),
    });
    expect(markActions(actions).some(action => action.status === "awaiting_human")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "fixer", closingRound: 1 });
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c1");
  });

  it("infers an owner stop without explicit markers when a blocker demands owner-only access", () => {
    const pipeline = makePipeline();
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-judge-legacy",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [judge], {
      type: "thread.idle",
      threadId: "thr-judge-legacy",
      lastAssistantText: [
        "HANDOFF_LANE: yellow",
        "HANDOFF_STATUS: blocked",
        "HANDOFF_SUMMARY: the final live check is blocked",
        'HANDOFF_BLOCKERS: ["owner must supply the invented service login before the live check can run"]',
      ].join("\n"),
    });
    expect(spawnActions(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "owner_input",
    });
  });

  it("stops at once when the judge marks an owner-only item and preserves the one-sentence need", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-owner-input";
      const seeded = seedMergeJudgePipeline(harness, runId);
      await harness.driver.handleThreadIdle({
        threadId: seeded.judge.threadId,
        lastAssistantText: judgeText({
          status: "blocked",
          lane: "yellow",
          summary: "a login wall blocks the final live check",
          blockers: ["owner must supply the invented service login before the live check can run"],
          stopReason: "owner_input",
          ownerNeed: "Supply the invented service login so the final live check can run.",
        }),
      });

      const state = statusFor(harness, runId);
      expect(state.pipeline.status).toBe("awaiting_human");
      expect(state.pipeline.stage).toBe("merge_judge");
      expect(state.pipeline.humanStopReason).toBe("owner_input");
      expect(state.pipeline.ownerNeed).toBe("Supply the invented service login so the final live check can run.");
      expect(harness.spawns).toHaveLength(0);
      expect(String(harness.notices.at(-1)?.body)).toContain("Supply the invented service login");
    } finally {
      harness.close();
    }
  });

  it("persists closing fields through executeMarkStatus and a repository reload", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-closing-reload";
      const seeded = seedMergeJudgePipeline(harness, runId);
      await harness.driver.handleThreadIdle({
        threadId: seeded.judge.threadId,
        lastAssistantText: judgeText({
          status: "blocked",
          lane: "yellow",
          summary: "one evidence item remains",
          blockers: ["record the invented dry-run receipt"],
        }),
      });
      const beforeReload = statusFor(harness, runId).pipeline;
      expect(beforeReload.closingRound).toBe(1);

      const reloadedRepo = createHandoffSqliteRepo(harness.bb, { nowFn: () => TEST_NOW_MS });
      const reloaded = reloadedRepo.getPipelineByRunId(runId);
      expect(reloaded).toMatchObject({
        closingRound: 1,
        closingHistory: [{ round: 1, openItems: ["F1 record the invented dry-run receipt"] }],
        humanStopReason: null,
        ownerNeed: null,
      });
    } finally {
      harness.close();
    }
  });

  it("bounds oversized ownerNeed and closing open items before persistence so stored runs reload", () => {
    const harness = createClosingHarness();
    try {
      const pipeline = seedMergeJudgePipeline(harness, "run-invented-long-schema-fields").pipeline;
      const longOwnerNeed = "owner need ".repeat(1200);
      const longOpenItem = "open item ".repeat(220);
      harness.handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        ownerNeed: longOwnerNeed,
        closingRound: 1,
        closingHistory: [{ round: 1, openItems: [longOpenItem] }],
      });

      const reloadedRepo = createHandoffSqliteRepo(harness.bb, { nowFn: () => TEST_NOW_MS });
      const reloaded = reloadedRepo.getPipelineByRunId("run-invented-long-schema-fields");
      expect(reloaded).not.toBeNull();
      expect(reloaded?.ownerNeed?.length).toBeLessThanOrEqual(OWNER_NEED_MAX_CHARS);
      expect(reloaded?.closingHistory?.[0]?.openItems[0]?.length).toBeLessThanOrEqual(2000);
    } finally {
      harness.close();
    }
  });

  it("loads a pre-update stored pipeline with default closing fields", () => {
    const db = new Database(":memory:");
    migrateHandoffSchema(db);
    try {
      db.prepare(
        "INSERT INTO handoff_pipelines (pipeline_id, run_id, project_id, environment_id, workspace_root, host_id, " +
          "parent_thread_id, route_kind, work_type, title, goal, quality_loop_mode, max_fix_rounds, " +
          "coder_fix_attempts, fixer_escalation_attempts, auto_escalate_failures, max_parallel_workers, " +
          "pilot_first_required, parallel_research_enabled, risk_tier, quick_loop_eligible, allow_green_auto_advance, " +
          "stage, status, fix_round, current_wave_index, wave_tasks_json, error, created_at, updated_at, completed_at) VALUES " +
          "('hp_old', 'run_old_invented', 'proj-invented', NULL, NULL, NULL, NULL, 'feature', 'backend', 'Old invented run', " +
          "'Verify old row defaults.', 'blockers-only', 2, NULL, NULL, 2, 2, 0, NULL, 'low', 0, 1, 'merge_judge', 'awaiting_human', " +
          "0, 0, '[]', NULL, 1000, 1000, NULL)",
      ).run();
      const bb = {
        storage: {
          database: () => db,
        },
      } as unknown as BbPluginApi;
      const repo = createHandoffSqliteRepo(bb, { nowFn: () => TEST_NOW_MS });
      expect(repo.getPipelineByRunId("run_old_invented")).toMatchObject({
        closingRound: 0,
        closingHistory: [],
        humanStopReason: null,
        ownerNeed: null,
      });
    } finally {
      db.close();
    }
  });

  it("resumes remaining waves after a closing fixer repairs a blocked pilot", () => {
    const tasks = [
      {
        nodeId: "pilot",
        title: "Invented pilot",
        prompt: "Implement the invented pilot slice.",
        waveIndex: 0,
        ownsPaths: ["src/invented-pilot.ts"],
        dependsOn: [],
        isPilot: true,
        workType: "backend" as const,
      },
      {
        nodeId: "dependent",
        title: "Invented dependent",
        prompt: "Implement the invented dependent slice.",
        waveIndex: 1,
        ownsPaths: ["src/invented-dependent.ts"],
        dependsOn: ["pilot"],
        workType: "backend" as const,
      },
    ];
    const pipeline = makePipeline({
      stage: "fixer",
      currentWaveIndex: 0,
      closingRound: 1,
      closingHistory: [{
        round: 1,
        openItems: ["repair the blocked invented pilot"],
        originStage: "wave_exec",
        originNodeId: "pilot",
      }],
      waveTasks: tasks,
    });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:pilot",
      threadId: "thr-wave-pilot",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "blocked",
      mergeLane: null,
      blockers: ["repair the blocked invented pilot"],
    });
    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:c1",
      threadId: "thr-fixer-c1",
      role: "code-worker",
      modelRole: "fixer-strong",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
      summary: "Invented pilot repaired and narrowly verified.",
    });

    const actions = planNextHandoffTransition(pipeline, [worker, fixer], { type: "manual.resume" });
    expect(actions.some(action => action.type === "run_host_stage0")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "wave_exec" });
    const waveSpawn = spawnActions(actions).find(action => action.stage === "wave_exec");
    expect(waveSpawn?.threads.map(thread => thread.nodeId)).toEqual(["dependent"]);
  });

  it("returns to unfinished dependent waves through the driver after the closing fixer passes", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-wave-origin-driver";
      const pipeline = harness.handoffRepo.createPipeline({
        runId,
        projectId: "proj-invented",
        environmentId: null,
        workspaceRoot: "/invented/workspace",
        hostId: null,
        parentThreadId: "thr_parent_invented",
        routeKind: "feature",
        workType: "backend",
        title: "Invented wave-origin pipeline",
        goal: "Verify a repaired pilot does not skip dependent waves.",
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
      harness.handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "wave_exec",
        stageKey: "wave_exec:w0:pilot",
        threadId: "thr_invented_pilot_worker",
        role: "code-worker",
        modelRole: "code-worker",
        waveIndex: 0,
        nodeId: "pilot",
      });

      await harness.driver.handleThreadIdle({
        threadId: "thr_invented_pilot_worker",
        lastAssistantText: [
          "Pilot implementation is incomplete.",
          "HANDOFF_STATUS: blocked",
          "HANDOFF_SUMMARY: the invented pilot is blocked by a small code defect",
          'HANDOFF_BLOCKERS: ["repair the invented pilot defect"]',
        ].join("\n"),
      });
      let state = statusFor(harness, runId);
      expect(state.pipeline).toMatchObject({ stage: "fixer", closingRound: 1, status: "running" });
      expect(state.pipeline.closingHistory?.[0]).toMatchObject({ originStage: "wave_exec", originNodeId: "pilot" });
      const fixer = state.stageThreads.find(record => record.stageKey === "fixer:c1");
      expect(fixer?.status).toBe("running");

      await harness.driver.handleThreadIdle({
        threadId: fixer!.threadId,
        lastAssistantText: passText("invented pilot defect repaired"),
      });
      state = statusFor(harness, runId);
      expect(state.pipeline).toMatchObject({ stage: "wave_exec", status: "running" });
      const dependent = state.stageThreads.find(record => record.stageKey === "wave_exec:w1:dependent");
      expect(dependent?.status).toBe("running");
      expect(harness.spawns).toHaveLength(2);
      expect(String(harness.spawns[1]?.title)).toContain("Invented dependent");
    } finally {
      harness.close();
    }
  });

  it("keeps wave origin on an ordinary fixer and resumes dependent waves after it passes", () => {
    const tasks = [
      {
        nodeId: "pilot",
        title: "Invented pilot",
        prompt: "Implement the invented pilot slice.",
        waveIndex: 0,
        ownsPaths: ["src/invented-pilot.ts"],
        dependsOn: [],
        isPilot: true,
        workType: "backend" as const,
      },
      {
        nodeId: "dependent",
        title: "Invented dependent",
        prompt: "Implement the invented dependent slice.",
        waveIndex: 1,
        ownsPaths: ["src/invented-dependent.ts"],
        dependsOn: ["pilot"],
        workType: "backend" as const,
      },
    ];
    const pipeline = makePipeline({ stage: "wave_exec", waveTasks: tasks });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:pilot",
      threadId: "thr-wave-pilot-fail",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "fail",
      mergeLane: null,
      blockers: ["repair the failed invented pilot"],
    });

    const firstActions = planNextHandoffTransition(pipeline, [worker], { type: "manual.resume" });
    const ordinaryFixerSpawn = spawnActions(firstActions).find(action => action.stage === "fixer");
    expect(ordinaryFixerSpawn?.threads[0]).toMatchObject({
      stageKey: "fixer:r1",
      nodeId: "pilot",
      waveIndex: 0,
    });

    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r1",
      threadId: "thr-ordinary-fixer-r1",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
      summary: "Invented pilot repaired and narrowly verified.",
    });
    const resumeActions = planNextHandoffTransition(
      { ...pipeline, stage: "fixer", fixRound: 1 },
      [worker, fixer],
      { type: "manual.resume" },
    );
    expect(resumeActions.some(action => action.type === "run_host_stage0")).toBe(false);
    expect(markActions(resumeActions)[0]).toMatchObject({ stage: "wave_exec" });
    const waveSpawn = spawnActions(resumeActions).find(action => action.stage === "wave_exec");
    expect(waveSpawn?.threads.map(thread => thread.nodeId)).toEqual(["dependent"]);
  });

  it("returns to wave recovery instead of Stage-0 when a wave-origin closing fixer does not pass", () => {
    const tasks = [
      {
        nodeId: "pilot",
        title: "Invented pilot",
        prompt: "Implement the invented pilot slice.",
        waveIndex: 0,
        ownsPaths: ["src/invented-pilot.ts"],
        dependsOn: [],
        isPilot: true,
        workType: "backend" as const,
      },
      {
        nodeId: "dependent",
        title: "Invented dependent",
        prompt: "Implement the invented dependent slice.",
        waveIndex: 1,
        ownsPaths: ["src/invented-dependent.ts"],
        dependsOn: ["pilot"],
        workType: "backend" as const,
      },
    ];
    const pipeline = makePipeline({
      stage: "fixer",
      closingRound: 1,
      closingHistory: [{
        round: 1,
        openItems: ["repair the blocked invented pilot"],
        originStage: "wave_exec",
        originNodeId: "pilot",
      }],
      waveTasks: tasks,
    });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:pilot",
      threadId: "thr-wave-pilot-still-blocked",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "blocked",
      mergeLane: null,
      blockers: ["repair the blocked invented pilot"],
    });
    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:c1",
      threadId: "thr-closing-fixer-fail",
      role: "code-worker",
      modelRole: "fixer-strong",
      verdict: "fail",
      mergeLane: null,
      blockers: ["repair the blocked invented pilot"],
    });

    const actions = planNextHandoffTransition(pipeline, [worker, fixer], { type: "manual.resume" });
    expect(actions.some(action => action.type === "run_host_stage0")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "fixer", closingRound: 2 });
    expect(markActions(actions)[0]?.closingHistory?.find(entry => entry.round === 2)).toMatchObject({
      originStage: "wave_exec",
      originNodeId: "pilot",
    });
    expect(markActions(actions).some(action => action.status === "completed")).toBe(false);
    expect(spawnActions(actions).some(action => action.threads.some(thread => thread.stageKey === "fixer:c2"))).toBe(true);
  });

  it("stops wave recovery at the shared four-closing-round cap instead of spawning c5", () => {
    const openItems = ["repair the repeatedly blocked invented pilot"];
    const pipeline = makePipeline({
      stage: "wave_exec",
      closingRound: 4,
      closingHistory: [1, 2, 3, 4].map(round => ({ round, openItems })),
      waveTasks: [{
        nodeId: "pilot",
        title: "Invented pilot",
        prompt: "Implement the invented pilot slice.",
        waveIndex: 0,
        ownsPaths: ["src/invented-pilot.ts"],
        dependsOn: [],
        isPilot: true,
        workType: "backend" as const,
      }],
    });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:pilot",
      threadId: "thr-wave-capped",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "blocked",
      mergeLane: null,
      blockers: openItems,
    });

    const actions = planNextHandoffTransition(pipeline, [worker], { type: "manual.resume" });
    expect(spawnActions(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      stage: "wave_exec",
      status: "awaiting_human",
      humanStopReason: "no_progress",
    });
  });

  it("keeps closing rounds moving when items shrink even if the judge prematurely marks no_progress", () => {
    const pipeline = makePipeline({
      closingRound: 2,
      closingHistory: [
        { round: 1, openItems: ["invented item one", "invented item two", "invented item three"] },
        { round: 2, openItems: ["invented item one", "invented item two"] },
      ],
      humanStopReason: "no_progress",
    });
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:c2",
      threadId: "thr-stage0-c2-shrink",
      role: "host",
      modelRole: "stage0-zero-llm",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
    });
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:c2",
      threadId: "thr-judge-c2-shrink",
      blockers: ["invented item one"],
      summary: "two invented items are closed; one remains",
    });

    const actions = planNextHandoffTransition(pipeline, [stage0, judge], { type: "manual.resume" });
    expect(markActions(actions).some(action => action.status === "awaiting_human")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "fixer", closingRound: 3 });
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c3");
  });

  it("lets the spec architect regenerate a plan after a missing structured status instead of stopping for the owner", () => {
    const pipeline = makePipeline({ stage: "spec_architect" });
    const architect = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect",
      threadId: "thr-architect-empty",
      role: "pm-readonly",
      modelRole: "spec-architect",
      verdict: "blocked",
      mergeLane: null,
      blockers: ["missing_structured_handoff_status"],
      summary: null,
    });

    const actions = planNextHandoffTransition(pipeline, [architect], { type: "manual.resume" });
    expect(markActions(actions).some(action => action.status === "awaiting_human")).toBe(false);
    const spawn = spawnActions(actions).find(action => action.stage === "spec_architect");
    expect(spawn?.threads[0]?.stageKey).toBe("spec_architect:r1");
    expect(spawn?.threads[0]?.prompt).toContain("ended without handing in a result");
  });

  it("does not complete a green closing judge while the current-round Stage-0 record failed", () => {
    const pipeline = makePipeline({
      closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["close the invented judge item"] }],
    });
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:c1",
      threadId: "thr-stage0-c1",
      role: "host",
      modelRole: "stage0-zero-llm",
      verdict: "fail",
      mergeLane: null,
      blockers: ["npm test exited 1 in the invented regression test"],
    });
    const critics = ["spec-critic", "code-critic", "security-critic"].map((kind) => makeStageThread({
      stage: "review_fanout",
      stageKey: "review_fanout:c1:" + kind,
      threadId: "thr-critic-c1-" + kind,
      modelRole: kind,
      verdict: "pass",
      mergeLane: null,
      blockers: [],
    }));
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:c1",
      threadId: "thr-judge-c1-green",
      verdict: "pass",
      mergeLane: "green",
      blockers: [],
      summary: "critics are green",
    });

    const actions = planNextHandoffTransition(pipeline, [stage0, ...critics, judge], { type: "manual.resume" });
    expect(markActions(actions).some(action => action.status === "completed")).toBe(false);
    const closingMark = markActions(actions).find(action => action.closingRound === 2);
    expect(closingMark).toBeDefined();
    expect(closingMark?.closingHistory?.[1]?.openItems.join("\n")).toContain("Current-round Stage-0 verification has not passed");
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c2");
  });

  it("does not complete a green judge when the current-round Stage-0 record is missing", () => {
    const pipeline = makePipeline();
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-judge-green-missing-stage0",
      verdict: "pass",
      mergeLane: "green",
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [judge], { type: "manual.resume" });
    expect(markActions(actions).some(action => action.status === "completed")).toBe(false);
    expect(markActions(actions)[0]?.closingHistory?.[0]?.openItems[0]).toContain("Current-round Stage-0 verification has not passed");
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c1");
  });

  it("ignores a premature no_progress marker on the first yellow verdict and starts closing round c1", () => {
    const pipeline = makePipeline();
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-judge-premature-no-progress",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [judge], {
      type: "thread.idle",
      threadId: judge.threadId,
      lastAssistantText: judgeText({
        status: "blocked",
        lane: "yellow",
        summary: "one invented verification item remains",
        blockers: ["rerun the invented integration check"],
        stopReason: "no_progress",
      }),
    });
    expect(markActions(actions).some(action => action.status === "awaiting_human")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "fixer", closingRound: 1 });
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c1");
  });

  it("honors an explicit none stop reason instead of inferring a No-Go from a green data-loss summary", () => {
    const pipeline = makePipeline();
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:r0",
      threadId: "thr-stage0-green-none",
      role: "host",
      modelRole: "stage0-zero-llm",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
      error: null,
    });
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-judge-green-none",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [stage0, judge], {
      type: "thread.idle",
      threadId: judge.threadId,
      lastAssistantText: judgeText({
        status: "pass",
        lane: "green",
        summary: "Fixed data loss regression and verified the invented backup path",
        blockers: [],
        stopReason: "none",
      }),
    });
    expect(markActions(actions).some(action => action.status === "awaiting_human")).toBe(false);
    expect(markActions(actions)[0]).toMatchObject({ stage: "done", status: "completed" });
  });

  it("preserves worker check evidence in the same planning pass that spawns review critics", () => {
    const pipeline = makePipeline({
      routeKind: "docs",
      stage: "wave_exec",
      waveTasks: [{
        nodeId: "docs-worker",
        title: "Invented docs worker",
        prompt: "Write the invented docs slice.",
        waveIndex: 0,
        ownsPaths: ["docs/invented.md"],
        dependsOn: [],
      }],
    });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:docs-worker",
      threadId: "thr-docs-worker-live",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "docs-worker",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: [],
    });

    const actions = planNextHandoffTransition(pipeline, [worker], {
      type: "thread.idle",
      threadId: worker.threadId,
      lastAssistantText: [
        "Implemented the invented docs slice.",
        "CHECK evidence: npm test -- invented-docs exited 0",
        "HANDOFF_STATUS: pass",
        "HANDOFF_SUMMARY: invented docs worker completed",
        "HANDOFF_BLOCKERS: []",
      ].join("\n"),
    });

    const reviewSpawn = spawnActions(actions).find(action => action.stage === "review_fanout");
    expect(reviewSpawn).toBeDefined();
    expect(reviewSpawn?.threads.some(thread => thread.prompt.includes("CHECK evidence: npm test -- invented-docs exited 0"))).toBe(true);
  });

  it("preserves structured judge stop fields when completion lands while the run is paused", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-paused-judge-stop";
      const seeded = seedMergeJudgePipeline(harness, runId);
      const paused = await harness.driver.pauseOrResume({ runId, action: "pause" });
      expect(paused.ok).toBe(true);

      await harness.driver.handleThreadIdle({
        threadId: seeded.judge.threadId,
        lastAssistantText: judgeText({
          status: "blocked",
          lane: "yellow",
          summary: "the final live check is unavailable",
          blockers: ["the final invented live check is unavailable"],
          stopReason: "owner_input",
          ownerNeed: "Supply the invented access token so the final live check can run.",
        }),
      });

      let state = statusFor(harness, runId);
      expect(state.pipeline.status).toBe("paused");
      expect(state.pipeline.humanStopReason).toBe("owner_input");
      expect(state.pipeline.ownerNeed).toBe("Supply the invented access token so the final live check can run.");
      expect(harness.spawns).toHaveLength(0);

      const resumed = await harness.driver.pauseOrResume({ runId, action: "resume" });
      expect(resumed.ok).toBe(true);
      state = statusFor(harness, runId);
      expect(state.pipeline.status).toBe("awaiting_human");
      expect(state.pipeline.stage).toBe("merge_judge");
      expect(state.pipeline.humanStopReason).toBe("owner_input");
      expect(state.pipeline.ownerNeed).toBe("Supply the invented access token so the final live check can run.");
      expect(harness.spawns).toHaveLength(0);
    } finally {
      harness.close();
    }
  });

  it("preserves wave nodeId when an ordinary pilot fixer gets thread.failed so its retry resumes dependent waves", () => {
    const tasks = [
      {
        nodeId: "pilot",
        title: "Invented pilot",
        prompt: "Implement the invented pilot slice.",
        waveIndex: 0,
        ownsPaths: ["src/invented-pilot.ts"],
        dependsOn: [],
        isPilot: true,
        workType: "backend" as const,
      },
      {
        nodeId: "dependent",
        title: "Invented dependent",
        prompt: "Implement the invented dependent slice.",
        waveIndex: 1,
        ownsPaths: ["src/invented-dependent.ts"],
        dependsOn: ["pilot"],
        workType: "backend" as const,
      },
    ];
    const pipeline = makePipeline({
      stage: "fixer",
      fixRound: 1,
      maxFixRounds: 2,
      waveTasks: tasks,
    });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:pilot",
      threadId: "thr-pilot-fail-for-retry",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "fail",
      mergeLane: null,
      blockers: ["repair the failed invented pilot"],
    });
    const fixerR1 = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r1",
      threadId: "thr-fixer-r1-crashed",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
      status: "running",
      verdict: null,
      mergeLane: null,
      blockers: ["repair the failed invented pilot"],
    });

    const retryActions = planNextHandoffTransition(pipeline, [worker, fixerR1], {
      type: "thread.failed",
      threadId: fixerR1.threadId,
      error: "invented worker process crashed",
    });
    const retrySpawn = spawnActions(retryActions).find(action => action.stage === "fixer");
    expect(retrySpawn?.threads[0]).toMatchObject({
      stageKey: "fixer:r2",
      nodeId: "pilot",
      waveIndex: 0,
    });

    const fixerR2 = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r2",
      threadId: "thr-fixer-r2-passed",
      role: "code-worker",
      modelRole: "fixer-strong",
      waveIndex: 0,
      nodeId: "pilot",
      verdict: "pass",
      mergeLane: null,
      blockers: [],
      summary: "Invented pilot repaired after retry.",
    });
    const afterPass = planNextHandoffTransition(
      { ...pipeline, fixRound: 2 },
      [worker, { ...fixerR1, status: "failed", error: "invented worker process crashed" }, fixerR2],
      { type: "manual.resume" },
    );
    expect(afterPass.some(action => action.type === "run_host_stage0")).toBe(false);
    expect(markActions(afterPass)[0]).toMatchObject({ stage: "wave_exec" });
    const waveSpawn = spawnActions(afterPass).find(action => action.stage === "wave_exec");
    expect(waveSpawn?.threads.map(thread => thread.nodeId)).toEqual(["dependent"]);
  });

  it("resets closingRound after pilot recovery so a failing dependent worker uses fixer:r1 and later review is full", async () => {
    const harness = createClosingHarness();
    try {
      const runId = "run-invented-pilot-closing-then-dependent-fail";
      const pipeline = harness.handoffRepo.createPipeline({
        runId,
        projectId: "proj-invented",
        environmentId: null,
        workspaceRoot: "/invented/workspace",
        hostId: null,
        parentThreadId: "thr_parent_invented",
        routeKind: "feature",
        workType: "backend",
        title: "Invented pilot recovery then dependent wave",
        riskTier: "high",
        goal: "Verify pilot closing recovery resets closingRound and avoids stage_key collisions.",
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
      harness.handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "wave_exec",
        stageKey: "wave_exec:w0:pilot",
        threadId: "thr_pilot_blocked_then_dep_fail",
        role: "code-worker",
        modelRole: "code-worker",
        waveIndex: 0,
        nodeId: "pilot",
      });

      await harness.driver.handleThreadIdle({
        threadId: "thr_pilot_blocked_then_dep_fail",
        lastAssistantText: [
          "HANDOFF_STATUS: blocked",
          "HANDOFF_SUMMARY: pilot blocked by a small invented defect",
          'HANDOFF_BLOCKERS: ["repair the invented pilot defect"]',
        ].join("\n"),
      });
      let state = statusFor(harness, runId);
      const closingFixer = threadByStageKey(state.stageThreads, "fixer:c1");

      await harness.driver.handleThreadIdle({
        threadId: closingFixer.threadId,
        lastAssistantText: passText("invented pilot defect repaired"),
      });
      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("wave_exec");
      expect(state.pipeline.closingRound).toBe(0);
      const dependent = threadByStageKey(state.stageThreads, "wave_exec:w1:dependent");

      await harness.driver.handleThreadIdle({
        threadId: dependent.threadId,
        lastAssistantText: [
          "HANDOFF_STATUS: fail",
          "HANDOFF_SUMMARY: invented dependent test failed",
          'HANDOFF_BLOCKERS: ["fix the invented dependent test"]',
        ].join("\n"),
      });
      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("fixer");
      expect(state.pipeline.fixRound).toBe(1);
      expect(state.pipeline.closingRound).toBe(0);
      const ordinaryFixer = threadByStageKey(state.stageThreads, "fixer:r1");
      expect(ordinaryFixer.nodeId).toBe("dependent");

      await harness.driver.handleThreadIdle({
        threadId: ordinaryFixer.threadId,
        lastAssistantText: passText("invented dependent test fixed"),
      });
      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("review_fanout");
      expect(state.pipeline.closingRound).toBe(0);
      expect(threadByStageKey(state.stageThreads, "stage0_verify:r1").verdict).toBe("pass");
      const critics = state.stageThreads.filter(record =>
        record.stage === "review_fanout" && record.stageKey.startsWith("review_fanout:r1:"));
      expect(critics.length).toBeGreaterThan(0);
      const criticSpawns = harness.spawns.filter(spawn =>
        critics.some(critic => critic.threadId === spawn.threadId));
      for (const spawn of criticSpawns) {
        expect(String(spawn.prompt)).not.toContain("Closing-round critic");
        expect(String(spawn.prompt)).not.toContain("Closing round:");
        expect(String(spawn.prompt)).not.toContain("Known blockers:");
      }

      for (const critic of critics) {
        await harness.driver.handleThreadIdle({
          threadId: critic.threadId,
          lastAssistantText: passText(critic.modelRole + " full review clean"),
        });
      }
      state = statusFor(harness, runId);
      const judge = threadByStageKey(state.stageThreads, "merge_judge:r1");
      const judgeSpawn = harness.spawns.find(spawn => spawn.threadId === judge.threadId);
      expect(String(judgeSpawn?.prompt)).not.toContain("Closing-round scope:");

      await harness.driver.handleThreadIdle({
        threadId: judge.threadId,
        lastAssistantText: judgeText({
          status: "blocked",
          lane: "yellow",
          summary: "one invented post-review item remains",
          blockers: ["rerun the invented smoke script"],
        }),
      });
      state = statusFor(harness, runId);
      expect(state.pipeline.stage).toBe("fixer");
      expect(state.pipeline.closingRound).toBe(2);
      expect(threadByStageKey(state.stageThreads, "fixer:c2").status).toBe("running");
    } finally {
      harness.close();
    }
  });
});
