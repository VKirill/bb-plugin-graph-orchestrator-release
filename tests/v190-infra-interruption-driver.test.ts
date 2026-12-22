import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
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
const HOST_INTERRUPT_ERROR = "Thread interrupted because the host daemon disconnected";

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

interface InfraHarness {
  db: Database.Database;
  handoffRepo: HandoffSqliteRepo;
  driver: HandoffDriverService;
  spawns: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  setHostConnected(value: boolean): void;
  advanceMs(value: number): void;
  close(): void;
}

function createHarness(options?: {
  stage0Results?: Array<{ ok: boolean; summary?: string; error?: string }>;
  stage0InfrastructureWaitUntilHostConnected?: boolean;
  throwOnSpawnAttempts?: readonly number[];
  stockHostProbe?: boolean;
}): InfraHarness {
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  let now = TEST_NOW_MS;
  let hostConnected = false;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => now });
  const spawns: Array<Record<string, unknown>> = [];
  const notices: Array<Record<string, unknown>> = [];
  let stage0Call = 0;
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        const attempt = spawns.length + 1;
        const threadId = "thr_infra_spawn_" + String(attempt);
        spawns.push({ ...params, threadId });
        if (options?.throwOnSpawnAttempts?.includes(attempt) === true) {
          throw new Error("invented keyed spawn failure after BB thread creation");
        }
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
    isHostConnected: () => options?.stockHostProbe ? null : hostConnected,
    probeHost: async hostId => {
      if (!hostConnected || hostId !== "host-invented") throw new Error("host offline");
    },
    runStage0Check: async () => {
      stage0Call += 1;
      if (options?.stage0InfrastructureWaitUntilHostConnected === true && !hostConnected) {
        return {
          ok: false,
          error: "stage0_infrastructure_wait: workspace for environment env-invented could not be resolved",
          summary: "STAGE0 cwd=unknown commit=unknown source=infrastructure-wait",
        };
      }
      const planned = options?.stage0Results?.[Math.min(stage0Call - 1, (options.stage0Results.length) - 1)];
      return planned ?? { ok: true, summary: "STAGE0 cwd=/invented commit=abc source=environment-worktree\nSTAGE0 check=test cmd=npm test exit=0 durationMs=10" };
    },
    nowFn: () => now,
  });
  return {
    db,
    handoffRepo,
    driver,
    spawns,
    notices,
    setHostConnected(value: boolean) {
      hostConnected = value;
    },
    advanceMs(value: number) {
      now += value;
    },
    close() {
      db.close();
    },
  };
}

function seedPipeline(
  harness: InfraHarness,
  runId: string,
  stage: HandoffPipelineRecord["stage"],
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
    title: "Invented infrastructure interruption run",
    goal: "Verify infrastructure interruption handling with invented evidence.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage,
    waveTasks: [{
      nodeId: "invented-task",
      title: "Invented task",
      prompt: "Implement the invented task.",
      waveIndex: 0,
      ownsPaths: ["src/invented.ts"],
      dependsOn: [],
      workType: "backend",
    }],
  });
}

function seedInterruptedWaveWorker(harness: InfraHarness, pipeline: HandoffPipelineRecord): string {
  const threadId = "thr_interrupted_wave_worker";
  harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "wave_exec",
    stageKey: "wave_exec:w0:invented-task",
    threadId,
    role: "code-worker",
    modelRole: "code-worker",
    providerId: "invented-provider",
    model: "invented-model",
    waveIndex: 0,
    nodeId: "invented-task",
  });
  return threadId;
}

