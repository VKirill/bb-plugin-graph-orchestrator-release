import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  planNextHandoffTransition,
  resolveFixTierBudget,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { recommendProjectLocalSkills } from "@/src/modules/pm-room";
import { parseResilientOrchestratorSettings } from "@/src/modules/pm-room/server";
import { ALL_MIGRATION_STATEMENTS } from "@/server";
import {
  createMemoryHubService,
  createMemorySqliteRepo,
} from "@/src/modules/memory-hub/server";
import { createCoreBridgeService } from "@/src/modules/core-bridge/server";

function makeTwoTierPipeline(
  overrides: Partial<HandoffPipelineRecord> = {},
): HandoffPipelineRecord {
  return {
    pipelineId: "hp_v102_test",
    runId: "run_v102_test",
    projectId: "proj_v102",
    environmentId: "env_v102",
    workspaceRoot: "/tmp/v102-workspace",
    hostId: "host_v102",
    parentThreadId: "thr_parent_v102",
    routeKind: "fix",
    workType: "backend",
    title: "Two-tier fixer test",
    goal: "Fix edge case with N coder attempts then M fixer attempts",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "review_fanout",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeReviewThread(
  overrides: Partial<HandoffStageThreadRecord>,
): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst_" + Math.random().toString(36).slice(2, 10),
    pipelineId: "hp_v102_test",
    stage: "review_fanout",
    stageKey: "review_fanout:r0:code-critic",
    threadId: "thr_" + Math.random().toString(36).slice(2, 10),
    role: "critic",
    modelRole: "code-critic",
    providerId: "codex",
    model: "gpt-6.3-astra",
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "fail",
    mergeLane: null,
    summary: "Found edge-case failure",
    blockers: ["src/pricing.js:55 — calculateTax loses precision on large inputs"],
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: 1000,
    ...overrides,
  };
}

function createInMemoryBbMock(db: Database.Database): BbPluginApi {
  return {
    pluginId: "graph-orchestrator",
    storage: {
      database: () => db,
      migrate: (target: unknown, statements: readonly string[]) => {
        const database = target as Database.Database;
        database.exec(
          "CREATE TABLE IF NOT EXISTS _bb_migrations (idx INTEGER PRIMARY KEY, sql_text TEXT NOT NULL)",
        );
        const applied = new Set(
          (database.prepare("SELECT idx FROM _bb_migrations").all() as Array<{ idx: number }>).map(
            (row) => row.idx,
          ),
        );
        for (let idx = 0; idx < statements.length; idx += 1) {
          if (applied.has(idx)) {
            continue;
          }
          database.exec(statements[idx]!);
          database
            .prepare("INSERT INTO _bb_migrations (idx, sql_text) VALUES (?, ?)")
            .run(idx, statements[idx]!);
        }
      },
    },
    realtime: { publish: vi.fn() },
    sdk: {},
  } as unknown as BbPluginApi;
}

