import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord, HandoffStage } from "@/src/contracts/handoff-schemas";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createHandoffDriverService,
  createHandoffSqliteRepo,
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

interface SpawnRecoveryHarness {
  db: Database.Database;
  handoffRepo: HandoffSqliteRepo;
  driver: HandoffDriverService;
  spawns: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  advanceMs(value: number): void;
  close(): void;
}

function createHarness(options?: {
  spawnBehavior?: "ok" | "throw-once" | "always-throw";
}): SpawnRecoveryHarness {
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
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        const attempt = spawns.length + 1;
        const threadId = "thr_spawn_recovery_" + String(attempt);
        spawns.push({ ...params, threadId });
        if (
          options?.spawnBehavior === "always-throw" ||
          (options?.spawnBehavior === "throw-once" && attempt === 1)
        ) {
          throw new Error("invented BB SDK disconnect after keyed thread creation");
        }
        return {
          ok: true,
          threadId,
          reused: attempt > 1,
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
    runStage0Check: async () => ({ ok: true, summary: "STAGE0 invented exit=0" }),
    nowFn: () => now,
  });
  return {
    db,
    handoffRepo,
    driver,
    spawns,
    notices,
    advanceMs(value: number) {
      now += value;
    },
    close() {
      db.close();
    },
  };
}

function seedRunningPipeline(
  harness: SpawnRecoveryHarness,
  runId: string,
  stage: HandoffStage = "spec_architect",
): HandoffPipelineRecord {
  return harness.handoffRepo.createPipeline({
    runId,
    projectId: "proj-invented",
    environmentId: "env-invented",
    workspaceRoot: "/invented/workspace",
    hostId: "host-invented",
    parentThreadId: "thr_parent_invented",
    routeKind: "feature",
    workType: "backend",
    title: "Invented spawn recovery run",
    goal: "Verify spawn failure recovery with invented evidence.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage,
    waveTasks: [],
  });
}

describe("v1.9.0 running-pipeline spawn recovery", () => {
  it("recovers every page of the running snapshot", async () => {
    const harness = createHarness();
    try {
      for (let i = 0; i < 51; i++) seedRunningPipeline(harness, "run_invented_many_" + String(i));
      expect((await harness.driver.reconcileRunningPipelines()).checkedPipelines).toBe(51);
      expect(harness.spawns).toHaveLength(51);
    } finally {
      harness.close();
    }
  });

  it("reuses the judge retry key after the retry spawn throws", async () => {
    const harness = createHarness({ spawnBehavior: "throw-once" });
    try {
      const pipeline = seedRunningPipeline(harness, "run_invented_retry", "merge_judge");
      harness.handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId, stage: "merge_judge", stageKey: "merge_judge:r0",
        threadId: "thr_judge", role: "critic", modelRole: "merge-judge", providerId: null,
        model: null, nodeId: null, waveIndex: null,
      });
      await expect(harness.driver.handleThreadFailed({ threadId: "thr_judge", error: "provider failed" })).rejects.toThrow();
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.spawns[1]?.threadKey).toBe(harness.spawns[0]?.threadKey);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId)).toContainEqual(
        expect.objectContaining({ stageKey: "merge_judge:r0:retry1", status: "running" }),
      );
    } finally {
      harness.close();
    }
  });

  it("replans a running stage with no stage record and reuses the same keyed thread after a spawn-time throw", async () => {
    const harness = createHarness({ spawnBehavior: "throw-once" });
    try {
      const pipeline = seedRunningPipeline(harness, "run_invented_spawn_throw_once");

      const first = await harness.driver.reconcileRunningPipelines();
      expect(first.checkedPipelines).toBe(1);
      expect(harness.spawns).toHaveLength(1);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId)).toHaveLength(0);
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.spawns[1]?.threadKey).toBe(harness.spawns[0]?.threadKey);
      const rows = harness.handoffRepo.listStageThreads(pipeline.pipelineId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        stage: "spec_architect",
        status: "running",
        threadId: "thr_spawn_recovery_2",
      });
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");
    } finally {
      harness.close();
    }
  });

  it("keeps backoff when a host action advances the stage before the follow-up spawn throws", async () => {
    const harness = createHarness({ spawnBehavior: "throw-once" });
    try {
      const pipeline = seedRunningPipeline(harness, "run_invented_stage_transition_spawn_throw", "stage0_verify");

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      const afterFailure = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(afterFailure?.stage).toBe("review_fanout");
      expect(afterFailure?.status).toBe("running");
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId).some(row => row.status === "running")).toBe(false);

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns.length).toBeGreaterThan(1);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId).some(row =>
        row.stage === "review_fanout" && row.status === "running"
      )).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("uses bounded backoff and then fails with a stored reason and parent notice", async () => {
    const harness = createHarness({ spawnBehavior: "always-throw" });
    try {
      const pipeline = seedRunningPipeline(harness, "run_invented_spawn_recovery_exhausted");

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");

      harness.advanceMs(5 * 60_000 - 1);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);

      harness.advanceMs(1);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");

      harness.advanceMs(15 * 60_000 - 1);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);

      harness.advanceMs(1);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(3);

      const finished = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(finished).toMatchObject({
        stage: "failed",
        status: "failed",
      });
      expect(finished?.error).toContain("spawn_recovery_exhausted");
      expect(finished?.error).toContain("no running thread or pending host work");
      expect(harness.notices.some(notice =>
        notice.title === "Autonomous handoff failed" &&
        String(notice.body).includes("spawn_recovery_exhausted")
      )).toBe(true);
    } finally {
      harness.close();
    }
  });
});
