import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  evaluateAutonomyTrackRecord,
  evaluateHandoffAutoTriage,
} from "@/src/modules/execution-pool";
import {
  createAutonomyLedgerSqliteRepo,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
} from "@/src/modules/execution-pool/server";
import { extractStage0ChangedFiles } from "@/src/modules/pm-room/ui";
import { complete } from "./fixtures/forms";
import { wholeProject } from "./fixtures/sections";

function createTestBb(db: Database.Database): BbPluginApi {
  return {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  const now = Date.now();
  return {
    pipelineId: "hp_v170",
    runId: "run_v170",
    projectId: "proj_v170",
    environmentId: "env_v170",
    workspaceRoot: "/tmp/proj",
    hostId: "host_1",
    parentThreadId: "thr_parent_v170",
    routeKind: "feature",
    workType: "backend",
    title: "Add greeting toggle",
    goal: "Update src/ui/toggle.ts with clean switch",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 4,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    parallelResearchEnabled: false,
    allowGreenAutoAdvance: true,
    riskTier: "low",
    quickLoopEligible: false,
    stage: "wave_exec",
    status: "running",
    currentWaveIndex: 0,
    fixRound: 0,
    waveTasks: [
      {
        nodeId: "w0-toggle",
        title: "Implement toggle",
        prompt: "Add toggle in src/ui/toggle.ts",
        waveIndex: 0,
        ownsPaths: ["src/ui/toggle.ts"],
        dependsOn: [],
        workType: "backend",
        isPilot: true,
      },
    ],
    error: null,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

describe("v1.7.0 three-tier routing, coder diet, code-intelligence prompts, and BB SDK hooks", () => {
  it("skips 3-ray research on localized small low-risk features with known files and widens quickLoopEligible to 3 files", () => {
    const localizedFeature = evaluateHandoffAutoTriage({
      requestedRouteKind: "feature",
      requestedWorkType: "backend",
      title: "Add export helper",
      goal: "Add formatCsv helper in src/export/csv.ts and tests in src/export/csv.test.ts.",
      defaultParallelResearchEnabled: true,
    });
    expect(localizedFeature.effectiveRouteKind).toBe("feature");
    expect(localizedFeature.effectiveParallelResearch).toBe(false);
    expect(localizedFeature.routeSize).toBe("normal");

    const threeFileFix = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix date formatting edge case",
      goal: "Fix src/date/fmt.ts, src/date/parse.ts, and src/date/fmt.test.ts.",
      waveTasks: [
        {
          nodeId: "date-fix",
          title: "Fix date edge case",
          prompt: "Fix formatting in src/date/fmt.ts.",
          waveIndex: 0,
          ownsPaths: ["src/date/fmt.ts", "src/date/parse.ts", "src/date/fmt.test.ts"],
          dependsOn: [],
        },
      ],
    });
    expect(threeFileFix.effectiveRouteKind).toBe("fix");
    expect(threeFileFix.riskTier).toBe("low");
    expect(threeFileFix.quickLoopEligible).toBe(false); // 3 files makes sizeTier medium, 2 files is small

    const twoFileFix = evaluateHandoffAutoTriage({
      requestedRouteKind: "fix",
      requestedWorkType: "backend",
      title: "Fix rounding",
      goal: "Fix src/date/fmt.ts and src/date/fmt.test.ts.",
    });
    expect(twoFileFix.quickLoopEligible).toBe(true);
  });

  it("embeds Code Intelligence First (RepoWise/GitNexus/ast-grep), Coder Diet, anti-redundant-verify rule, and research maps into stage prompts", () => {
    const pipeline = makePipeline();
    const researchRecord: HandoffStageThreadRecord = {
      stageThreadId: "st_res_1",
      pipelineId: pipeline.pipelineId,
      stage: "research_fanout",
      stageKey: "research_fanout:research-arch",
      threadId: "thr_res_1",
      role: "research-readonly",
      modelRole: "research-arch",
      providerId: "claude-code",
      model: "claude-opus-5-6",
      waveIndex: null,
      nodeId: null,
      status: "completed",
      verdict: "pass",
      mergeLane: null,
      summary: "FILE_MAP: src/ui/toggle.ts:42 exports renderToggle; contract in src/ui/types.ts:10",
      blockers: [],
      waveTasks: [],
      error: null,
      createdAt: 1,
      updatedAt: 2,
      completedAt: 2,
    };

    const architectPrompt = buildHierarchicalStagePrompt("spec_architect", pipeline);
    expect(architectPrompt).toContain("No Redundant Verification Waves");
    expect(architectPrompt).toContain("repowise");
    expect(architectPrompt).toContain("gitnexus");

    const workerPrompt = buildHierarchicalStagePrompt("wave_exec", pipeline, {
      task: pipeline.waveTasks[0],
      upstreamStageThreads: [researchRecord],
    });
    expect(workerPrompt).toContain("FILE_MAP: src/ui/toggle.ts:42");
    expect(workerPrompt).toContain("Coder Diet & Code Intelligence First");
    expect(workerPrompt).toContain("ast-grep outline");
    expect(workerPrompt).toContain("Single Narrow Verification");

    const smallUiFix = makePipeline({ routeKind: "fix", workType: "frontend-design" });
    const smallUiFixPrompt = buildHierarchicalStagePrompt("wave_exec", smallUiFix, {
      task: { ...pipeline.waveTasks[0]!, workType: "frontend-design" },
    });
    expect(smallUiFixPrompt).not.toContain("Recommended skills for this workType: modern-web-guidance");
    expect(smallUiFixPrompt).toContain("Do NOT launch ego-browser");

    const uiFeature = makePipeline({ routeKind: "feature", workType: "frontend-design" });
    const uiFeaturePrompt = buildHierarchicalStagePrompt("wave_exec", uiFeature, {
      task: { ...pipeline.waveTasks[0]!, workType: "frontend-design" },
    });
    expect(uiFeaturePrompt).toContain("ONE batched ego-browser (ego-lite) verification pass");
    expect(uiFeaturePrompt).toContain("hand in the result with the tool graph_orchestrator_submit_result");
    expect(uiFeaturePrompt).toContain("do NOT run git push");

    expect(architectPrompt).toContain("one task is one result that one coder finishes and one reviewer checks in one go");
    expect(architectPrompt).toContain("at most 20 files in ownsPaths");

    const fixVisualCritic = buildHierarchicalStagePrompt("review_fanout", smallUiFix, {
      criticKind: "visual-critic",
    });
    expect(fixVisualCritic).toContain("do NOT block solely for missing browser screenshots");

    const mergePrompt = buildHierarchicalStagePrompt("merge_judge", pipeline);
    expect(mergePrompt).toContain("findings that hold nothing (rare_case, outside_change) do NOT disqualify green");

    const { checks: stage0WithBuild } = checksOf(
      JSON.stringify({
        scripts: {
          typecheck: "tsc --noEmit",
          lint: "eslint .",
          test: "vitest run",
          build: "bb plugin build .",
        },
      }),
    );
    expect(stage0WithBuild.map((c) => c.id)).toEqual(["typecheck", "lint", "test", "build"]);

    const criticPrompt = buildHierarchicalStagePrompt("review_fanout", pipeline, {
      criticKind: "code-critic",
    });
    // Code maps show another copy of the project, so a reviewer reads the run's own one.
    expect(criticPrompt).toContain("Read the run's own working copy");
    expect(criticPrompt).toContain("Do not use code-map MCP tools such as gitnexus or repowise");
  });

  it("delivers earned 5+ streak low-risk quick-loop directly after Stage-0 without review or merge judge", async () => {
    const db = new Database(":memory:");
    for (const sql of [
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
      ...HANDOFF_V160_MIGRATION_STATEMENTS,
    ]) {
      db.exec(sql);
    }
    try {
      const bb = createTestBb(db);
      const handoffRepo = createHandoffSqliteRepo(bb);
      const autonomyLedgerRepo = createAutonomyLedgerSqliteRepo(bb);
      for (let i = 0; i < 5; i += 1) {
        autonomyLedgerRepo.recordRunOutcome({
          section: wholeProject("proj_trusted"),
          workType: "backend",
          riskTier: "low",
          outcome: "clean_pass",
        });
      }
      const eval5 = evaluateAutonomyTrackRecord({
        riskTier: "low",
        cleanStreak: 5,
        totalClean: 5,
        totalFailures: 0,
        totalReverts: 0,
      });
      expect(eval5.directStage0DeliveryEligible).toBe(true);

      const spawnedRoles: string[] = [];
      const driver = createHandoffDriverService({
        handoffRepo,
        autonomyLedgerRepo,
        executionPoolService: {
          spawnRoleThread: vi.fn(async (params) => {
            spawnedRoles.push(params.modelRole ?? params.role);
            return {
              ok: true,
              role: params.role,
              threadId: "thr_direct_" + String(spawnedRoles.length),
              reused: false,
              policyEnforcement: "stock-advisory" as const,
              via: "stock-sqlite-key" as const,
            };
          }),
        },
        coreBridgeService: {
          notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
          publishRealtime: vi.fn(),
        },
        runStage0Check: vi.fn(async () => ({
          ok: true,
          summary: "Stage-0 passed\n  - src/math.ts (+2/-1)",
          // Delivery without a reviewer needs proof that the change stayed as small as promised.
          reviewChange: {
            patchPath: ".graph-orchestrator/r0/change.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40),
            round: "r0", fileCount: 1, added: 2, deleted: 1, files: [{ path: "src/math.ts", added: 2, deleted: 1 }],
          },
        })),
      });

      const started = await driver.startPipeline({
        runId: "run_v170_direct_quick_loop",
        projectId: "proj_trusted",
        routeKind: "fix",
        workType: "backend",
        title: "Fix rounding helper",
        goal: "Fix roundCents in src/math.ts.",
      });
      expect(started.pipeline?.quickLoopEligible).toBe(true);
      expect(spawnedRoles).toEqual(["code-worker"]);

      const coder = handoffRepo.listStageThreads(started.pipeline!.pipelineId)[0]!.threadId;
      expect(driver.submitStageResult(coder, complete(handoffRepo, coder, { status: "pass", summary: "Repaired." }))).toMatchObject({ ok: true });
      await driver.handleThreadIdle({
        threadId: "thr_direct_1",
        lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Fixed roundCents.\nHANDOFF_BLOCKERS: []",
      });

      const status = driver.getStatus({ runId: "run_v170_direct_quick_loop" });
      expect(status.pipeline?.status).toBe("completed");
      expect(status.pipeline?.stage).toBe("done");
      // Strictly 1 LLM thread total: no critics and no merge judge spawned!
      expect(spawnedRoles).toEqual(["code-worker"]);
    } finally {
      db.close();
    }
  });

  it("stops running pipelines and removes their working copies when parent thread is deleted and parses Stage-0 files for FileLink", async () => {
    const db = new Database(":memory:");
    for (const sql of [
      ...HANDOFF_MIGRATION_STATEMENTS,
      ...HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
      ...HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
      ...HANDOFF_V160_MIGRATION_STATEMENTS,
    ]) {
      db.exec(sql);
    }
    try {
      const bb = createTestBb(db);
      const handoffRepo = createHandoffSqliteRepo(bb);
      const cleanedIds: string[] = [];
      const agentState = "idle";
      const driver = createHandoffDriverService({
        handoffRepo,
        releaseRunWorkspace: async (pipeline) => {
          cleanedIds.push(pipeline.pipelineId);
        },
        executionPoolService: {
          spawnRoleThread: vi.fn(async () => ({
            ok: true,
            role: "code-worker" as const,
            threadId: "thr_child_cleanup",
            reused: false,
            policyEnforcement: "stock-advisory" as const,
            via: "stock-sqlite-key" as const,
          })),
        },
        coreBridgeService: {
          notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
          publishRealtime: vi.fn(),
          inspectThreadCompletion: async ({ threadId }: { threadId: string }) => ({ threadId, state: agentState, output: null, error: null }),
        } as never,
      });

      const started = await driver.startPipeline({
        runId: "run_v170_delete_cleanup",
        projectId: "proj_del",
        parentThreadId: "thr_parent_to_delete",
        routeKind: "fix",
        workType: "backend",
        title: "Temp fix",
        goal: "Edit src/a.ts.",
      });
      expect(started.pipeline?.status).toBe("running");

      const res = await driver.handleParentThreadDeleted({ threadId: "thr_parent_to_delete" });
      expect(res.cleanedPipelines).toBe(1);
      expect(cleanedIds).toEqual([started.pipeline!.pipelineId]);
      expect(driver.getStatus({ runId: "run_v170_delete_cleanup" }).pipeline?.status).toBe("failed");

      const stage0Rec: HandoffStageThreadRecord = {
        stageThreadId: "st_s0",
        pipelineId: "hp_1",
        stage: "stage0_verify",
        stageKey: "stage0_verify:r0",
        threadId: "host-stage0",
        role: "host",
        modelRole: "stage0-zero-llm",
        providerId: null,
        model: null,
        waveIndex: 0,
        nodeId: null,
        status: "completed",
        verdict: "pass",
        mergeLane: null,
        summary: [
          "Stage-0 Zero-Leak host check passed.",
          "Changed files manifest: 3 files (+14/-2).",
          "  - src/a.ts (+10/-2)",
          "  - src/b.tsx (untracked)",
          "  - assets/logo.png (binary)",
        ].join("\n"),
        blockers: [],
        waveTasks: [],
        error: null,
        createdAt: 1,
        updatedAt: 2,
        completedAt: 2,
      };
      expect(extractStage0ChangedFiles([stage0Rec], 5)).toEqual([
        "src/a.ts",
        "src/b.tsx",
        "assets/logo.png",
      ]);
    } finally {
      db.close();
    }
  });
});