describe("v1.0.2 two-tier N-coder -> M-fixer escalation, quiet notices, Node skill & memory recall", () => {
  it("runs N coder-model fix attempts first, then escalates to M strong-fixer attempts, then recovery_architect", () => {
    const pipeline = makeTwoTierPipeline({
      workType: "frontend-design",
      coderFixAttempts: 2,
      fixerEscalationAttempts: 2,
      maxFixRounds: 4,
    });
    expect(resolveFixTierBudget(pipeline)).toEqual({
      twoTier: true,
      coderAttempts: 2,
      fixerAttempts: 2,
      totalBudget: 4,
    });

    // Round 0 fails -> Fix round 1 MUST use coder specialty model (frontend-worker), attempt 1/2.
    const r0ReviewThreads: HandoffStageThreadRecord[] = [
      makeReviewThread({ stageKey: "review_fanout:r0:spec-critic", modelRole: "spec-critic", verdict: "pass", blockers: [] }),
      makeReviewThread({ stageKey: "review_fanout:r0:code-critic", modelRole: "code-critic", verdict: "fail", blockers: ["mobile layout overflows 390px viewport"] }),
      makeReviewThread({ stageKey: "review_fanout:r0:visual-critic", modelRole: "visual-critic", verdict: "pass", blockers: [] }),
    ];
    const r1Actions = planNextHandoffTransition(pipeline, r0ReviewThreads, {
      type: "thread.idle",
      threadId: r0ReviewThreads[1]!.threadId,
      lastAssistantText: "HANDOFF_STATUS: fail\nHANDOFF_BLOCKERS: [\"mobile layout overflows 390px viewport\"]",
    });
    const r1Spawn = r1Actions.find((a) => a.type === "spawn_threads");
    expect(r1Spawn?.type).toBe("spawn_threads");
    if (r1Spawn?.type === "spawn_threads") {
      expect(r1Spawn.stage).toBe("fixer");
      expect(r1Spawn.threads[0]?.modelRole).toBe("frontend-worker");
      expect(r1Spawn.threads[0]?.title).toContain("coder fix 1/2");
      expect(r1Spawn.threads[0]?.prompt).toContain("coder fix attempt 1/2");
    }

    const repair = (round: number, modelRole = "frontend-worker") =>
      makeReviewThread({ stage: "fixer", stageKey: "fixer:r" + String(round), modelRole, verdict: "pass", blockers: [] });

    // Round 1 still fails with the SAME blocker -> MUST NOT skip to recovery_architect yet; gives coder attempt 2/2!
    const r1ReviewThreads: HandoffStageThreadRecord[] = [
      ...r0ReviewThreads,
      repair(1),
      makeReviewThread({ stageKey: "review_fanout:r1:spec-critic", modelRole: "spec-critic", verdict: "pass", blockers: [] }),
      makeReviewThread({ stageKey: "review_fanout:r1:code-critic", modelRole: "code-critic", verdict: "fail", blockers: ["mobile layout overflows 390px viewport"] }),
      makeReviewThread({ stageKey: "review_fanout:r1:visual-critic", modelRole: "visual-critic", verdict: "pass", blockers: [] }),
    ];
    const r2Actions = planNextHandoffTransition(
      { ...pipeline, fixRound: 1 },
      r1ReviewThreads,
      {
        type: "thread.idle",
        threadId: r1ReviewThreads.at(-2)!.threadId,
        lastAssistantText: "HANDOFF_STATUS: fail\nHANDOFF_BLOCKERS: [\"mobile layout overflows 390px viewport\"]",
      },
    );
    const r2Spawn = r2Actions.find((a) => a.type === "spawn_threads");
    expect(r2Spawn?.type).toBe("spawn_threads");
    if (r2Spawn?.type === "spawn_threads") {
      expect(r2Spawn.stage).toBe("fixer");
      expect(r2Spawn.threads[0]?.modelRole).toBe("frontend-worker");
      expect(r2Spawn.threads[0]?.title).toContain("coder fix 2/2");
    }

    // Round 2 fails -> Coder exhausted all N=2 attempts -> MUST escalate to the strong fixer (attempt 1/2)!
    const r2ReviewThreads: HandoffStageThreadRecord[] = [
      ...r1ReviewThreads,
      repair(2),
      makeReviewThread({ stageKey: "review_fanout:r2:spec-critic", modelRole: "spec-critic", verdict: "pass", blockers: [] }),
      makeReviewThread({ stageKey: "review_fanout:r2:code-critic", modelRole: "code-critic", verdict: "fail", blockers: ["mobile layout overflows 390px viewport"] }),
      makeReviewThread({ stageKey: "review_fanout:r2:visual-critic", modelRole: "visual-critic", verdict: "pass", blockers: [] }),
    ];
    const r3Actions = planNextHandoffTransition(
      { ...pipeline, fixRound: 2 },
      r2ReviewThreads,
      {
        type: "thread.idle",
        threadId: r2ReviewThreads.at(-2)!.threadId,
        lastAssistantText: "HANDOFF_STATUS: fail\nHANDOFF_BLOCKERS: [\"mobile layout overflows 390px viewport\"]",
      },
    );
    const r3Spawn = r3Actions.find((a) => a.type === "spawn_threads");
    expect(r3Spawn?.type).toBe("spawn_threads");
    if (r3Spawn?.type === "spawn_threads") {
      expect(r3Spawn.stage).toBe("fixer");
      expect(r3Spawn.threads[0]?.modelRole).toBe("fixer-strong");
      expect(r3Spawn.threads[0]?.title).toContain("fixer escalation 1/2");
      expect(r3Spawn.threads[0]?.prompt).toContain("escalated fixer attempt 1/2");
    }

    // Round 3 (after first escalated fixer attempt) still repeats the exact same blocker -> recovery_architect steps in!
    const r3ReviewThreads: HandoffStageThreadRecord[] = [
      ...r2ReviewThreads,
      repair(3, "fixer-strong"),
      makeReviewThread({ stageKey: "review_fanout:r3:spec-critic", modelRole: "spec-critic", verdict: "pass", blockers: [] }),
      makeReviewThread({ stageKey: "review_fanout:r3:code-critic", modelRole: "code-critic", verdict: "fail", blockers: ["mobile layout overflows 390px viewport"] }),
      makeReviewThread({ stageKey: "review_fanout:r3:visual-critic", modelRole: "visual-critic", verdict: "pass", blockers: [] }),
    ];
    const r4Actions = planNextHandoffTransition(
      { ...pipeline, fixRound: 3 },
      r3ReviewThreads,
      {
        type: "thread.idle",
        threadId: r3ReviewThreads.at(-2)!.threadId,
        lastAssistantText: "HANDOFF_STATUS: fail\nHANDOFF_BLOCKERS: [\"mobile layout overflows 390px viewport\"]",
      },
    );
    const recoverySpawn = r4Actions.find((a) => a.type === "spawn_threads");
    expect(recoverySpawn?.type).toBe("spawn_threads");
    if (recoverySpawn?.type === "spawn_threads") {
      expect(recoverySpawn.stage).toBe("recovery_architect");
      expect(recoverySpawn.threads[0]?.modelRole).toBe("spec-architect");
    }
  });

  it("supports N=0 coder attempts (escalates directly to the strong fixer) and M=2 different blockers", () => {
    const pipeline = makeTwoTierPipeline({
      coderFixAttempts: 0,
      fixerEscalationAttempts: 2,
      maxFixRounds: 2,
    });
    const r0Threads: HandoffStageThreadRecord[] = [
      makeReviewThread({ stageKey: "review_fanout:r0:spec-critic", modelRole: "spec-critic", verdict: "pass", blockers: [] }),
      makeReviewThread({ stageKey: "review_fanout:r0:code-critic", modelRole: "code-critic", verdict: "fail", blockers: ["null dereference in parser.ts:12"] }),
    ];
    const actions = planNextHandoffTransition(pipeline, r0Threads, {
      type: "thread.idle",
      threadId: r0Threads[1]!.threadId,
      lastAssistantText: "HANDOFF_STATUS: fail\nHANDOFF_BLOCKERS: [\"null dereference in parser.ts:12\"]",
    });
    const spawn = actions.find((a) => a.type === "spawn_threads");
    expect(spawn?.type).toBe("spawn_threads");
    if (spawn?.type === "spawn_threads") {
      expect(spawn.threads[0]?.modelRole).toBe("fixer-strong");
      expect(spawn.threads[0]?.title).toContain("fixer escalation 1/2");
    }
  });

  it("sends mandatory completion notices in errors-and-human mode while keeping error/warn alerts", async () => {
    const db = new Database(":memory:");
    const bb = createInMemoryBbMock(db);
    const repo = createHandoffSqliteRepo(bb);
    repo.migrate();

    let spawnCounter = 0;
    const notifyThread = vi.fn().mockResolvedValue(undefined);
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: vi.fn().mockImplementation(async () => {
          spawnCounter += 1;
          return {
            threadId: "thr_stage_" + String(spawnCounter),
            reused: false,
            providerId: "devin",
            model: "swe-2-1-medium",
          };
        }),
      },
      coreBridgeService: {
        notifyThread,
        publishRealtime: vi.fn(),
      },
      getSettings: () => ({
        coderFixAttempts: 2,
        fixerEscalationAttempts: 2,
        parentChatNotifications: "errors-and-human",
      }),
    });

    // 1. Clean research pipeline finishes with a mandatory completion notice even in errors-and-human mode.
    const started = await driver.startPipeline({
      runId: "run_quiet_info_complete",
      projectId: "proj_quiet",
      parentThreadId: "thr_parent_quiet",
      routeKind: "research",
      title: "Quiet research check",
      goal: "Verify no parent chat spam on clean completion",
      pilotFirstRequired: false,
    });
    expect(started.ok).toBe(true);
    expect(started.pipeline?.coderFixAttempts).toBe(2);
    expect(started.pipeline?.fixerEscalationAttempts).toBe(2);
    expect(started.pipeline?.maxFixRounds).toBe(4);

    await driver.handleThreadIdle({
      threadId: "thr_stage_1",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Research complete.\nHANDOFF_BLOCKERS: []",
    });
    expect(driver.getStatus({ runId: "run_quiet_info_complete" }).pipeline?.status).toBe("completed");
    expect(notifyThread).toHaveBeenCalledTimes(1);
    expect(notifyThread.mock.calls[0]?.[0]).toMatchObject({
      threadId: "thr_parent_quiet",
      title: "Autonomous handoff completed",
      level: "info",
    });

    // 2. A worker crash now starts an autonomous closing round instead of an instant failure notice.
    await driver.startPipeline({
      runId: "run_crash_closing_recovery",
      projectId: "proj_quiet",
      parentThreadId: "thr_parent_quiet",
      routeKind: "research",
      title: "Crash recovery check",
      goal: "Verify crash recovery stays autonomous and quiet",
      pilotFirstRequired: false,
    });
    await driver.handleThreadFailed({
      threadId: "thr_stage_2",
      error: "simulated crash",
    });
    expect(driver.getStatus({ runId: "run_crash_closing_recovery" }).pipeline?.status).toBe("running");
    expect(driver.getStatus({ runId: "run_crash_closing_recovery" }).pipeline?.closingRound).toBe(1);
    expect(notifyThread).toHaveBeenCalledTimes(1);

    // 3. A No-Go stop still emits an error notice -> MUST still notify parent chat!
    await driver.startPipeline({
      runId: "run_loud_error_alert",
      projectId: "proj_quiet",
      parentThreadId: "thr_parent_quiet",
      routeKind: "research",
      title: "Error alert check",
      goal: "Verify failure alerts still reach parent chat",
      pilotFirstRequired: false,
    });
    await driver.handleThreadIdle({
      threadId: "thr_stage_4",
      lastAssistantText: [
        "HANDOFF_STATUS: blocked",
        "HANDOFF_SUMMARY: Cannot continue safely.",
        'HANDOFF_BLOCKERS: ["Continuing would cause data loss in the production database"]',
      ].join("\n"),
    });
    expect(notifyThread).toHaveBeenCalledTimes(2);
    expect(notifyThread.mock.calls.at(-1)?.[0]).toMatchObject({
      threadId: "thr_parent_quiet",
      level: "error",
    });
    db.close();
  });

  it("generates project-node-js skill for plain Node.js repos without duplicating TS repos, and defaults settings cleanly", () => {
    const plainNodeSkills = recommendProjectLocalSkills(["node"]);
    expect(plainNodeSkills.map((s) => s.skillId)).toEqual(["project-node-js"]);
    expect(plainNodeSkills[0]?.relPath).toBe(".agents/skills/project-node-js/SKILL.md");

    const tsNodeSkills = recommendProjectLocalSkills(["node", "typescript", "vitest"]);
    expect(tsNodeSkills.map((s) => s.skillId)).toEqual([
      "project-typescript-strict",
      "project-vitest-testing",
    ]);

    const defaults = parseResilientOrchestratorSettings({});
    expect(defaults.coderFixAttempts).toBe(1);
    expect(defaults.fixerEscalationAttempts).toBe(1);
    expect(defaults.parentChatNotifications).toBe("errors-and-human");
  });

  it("recalls recorded project episodes in compileNodeContextPack even when query adds extra stack tags", () => {
    const db = new Database(":memory:");
    const bb = createInMemoryBbMock(db);
    const coreBridge = createCoreBridgeService(bb);
    bb.storage.migrate(db, [...ALL_MIGRATION_STATEMENTS]);
    const memoryRepo = createMemorySqliteRepo(bb);
    const memoryHub = createMemoryHubService({
      memorySqliteRepo: memoryRepo,
      coreBridgeService: coreBridge,
      callHost: {
        readWikiDirectory: vi.fn(),
        writeWikiPage: vi.fn(),
        computeGitBlobShas: vi.fn(),
      },
    });

    const recorded = memoryHub.recordEpisode({
      projectId: "proj_mem_recall",
      runId: "run_mem_1",
      routeKind: "fix",
      outcome: "rework",
      stackTags: ["backend"],
      taskArchetype: "fix",
      failureSignature: "BigInt to Number precision loss",
      summary: "Fixed cent precision loss with centsToExactNumber guard",
      deadEnds: ["Direct Number(cents) / 100 silently loses 1 kopeck above 2^53/100"],
      rawTracePtr: "handoff://run_mem_1/fixer",
    });

    const sameProjectSearch = memoryHub.searchMemory({
      projectId: "proj_mem_recall",
      query: "BigInt",
    });
    expect(sameProjectSearch.episodes.map((e) => e.episodeId)).toContain(recorded.episodeId);
    const sameProjectDeadEnds = memoryHub.listDeadEnds({ projectId: "proj_mem_recall" });
    expect(sameProjectDeadEnds.length).toBeGreaterThanOrEqual(1);

    // Cross-project federated pitfall recall works even when caller passes extra stack tags ("node").
    const pack = memoryHub.compileNodeContextPack({
      projectId: "proj_other_service",
      role: "code-worker",
      taskArchetype: "fix",
      stackTags: ["node", "backend"],
      targetPaths: ["src/pricing.js"],
      disclosureTier: "L2",
    });

    expect(pack.includedEpisodeIds).toContain(recorded.episodeId);
    expect(pack.fencedPromptBlock).toContain("BigInt to Number precision loss");
    db.close();
  });
});
