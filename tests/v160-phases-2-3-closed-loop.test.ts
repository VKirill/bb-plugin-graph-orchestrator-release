import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  classifyStage0Failure,
  computeFindingId,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
  extractHandoffFrictionEntries,
  filterAcceptedFindings,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createAutonomyLedgerSqliteRepo,
  createHandoffDriverService,
  createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  const now = 1_700_000_000_000;
  return {
    pipelineId: "hp_v160",
    runId: "run_v160",
    projectId: "proj_v160",
    environmentId: "env_v160",
    workspaceRoot: "/tmp/v160",
    hostId: "host_mac",
    parentThreadId: "thr_parent",
    routeKind: "fix",
    workType: "backend",
    title: "Small fix",
    goal: "Fix rounding in src/math.ts",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: false,
    riskTier: "low",
    quickLoopEligible: true,
    allowGreenAutoAdvance: true,
    stage: "stage0_verify",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [
      {
        nodeId: "fix-math",
        title: "Fix rounding",
        prompt: "Fix rounding in src/math.ts",
        waveIndex: 0,
        ownsPaths: ["src/math.ts"],
        dependsOn: [],
        workType: "backend",
      },
    ],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  const now = 1_700_000_000_000;
  return {
    stageThreadId: "hst_" + (overrides.stageKey ?? "x"),
    pipelineId: "hp_v160",
    stage: "review_fanout",
    stageKey: "review_fanout:r0:code-critic",
    threadId: "thr_" + (overrides.stageKey ?? "x"),
    role: "critic",
    modelRole: "code-critic",
    providerId: "codex",
    model: "gpt-6.3-astra",
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "ok",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

describe("v1.6.0 Phases 1-3: Finding Ledger, Quick-Loop, CI Classifier, Watchdog, Autonomy Track Record, Friction Log & Post-Verify", () => {
  it("computes stable finding IDs and suppresses previously accepted findings across rounds", () => {
    const id1 = computeFindingId("vitest.config.ts was changed outside ownsPaths");
    const id2 = computeFindingId("Changed outside ownsPaths: vitest.config.ts");
    expect(id1).toBe(id2);

    const db = new Database(":memory:");
    const bb = { storage: { database: () => db } } as unknown as BbPluginApi;
    const ledger = createAutonomyLedgerSqliteRepo(bb);
    ledger.recordFindingDecision({
      projectId: "proj_v160",
      blockerText: "vitest.config.ts was changed outside ownsPaths",
      disposition: "accepted_risk",
      reason: "Needed to prevent 256 KiB Stage-0 stdout overflow",
    });

    const acceptedIds = ledger.listActiveAcceptedFindingIds("proj_v160");
    expect(acceptedIds.has(id1)).toBe(true);
    expect(filterAcceptedFindings(["Changed outside ownsPaths: vitest.config.ts", "Real bug"], acceptedIds)).toEqual({
      remaining: ["Real bug"],
      suppressed: ["Changed outside ownsPaths: vitest.config.ts"],
    });

    const pipeline = makePipeline({ stage: "review_fanout", quickLoopEligible: true });
    const stageThreads = [
      makeStageThread({
        stageKey: "review_fanout:r0:code-critic",
        modelRole: "code-critic",
        verdict: "fail",
        blockers: ["Changed outside ownsPaths: vitest.config.ts"],
      }),
    ];
    const actions = planNextHandoffTransition(
      pipeline,
      stageThreads,
      { type: "thread.idle", threadId: "thr_review_fanout:r0:code-critic", lastAssistantText: "" },
      { acceptedFindingIds: acceptedIds },
    );
    expect(actions.some((a) => a.type === "mark_status" && a.stage === "merge_judge")).toBe(true);
    expect(actions.some((a) => a.type === "spawn_threads" && a.stage === "fixer")).toBe(false);
    db.close();
  });

  it("enables Two-Way Door quickLoopEligible on low-risk 1-file fixes and spawns a single focused critic", () => {
    const triage = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "frontend-design",
      title: "Adjust button spacing",
      goal: "Update padding in src/Button.css.",
      waveTasks: [
        {
          nodeId: "btn-pad",
          title: "Adjust padding",
          prompt: "Update padding in src/Button.css.",
          waveIndex: 0,
          ownsPaths: ["src/Button.css"],
          dependsOn: [],
        },
      ],
    });
    expect(triage.quickLoopEligible).toBe(true);

    const pipeline = makePipeline({
      routeKind: "fix",
      workType: "frontend-design",
      quickLoopEligible: true,
      stage: "stage0_verify",
    });
    const actions = planNextHandoffTransition(pipeline, [], {
      type: "stage0.completed",
      ok: true,
      summary: "Stage-0 green",
    });
    const reviewSpawn = actions.find((a) => a.type === "spawn_threads" && a.stage === "review_fanout");
    expect(reviewSpawn?.type === "spawn_threads" ? reviewSpawn.threads.map((t) => t.modelRole) : []).toEqual([
      "visual-critic",
    ]);
  });

  it("classifies CI failures and auto-retries flaky Stage-0 once before spawning a fixer", () => {
    expect(classifyStage0Failure(["secret scan could not run: ENOSPC"])).toBe("infra_ci");
    expect(classifyStage0Failure(["ERR_CHILD_PROCESS_STDIO_MAXBUFFER"])).toBe("flaky_test");
    expect(classifyStage0Failure(["connect ECONNREFUSED 127.0.0.1:5432"])).toBe("flaky_test");
    expect(classifyStage0Failure(["AssertionError: expected 2 to equal 3"])).toBe("code_regression");

    const pipeline = makePipeline({ stage: "stage0_verify", fixRound: 0 });
    const firstFlake = planNextHandoffTransition(pipeline, [], {
      type: "stage0.completed",
      ok: false,
      blockers: ["Test timed out after 5000ms due to ECONNRESET"],
    });
    expect(firstFlake).toEqual([
      expect.objectContaining({ type: "run_host_stage0", stageKey: "stage0_verify:r0:retry1" }),
    ]);

    // If the retry also fails, escalate to fixer instead of looping forever.
    const secondFlake = planNextHandoffTransition(
      pipeline,
      [
        makeStageThread({
          stage: "stage0_verify",
          stageKey: "stage0_verify:r0:retry1",
          role: "host",
          status: "completed",
          verdict: "fail",
        }),
      ],
      {
        type: "stage0.completed",
        ok: false,
        blockers: ["Test timed out after 5000ms due to ECONNRESET"],
      },
    );
    expect(secondFlake.some((a) => a.type === "spawn_threads" && a.stage === "fixer")).toBe(true);
  });

  it("tracks earned autonomy by riskTier, demotes on revert, and parses HANDOFF_FRICTION entries", () => {
    expect(
      evaluateAutonomyTrackRecord({ riskTier: "low", cleanStreak: 3, totalClean: 3, totalFailures: 0, totalReverts: 0 }),
    ).toMatchObject({ level: "elevated", autoMergeEligible: true });
    expect(
      evaluateAutonomyTrackRecord({ riskTier: "low", cleanStreak: 5, totalClean: 5, totalFailures: 0, totalReverts: 1 }),
    ).toMatchObject({ level: "base", autoMergeEligible: false });
    expect(
      evaluateAutonomyTrackRecord({ riskTier: "high", cleanStreak: 10, totalClean: 10, totalFailures: 0, totalReverts: 0 }),
    ).toMatchObject({ level: "base", autoMergeEligible: false });

    expect(
      extractHandoffFrictionEntries('Done.\nHANDOFF_FRICTION: ["vitest stdout exceeded 256KB", "missing ast-grep in host PATH"]'),
    ).toEqual(["vitest stdout exceeded 256KB", "missing ast-grep in host PATH"]);
  });

  it("reconciles hung silent threads via staleThreadTimeoutMs, records friction & track record, and runs verifyPostDelivery", async () => {
    const db = new Database(":memory:");
    for (const sql of [
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
      ...HANDOFF_V160_MIGRATION_STATEMENTS,
    ]) {
      db.exec(sql);
    }
    const bb = { storage: { database: () => db } } as unknown as BbPluginApi;
    let now = 1_700_000_000_000;
    const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => now });
    const autonomyLedgerRepo = createAutonomyLedgerSqliteRepo(bb, { nowFn: () => now });
    // Earn low-risk autonomy (3 clean passes, 0 reverts) -> unlocks Two-Way Door quick-loop.
    for (let i = 0; i < 3; i += 1) {
      autonomyLedgerRepo.recordRunOutcome({
        projectId: "proj_v160",
        workType: "backend",
        riskTier: "low",
        outcome: "clean_pass",
      });
    }
    let spawnCount = 0;
    const verifyPostDelivery = vi.fn(async () => ({ ok: false, summary: "HTTP 503 on /health" }));

    const driver = createHandoffDriverService({
      handoffRepo,
      autonomyLedgerRepo,
      staleThreadTimeoutMs: 60_000,
      nowFn: () => now,
      verifyPostDelivery,
      executionPoolService: {
        spawnRoleThread: vi.fn(async (params) => {
          spawnCount += 1;
          return {
            ok: true,
            role: params.role,
            threadId: "thr_s_" + String(spawnCount),
            reused: false,
            policyEnforcement: "stock-advisory" as const,
            via: "stock-sqlite-key" as const,
            providerId: "codex",
            model: "gpt-6.3-astra",
            reasoningLevel: "high",
          };
        }),
      },
      coreBridgeService: {
        notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
        publishRealtime: vi.fn(),
        inspectThreadCompletion: vi.fn(async (params) => ({
          threadId: params.threadId,
          state: params.stopIfActive === true ? ("idle" as const) : ("running" as const),
          output: null,
          error: null,
          lastActivityAt: 1_700_000_000_000,
          activitySignal: "thread-events" as const,
          ...(params.stopIfActive === true ? { stopAttempted: true, stopConfirmed: true } : {}),
        })),
      },
      runStage0Check: async () => ({ ok: true, summary: "Stage-0 green" }),
    });

    try {
      const started = await driver.startPipeline({
        runId: "run_v160_e2e",
        projectId: "proj_v160",
        routeKind: "fix",
        workType: "backend",
        title: "Fix rounding",
        goal: "Fix rounding in src/math.ts.",
        waveTasks: [
          {
            nodeId: "fix-math",
            title: "Fix rounding",
            prompt: "Fix rounding in src/math.ts.",
            waveIndex: 0,
            ownsPaths: ["src/math.ts"],
            dependsOn: [],
          },
        ],
      });
      expect(started.pipeline?.riskTier).toBe("low");
      expect(started.pipeline?.quickLoopEligible).toBe(true);

      // Advance clock past staleThreadTimeoutMs -> watchdog detects hung wave worker and triggers retry1!
      now += 120_000;
      const rec = await driver.reconcileRunningPipelines();
      expect(rec.reconciledThreads).toBe(1);
      expect(spawnCount).toBe(2); // initial wave worker + :retry1

      // Retry completes with HANDOFF_FRICTION -> Stage-0 passes -> single quick-loop critic spawns (thr_s_3)
      await driver.handleThreadIdle({
        threadId: "thr_s_2",
        lastAssistantText: 'HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Fixed\nHANDOFF_BLOCKERS: []\nHANDOFF_FRICTION: ["slow fixture setup"]',
      });
      expect(autonomyLedgerRepo.listFrictionEntries("proj_v160").map((f) => f.summary)).toContain("slow fixture setup");
      expect(spawnCount).toBe(3);

      // Single quick-loop critic passes -> merge_judge spawns (thr_s_4)
      await driver.handleThreadIdle({
        threadId: "thr_s_3",
        lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Clean\nHANDOFF_BLOCKERS: []",
      });
      expect(spawnCount).toBe(4);

      // Merge judge returns green -> transient verifyPostDelivery failure retries once, then starts a closing round.
      await driver.handleThreadIdle({
        threadId: "thr_s_4",
        lastAssistantText: "HANDOFF_LANE: green\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Ready\nHANDOFF_BLOCKERS: []",
      });
      expect(verifyPostDelivery).toHaveBeenCalledTimes(2);
      const recovered = handoffRepo.getPipelineByRunId("run_v160_e2e");
      expect(recovered?.status).toBe("running");
      expect(recovered?.stage).toBe("fixer");
      expect(recovered?.closingRound).toBe(1);
      expect(recovered?.closingHistory?.[0]?.openItems[0]).toContain("HTTP 503 on /health");
      expect(spawnCount).toBe(5);
    } finally {
      db.close();
    }
  });
});
