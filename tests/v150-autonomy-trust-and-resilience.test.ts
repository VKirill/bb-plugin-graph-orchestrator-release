import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  classifyBlockerSeverity,
  countLlmStageSpawns,
  detectRepeatedBlockerLoop,
  buildRoutePlan,
  evaluateHandoffAutoTriage,
  isTransientExecutionError,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  type PreparedRunWorkspace,
} from "@/src/modules/execution-pool/server";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  const now = 1_700_000_000_000;
  return {
    pipelineId: "hp_v150_test",
    runId: "run_v150_test",
    projectId: "proj_app",
    environmentId: "env_app",
    workspaceRoot: "/tmp/app",
    hostId: "host_mac",
    parentThreadId: "thr_parent",
    routeKind: "feature",
    workType: "backend",
    title: "v1.5.0 autonomy test",
    goal: "Implement safe autonomous handoff behavior.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    coderFixAttempts: 2,
    fixerEscalationAttempts: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: false,
    allowGreenAutoAdvance: true,
    stage: "review_fanout",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [
      {
        nodeId: "node-a",
        title: "Task A",
        prompt: "Implement A",
        waveIndex: 0,
        ownsPaths: ["src/a.ts"],
        dependsOn: [],
        isPilot: true,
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
    pipelineId: "hp_v150_test",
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
    summary: "All checks passed.",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

describe("v1.5.0 autonomy, trust, review filtering, transient retries, and Opus 5.6", () => {
  it("classifies advisory nits separately from actionable blockers and skips fixer when pass-critics only emit advisories", () => {
    expect(classifyBlockerSeverity("[advisory] Consider renaming helper")).toBe("advisory");
    expect(classifyBlockerSeverity("Minor formatting nit (non-blocking)")).toBe("advisory");
    expect(classifyBlockerSeverity("vitest.config.ts is outside every task's ownsPaths")).toBe("scope_decision");
    expect(classifyBlockerSeverity("Missing viewport evidence for mobile")).toBe("missing_evidence");
    expect(classifyBlockerSeverity("Null pointer crash in auth middleware")).toBe("actionable_blocker");

    const pipeline = makePipeline({ stage: "review_fanout", fixRound: 0 });
    const stageThreads = [
      makeStageThread({
        stageKey: "review_fanout:r0:spec-critic",
        modelRole: "spec-critic",
        verdict: "pass",
        blockers: ["[advisory] Could add a JSDoc comment"],
      }),
      makeStageThread({
        stageKey: "review_fanout:r0:code-critic",
        modelRole: "code-critic",
        verdict: "pass",
        blockers: ["Naming nit (non-blocking): prefer helperName"],
      }),
      makeStageThread({
        stageKey: "review_fanout:r0:security-critic",
        modelRole: "security-critic",
        verdict: "pass",
        blockers: [],
      }),
    ];

    const actions = planNextHandoffTransition(pipeline, stageThreads, {
      type: "thread.idle",
      threadId: "thr_review_fanout:r0:security-critic",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Clean\nHANDOFF_BLOCKERS: []",
    });

    // Nothing holds the run: it goes on to the checks, which it has not run yet, and no judge is asked.
    expect(actions.some((a) => a.type === "run_host_stage0")).toBe(true);
    expect(actions.some((a) => a.type === "spawn_threads")).toBe(false);
  });

  it("stops for the owner instead of green auto-advance when same-round review critics still report unresolved blockers", () => {
    const pipeline = makePipeline({ stage: "merge_judge", fixRound: 0, allowGreenAutoAdvance: true });
    const stageThreads = [
      makeStageThread({
        stageKey: "review_fanout:r0:spec-critic",
        modelRole: "spec-critic",
        verdict: "pass",
      }),
      makeStageThread({
        stageKey: "review_fanout:r0:code-critic",
        modelRole: "code-critic",
        verdict: "fail",
        blockers: ["Auth bypass in src/auth.ts:42 allows unsigned token"],
      }),
      makeStageThread({
        stageKey: "review_fanout:r0:security-critic",
        modelRole: "security-critic",
        verdict: "pass",
      }),
      makeStageThread({
        stage: "merge_judge",
        stageKey: "merge_judge:r0",
        threadId: "thr_judge",
        modelRole: "merge-judge",
        status: "running",
        verdict: null,
        mergeLane: null,
      }),
    ];

    const actions = planNextHandoffTransition(pipeline, stageThreads, {
      type: "thread.idle",
      threadId: "thr_judge",
      lastAssistantText: "HANDOFF_LANE: green\nHANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Looks fine\nHANDOFF_BLOCKERS: []",
    });

    expect(actions.some((a) => a.type === "mark_status" && a.status === "completed")).toBe(false);
    expect(actions.some((a) => a.type === "mark_status" && a.status === "awaiting_human" && a.humanStopReason === "no_progress")).toBe(true);
    expect(actions.find((a) => a.type === "notify_parent")).toMatchObject({ body: expect.stringContaining("Auth bypass in src/auth.ts:42") as string });
    expect(actions.some((a) => a.type === "spawn_threads")).toBe(false);
  });

  it("retries transient 429 failures on spec_architect and wave_exec instead of failing the whole pipeline", () => {
    expect(isTransientExecutionError("HTTP 429 Too Many Requests")).toBe(true);
    expect(isTransientExecutionError("upstream request timed out")).toBe(true);
    expect(isTransientExecutionError("syntax error in src/app.ts")).toBe(false);

    const archPipeline = makePipeline({ stage: "spec_architect" });
    const archThreads = [
      makeStageThread({
        stage: "spec_architect",
        stageKey: "spec_architect",
        threadId: "thr_arch_0",
        role: "pm-readonly",
        modelRole: "spec-architect",
        status: "running",
        verdict: null,
      }),
    ];
    const retryActions = planNextHandoffTransition(archPipeline, archThreads, {
      type: "thread.failed",
      threadId: "thr_arch_0",
      error: "HTTP 429 rate limit exceeded",
    });
    const spawn = retryActions.find((a) => a.type === "spawn_threads");
    expect(spawn?.type === "spawn_threads" ? spawn.threads[0]?.stageKey : null).toBe("spec_architect:retry1");
    expect(retryActions.some((a) => a.type === "mark_status" && a.status === "failed")).toBe(false);

    // Wave worker succeeds on retry1 -> supersedes the earlier failed attempt and moves to stage0_verify
    const wavePipeline = makePipeline({ stage: "wave_exec", currentWaveIndex: 0 });
    const waveThreads = [
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:node-a",
        threadId: "thr_w0_fail",
        role: "code-worker",
        modelRole: "backend-worker",
        waveIndex: 0,
        nodeId: "node-a",
        status: "failed",
        verdict: null,
        error: "HTTP 429 rate limit",
      }),
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:node-a:retry1",
        threadId: "thr_w0_retry1",
        role: "code-worker",
        modelRole: "backend-worker",
        waveIndex: 0,
        nodeId: "node-a",
        status: "running",
        verdict: null,
      }),
    ];
    const afterRetryPass = planNextHandoffTransition(wavePipeline, waveThreads, {
      type: "thread.idle",
      threadId: "thr_w0_retry1",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Built cleanly\nHANDOFF_BLOCKERS: []",
    });
    expect(afterRetryPass.some((a) => a.type === "run_host_stage0")).toBe(true);
  });

  it("auto-recovers once when a wave worker omits HANDOFF_STATUS instead of parking immediately on awaiting_human", () => {
    const pipeline = makePipeline({ stage: "wave_exec", fixRound: 0, currentWaveIndex: 0 });
    const waveThreads = [
      makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:node-a",
        threadId: "thr_w0_nostatus",
        role: "code-worker",
        modelRole: "backend-worker",
        waveIndex: 0,
        nodeId: "node-a",
        status: "running",
        verdict: null,
      }),
    ];
    const actions = planNextHandoffTransition(pipeline, waveThreads, {
      type: "thread.idle",
      threadId: "thr_w0_nostatus",
      lastAssistantText: "Done, all tests pass.",
    });
    expect(actions.some((a) => a.type === "spawn_threads" && a.stage === "fixer")).toBe(true);
    expect(actions.some((a) => a.type === "mark_status" && a.status === "awaiting_human")).toBe(false);
  });

  it("catches paraphrased repeated blockers across rounds and excludes host checks from LLM spawn cap", () => {
    const prior = [
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r0:spec-critic",
        verdict: "fail",
        blockers: ["vitest.config.ts was modified outside ownsPaths without owner approval"],
      }),
    ];
    expect(
      detectRepeatedBlockerLoop(
        prior,
        ["Unrequested edit in vitest.config.ts outside task ownsPaths requires owner approval"],
        1,
      ),
    ).toBe(true);

    const mixedThreads = [
      ...Array.from({ length: 10 }, (_, i) =>
        makeStageThread({ stage: "stage0_verify", stageKey: "stage0_verify:r" + String(i), role: "host" })),
      ...Array.from({ length: 16 }, (_, i) =>
        makeStageThread({ stage: "wave_exec", stageKey: "wave_exec:w0:n" + String(i), role: "code-worker" })),
    ];
    expect(mixedThreads.length).toBe(26);
    expect(countLlmStageSpawns(mixedThreads)).toBe(16);
  });

  it("preserves latest review critics for merge_judge even after long multi-round histories", () => {
    const pipeline = makePipeline({ stage: "merge_judge", fixRound: 2 });
    const hugeSummary = "Long upstream research finding. ".repeat(120);
    const stageThreads: HandoffStageThreadRecord[] = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeStageThread({
          stage: "research_fanout",
          stageKey: "research_fanout:ray-" + String(i),
          summary: hugeSummary,
        })),
      makeStageThread({
        stage: "stage0_verify",
        stageKey: "stage0_verify:r2",
        role: "host",
        summary: "Stage-0 r2 green",
      }),
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r2:code-critic",
        modelRole: "code-critic",
        summary: "LATEST_CRITIC_EVIDENCE_MARKER_R2",
      }),
    ];
    const prompt = buildHierarchicalStagePrompt("merge_judge", pipeline, {
      upstreamStageThreads: stageThreads,
    });
    expect(prompt).toContain("LATEST_CRITIC_EVIDENCE_MARKER_R2");
    expect(prompt).toContain("Stage-0 r2 green");
  });

  it("has even a 1-file JWT/auth fix read for security without a longer route", () => {
    const decision = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix JWT permission check",
      goal: "Update token audience validation in src/auth/jwt.ts.",
      waveTasks: [
        {
          nodeId: "jwt-fix",
          title: "Fix JWT check",
          prompt: "Validate audience in src/auth/jwt.ts.",
          waveIndex: 0,
          ownsPaths: ["src/auth/jwt.ts"],
          dependsOn: [],
        },
      ],
    });
    expect(decision.riskTier).toBe("high");
    expect(decision.effectiveRouteKind).toBe("fix");
    expect(buildRoutePlan({
      routeKind: decision.effectiveRouteKind, workType: decision.effectiveWorkType, size: decision.routeSize!,
      knownPaths: decision.knownPaths ?? [], riskTags: decision.signals.highRiskHits, riskZones: [], researchRays: [],
    })?.reviewers).toEqual(["code-critic"]);
    const jwt = makePipeline({ stage: "review_fanout", routeKind: "fix", workType: "backend", riskTier: decision.riskTier, waveTasks: [
      { nodeId: "jwt-fix", title: "Fix JWT check", prompt: "Validate audience in src/auth/jwt.ts.", waveIndex: 0, ownsPaths: ["src/auth/jwt.ts"], dependsOn: [] },
    ] });
    expect(buildHierarchicalStagePrompt("review_fanout", jwt, { criticKind: "code-critic" })).toContain("auth bypass, path traversal");

  });

  it.each(["host_target", null])("asks the project for its machine when the chat belongs to another one, and finds %s", async (projectHost) => {
    const db = new Database(":memory:");
    for (const sql of [
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
    ]) {
      db.exec(sql);
    }
    const bb = { storage: { database: () => db } } as unknown as BbPluginApi;
    const handoffRepo = createHandoffSqliteRepo(bb);
    const prepareRunWorkspace = vi.fn(async (): Promise<PreparedRunWorkspace> => ({
      kind: "ready",
      own: { environmentId: "env_wt_target", workspacePath: "/tmp/target-wt", hostId: "host_mac" },
      runWorkspace: runWorkspaceSchema.parse({ mode: "own", sourcePath: "/tmp/target-repo" }),
    }));
    const driver = createHandoffDriverService({
      handoffRepo,
      executionPoolService: {
        spawnRoleThread: vi.fn(async (params) => ({
          ok: true,
          role: params.role,
          threadId: "thr_child_1",
          reused: false,
          policyEnforcement: "stock-advisory" as const,
          via: "stock-sqlite-key" as const,
          providerId: "codex",
          model: "gpt-6.3-astra",
          reasoningLevel: "high",
        })),
      },
      coreBridgeService: {
        notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
        publishRealtime: vi.fn(),
        resolveThreadWorkspace: vi.fn(async () => ({
          threadId: "thr_personal_parent",
          projectId: "proj_personal",
          environmentId: "env_personal_wrong",
          workspacePath: "/tmp/personal-wrong",
          hostId: "host_of_the_chat",
          isGitRepo: false,
          branchName: null,
        })),
        locateProjectFolder: vi.fn(async ({ projectId }) => projectHost === null ? null : ({
          projectId, environmentId: "env_target", workspacePath: "/tmp/target-repo", hostId: projectHost,
        })),
      },
      prepareRunWorkspace,
    });

    try {
      const started = await driver.startPipeline({
        runId: "run_cross_project_wt",
        projectId: "proj_target",
        parentThreadId: "thr_personal_parent",
        workspaceRoot: "/tmp/target-repo",
        routeKind: "fix",
        workType: "backend",
        title: "Fix rounding",
        goal: "Fix rounding in src/math.ts.",
        waveTasks: [
          {
            nodeId: "fix-math",
            title: "Fix math",
            prompt: "Fix rounding in src/math.ts.",
            waveIndex: 0,
            ownsPaths: ["src/math.ts"],
            dependsOn: [],
          },
        ],
      });

      expect(started.ok).toBe(true);
      expect(prepareRunWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          section: { projectId: "proj_target", hostId: projectHost, ...(projectHost === null ? { folder: null } : { folder: "/tmp/target-repo", top: null }) },
          sourcePath: "/tmp/target-repo",
          hostId: projectHost,
        }),
      );
      expect(started.pipeline?.environmentId).toBe("env_wt_target");
      expect(started.pipeline?.workspaceRoot).toBe("/tmp/target-wt");
    } finally {
      db.close();
    }
  });
});