describe("v1.9.0 infrastructure interruption driver handling", () => {
  it("retains a disconnect during pause and checks connectivity on resume", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, "run_invented_paused", "wave_exec");
      const threadId = seedInterruptedWaveWorker(harness, pipeline);
      await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "pause" });
      await harness.driver.handleThreadFailed({ threadId, error: HOST_INTERRUPT_ERROR });
      expect(harness.spawns).toHaveLength(0);
      await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "resume" });
      expect(harness.spawns).toHaveLength(0);
      harness.setHostConnected(true);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]?.nodeId).toBe("invented-task");
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.fixRound).toBe(0);
    } finally {
      harness.close();
    }
  });

  it.each([false, true])("waits offline and restarts the same wave key with a continuation prompt (stock probe %s)", async stockHostProbe => {
    const harness = createHarness({ stockHostProbe });
    try {
      const pipeline = seedPipeline(harness, "run_invented_infra_reconnect", "wave_exec");
      const interruptedThreadId = seedInterruptedWaveWorker(harness, pipeline);

      await harness.driver.handleThreadFailed({
        threadId: interruptedThreadId,
        error: HOST_INTERRUPT_ERROR,
      });

      const waiting = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(waiting?.status).toBe("running");
      expect(waiting?.closingRound ?? 0).toBe(0);
      expect(waiting?.fixRound).toBe(0);
      expect(waiting?.infrastructureWaits?.["wave_exec:w0:invented-task"]).toMatchObject({
        stage: "wave_exec",
        kind: "host_daemon_disconnected",
      });
      expect(harness.spawns).toHaveLength(0);

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(0);

      harness.setHostConnected(true);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]).toMatchObject({
        nodeId: "invented-task",
      });
      expect(String(harness.spawns[0]?.title)).toContain("infrastructure retry");
      expect(String(harness.spawns[0]?.prompt)).toContain("was cut off by infrastructure");
      expect(String(harness.spawns[0]?.prompt)).toContain("partial edits are already in the tree");
      expect(String(harness.spawns[0]?.prompt)).toContain("instead of restarting or reverting them");

      const rows = harness.handoffRepo.listStageThreads(pipeline.pipelineId);
      expect(rows.filter(row => row.stageKey === "wave_exec:w0:invented-task")).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        stageKey: "wave_exec:w0:invented-task",
        status: "running",
        threadId: "thr_infra_spawn_1",
      });
      const reconnected = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(reconnected?.infrastructureWaits ?? {}).toEqual({});
      expect(reconnected?.fixRound).toBe(0);
      expect(reconnected?.closingRound ?? 0).toBe(0);
    } finally {
      harness.close();
    }
  });

  it("preserves the original Stage-0 infrastructure wait start time across retries", async () => {
    const harness = createHarness({ stage0InfrastructureWaitUntilHostConnected: true });
    try {
      const pipeline = seedPipeline(harness, "run_invented_stage0_wait_timeout", "stage0_verify");

      await harness.driver.reconcileRunningPipelines();
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.infrastructureWaits?.["stage0_verify:r0"]).toBeDefined();

      harness.advanceMs(60 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");

      harness.advanceMs(23 * 60 * 60_000 + 1);
      await harness.driver.reconcileRunningPipelines();
      const terminal = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(terminal?.status).toBe("awaiting_human");
      expect(terminal?.humanStopReason).toBe("infrastructure_offline");
    } finally {
      harness.close();
    }
  });

  it("keeps an online infrastructure interruption out of ordinary fixer recovery when its first replacement spawn throws", async () => {
    const harness = createHarness({ throwOnSpawnAttempts: [1] });
    try {
      const pipeline = seedPipeline(harness, "run_invented_online_infra_spawn_throw", "wave_exec");
      const interruptedThreadId = seedInterruptedWaveWorker(harness, pipeline);
      harness.setHostConnected(true);

      await harness.driver.handleThreadFailed({
        threadId: interruptedThreadId,
        error: HOST_INTERRUPT_ERROR,
      }).catch(() => undefined);
      expect(harness.spawns).toHaveLength(1);
      const waiting = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(waiting?.infrastructureWaits?.["wave_exec:w0:invented-task"]).toBeDefined();
      expect(waiting?.fixRound).toBe(0);
      expect(waiting?.closingRound ?? 0).toBe(0);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId).some(row => row.stage === "fixer")).toBe(false);

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.spawns[1]?.threadKey).toBe(harness.spawns[0]?.threadKey);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId)[0]).toMatchObject({
        stageKey: "wave_exec:w0:invented-task",
        status: "running",
      });
    } finally {
      harness.close();
    }
  });

  it("keeps the infrastructure wait and round budget when the replacement spawn throws", async () => {
    const harness = createHarness({ throwOnSpawnAttempts: [1] });
    try {
      const pipeline = seedPipeline(harness, "run_invented_infra_spawn_throw", "wave_exec");
      const interruptedThreadId = seedInterruptedWaveWorker(harness, pipeline);
      await harness.driver.handleThreadFailed({
        threadId: interruptedThreadId,
        error: HOST_INTERRUPT_ERROR,
      });
      harness.setHostConnected(true);

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      const waiting = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(waiting?.infrastructureWaits?.["wave_exec:w0:invented-task"]).toBeDefined();
      expect(waiting?.fixRound).toBe(0);
      expect(waiting?.closingRound ?? 0).toBe(0);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId).some(row => row.stage === "fixer")).toBe(false);

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(2);
      expect(harness.spawns[1]?.threadKey).toBe(harness.spawns[0]?.threadKey);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId)[0]).toMatchObject({
        stageKey: "wave_exec:w0:invented-task",
        status: "running",
      });
    } finally {
      harness.close();
    }
  });

  it("bounds repeated infrastructure replacement spawn failures with a stored reason and parent notice", async () => {
    const harness = createHarness({ throwOnSpawnAttempts: [1, 2, 3] });
    try {
      const pipeline = seedPipeline(harness, "run_invented_infra_spawn_exhausted", "wave_exec");
      const interruptedThreadId = seedInterruptedWaveWorker(harness, pipeline);
      await harness.driver.handleThreadFailed({
        threadId: interruptedThreadId,
        error: HOST_INTERRUPT_ERROR,
      });
      harness.setHostConnected(true);

      await harness.driver.reconcileRunningPipelines();
      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      harness.advanceMs(15 * 60_000);
      await harness.driver.reconcileRunningPipelines();

      const terminal = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(terminal?.status).toBe("failed");
      expect(terminal?.error).toContain("spawn_recovery_exhausted");
      expect(harness.notices.some(notice => notice.title === "Autonomous handoff failed")).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("stops as infrastructure_offline after twenty-four offline hours instead of failing the work", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, "run_invented_infra_timeout", "wave_exec");
      const interruptedThreadId = seedInterruptedWaveWorker(harness, pipeline);
      await harness.driver.handleThreadFailed({
        threadId: interruptedThreadId,
        error: HOST_INTERRUPT_ERROR,
      });

      harness.advanceMs(24 * 60 * 60_000 + 1);
      await harness.driver.reconcileRunningPipelines();

      const stopped = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(stopped).toMatchObject({
        status: "awaiting_human",
        humanStopReason: "infrastructure_offline",
      });
      expect(stopped?.stage).not.toBe("failed");
      expect(stopped?.error).toBeNull();
      expect(stopped?.infrastructureWaits).toEqual({});
      expect(harness.spawns).toHaveLength(0);
      expect(harness.notices.some(notice =>
        String(notice.title).includes("Execution host stayed offline") &&
        String(notice.body).includes("24 hours")
      )).toBe(true);
      harness.setHostConnected(true);
      await harness.driver.continuePipeline({ runId: pipeline.runId });
      await harness.driver.reconcileRunningPipelines();
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.status).toBe("running");
      expect(harness.spawns).toHaveLength(1);
    } finally {
      harness.close();
    }
  });

  it("treats a Stage-0 infrastructure-wait outcome as retryable host work rather than starting a fixer", async () => {
    const harness = createHarness({
      stage0InfrastructureWaitUntilHostConnected: true,
    });
    try {
      const pipeline = seedPipeline(harness, "run_invented_stage0_infra_wait", "stage0_verify");

      await harness.driver.reconcileRunningPipelines();
      const waiting = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(waiting?.status).toBe("running");
      expect(waiting?.infrastructureWaits?.["stage0_verify:r0"]).toMatchObject({
        stage: "stage0_verify",
        kind: "host_offline",
      });
      expect(harness.spawns.filter(spawn => spawn.role === "fixer")).toHaveLength(0);
      const initialRow = harness.handoffRepo.listStageThreads(pipeline.pipelineId)
        .find(row => row.stageKey === "stage0_verify:r0");
      expect(initialRow).toMatchObject({
        role: "host",
        status: "completed",
        verdict: "fail",
      });
      expect(initialRow?.error).toContain("stage0_infrastructure_wait");

      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(0);

      harness.setHostConnected(true);
      await harness.driver.reconcileRunningPipelines();
      const row = harness.handoffRepo.listStageThreads(pipeline.pipelineId)
        .find(record => record.stageKey === "stage0_verify:r0");
      expect(row).toMatchObject({
        status: "completed",
        verdict: "pass",
      });
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.infrastructureWaits ?? {}).toEqual({});
      expect(harness.spawns.length).toBeGreaterThan(0);
      expect(harness.spawns.some(spawn => spawn.role === "critic")).toBe(true);
    } finally {
      harness.close();
    }
  });
});
