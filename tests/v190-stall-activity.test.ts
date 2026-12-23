import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import {
  createBbRuntimeRepo,
  type InspectThreadCompletionParams,
  type ThreadCompletionSnapshot,
} from "@/src/modules/core-bridge/server";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  type HandoffDriverService,
  type HandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";

const TEST_NOW_MS = 1_770_000_000_000;
const STALE_LIMIT_MS = 25 * 60_000;

const PASS_REPORT = [
  "Checks run: npx vitest run tests/invented-worker.test.ts (pass).",
  "HANDOFF_STATUS: pass",
  "HANDOFF_SUMMARY: Invented worker finished.",
  "HANDOFF_BLOCKERS: []",
].join("\n");

type FakeThreadStatus = "active" | "stopping" | "idle" | "error";

interface FakeThreadState {
  status: FakeThreadStatus;
  createdAt: number;
  events: Array<{ createdAt: number }>;
  output: string | null;
  stopCalls: number;
  stopBehavior: "confirm" | "stopping";
  eventsAvailable: boolean;
  operationLog: string[];
}

function makeSdkThread(state: FakeThreadState, threadId: string): Record<string, unknown> {
  return {
    id: threadId,
    archivedAt: null,
    deletedAt: null,
    createdAt: state.createdAt,
    status: state.status,
    runtime: {
      displayStatus: state.status,
      failure: state.status === "error" ? { message: "invented thread failure" } : null,
    },
  };
}

function createRuntimeInspection(state: FakeThreadState): {
  inspectThreadCompletion(params: InspectThreadCompletionParams): Promise<ThreadCompletionSnapshot>;
} {
  const threads = {
    get: async (args: { threadId: string }) => makeSdkThread(state, args.threadId),
    output: async () => ({ output: state.output }),
    ...(state.eventsAvailable
      ? {
          events: {
            list: async (args: { limit?: number | string }) => {
              const limit = typeof args.limit === "string" ? Number(args.limit) : args.limit ?? 100;
              return [...state.events]
                .sort((left, right) => right.createdAt - left.createdAt)
                .slice(0, limit)
                .map((event, index) => ({
                  id: "evt_invented_" + String(index),
                  threadId: "thr_invented",
                  seq: index + 1,
                  createdAt: event.createdAt,
                  type: "message",
                  scope: { kind: "thread" },
                  data: {},
                }));
            },
          },
        }
      : {}),
    stop: async (args: { threadId: string }) => {
      state.stopCalls += 1;
      state.operationLog.push("stop:" + args.threadId);
      if (state.stopBehavior === "confirm") {
        state.status = "idle";
        return { ok: true, progress: "complete", status: "idle" };
      }
      state.status = "stopping";
      return { ok: true, progress: "in-progress", status: "stopping" };
    },
  };
  const bb = { sdk: { threads } } as unknown as BbPluginApi;
  const repo = createBbRuntimeRepo(bb);
  return {
    inspectThreadCompletion: params => repo.inspectThreadCompletion(params),
  };
}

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

interface StallHarness {
  db: Database.Database;
  handoffRepo: HandoffSqliteRepo;
  driver: HandoffDriverService;
  state: FakeThreadState;
  spawnCount(): number;
  now(): number;
  advance(ms: number): void;
  close(): void;
}

function createStallHarness(options?: {
  stopBehavior?: "confirm" | "stopping";
  eventsAvailable?: boolean;
  resolveProjectContext?: (pipeline: HandoffPipelineRecord) => Promise<{ summary: string | null; structure: string | null; ownerRules: string | null }>;
}): StallHarness {
  let now = TEST_NOW_MS;
  let spawns = 0;
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = {
    storage: {
      database: () => db,
    },
  } as unknown as BbPluginApi;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => now });
  const state: FakeThreadState = {
    status: "active",
    createdAt: now,
    events: [{ createdAt: now }],
    output: null,
    stopCalls: 0,
    stopBehavior: options?.stopBehavior ?? "confirm",
    eventsAvailable: options?.eventsAvailable ?? true,
    operationLog: [],
  };
  const runtime = createRuntimeInspection(state);
  const driver = createHandoffDriverService({
    handoffRepo,
    staleThreadTimeoutMs: STALE_LIMIT_MS,
    nowFn: () => now,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        spawns += 1;
        const threadId = "thr_worker_" + String(spawns);
        state.operationLog.push("spawn:" + threadId);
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
      notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
      publishRealtime: vi.fn(),
      inspectThreadCompletion: params => runtime.inspectThreadCompletion(params),
    },
    runStage0Check: async () => ({ ok: true, summary: "invented Stage-0 pass" }),
    ...(options?.resolveProjectContext === undefined
      ? {}
      : { resolveProjectContext: options.resolveProjectContext }),
  });
  return {
    db,
    handoffRepo,
    driver,
    state,
    spawnCount: () => spawns,
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
    close() {
      db.close();
    },
  };
}

async function startWavePipeline(harness: StallHarness, runId: string): Promise<HandoffPipelineRecord> {
  const started = await harness.driver.startPipeline({
    runId,
    projectId: "proj-stall-invented",
    routeKind: "fix",
    workType: "backend",
    title: "Invented stall fix",
    goal: "Implement an invented backend change and verify it.",
    maxParallelWorkers: 1,
    pilotFirstRequired: false,
    waveTasks: [{
      nodeId: "stall-node",
      title: "Invented stall node",
      prompt: "Implement the invented node and report evidence.",
      waveIndex: 0,
      ownsPaths: ["src/invented.ts"],
      dependsOn: [],
    }],
  });
  if (started.pipeline === null) {
    throw new Error("invented pipeline did not start");
  }
  return started.pipeline;
}

function stageThreadsFor(harness: StallHarness, pipelineId: string): HandoffStageThreadRecord[] {
  return harness.handoffRepo.listStageThreads(pipelineId);
}

describe("v190 activity-based stall detection and safe retry", () => {
  it("leaves an active worker alone at 60 minutes when thread events keep moving", async () => {
    const harness = createStallHarness();
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-active-worker");
      expect(harness.spawnCount()).toBe(1);
      harness.advance(60 * 60_000);
      harness.state.events.push({ createdAt: harness.now() - 5 * 60_000 });

      const result = await harness.driver.reconcileRunningPipelines();

      expect(result.reconciledThreads).toBe(0);
      expect(harness.state.stopCalls).toBe(0);
      expect(harness.spawnCount()).toBe(1);
      const [worker] = stageThreadsFor(harness, pipeline.pipelineId);
      expect(worker.status).toBe("running");
    } finally {
      harness.close();
    }
  });

  it("does not stop when fresh thread activity is visible at the stop decision", async () => {
    const state: FakeThreadState = {
      status: "active",
      createdAt: TEST_NOW_MS,
      events: [{ createdAt: TEST_NOW_MS }],
      output: null,
      stopCalls: 0,
      stopBehavior: "confirm",
      eventsAvailable: true,
      operationLog: [],
    };
    const runtime = createRuntimeInspection(state);

    const snapshot = await runtime.inspectThreadCompletion({
      threadId: "thr_fresh_activity",
      stopIfActive: true,
      stopIfLastActivityAtOrBeforeMs: TEST_NOW_MS - 1_000,
    });

    expect(snapshot).toMatchObject({
      state: "running",
      stopAttempted: false,
      stopConfirmed: false,
    });
    expect(state.stopCalls).toBe(0);
    expect(state.status).toBe("active");
  });

  it("uses the 120 minute creation fallback when the runtime exposes no activity signal", async () => {
    const harness = createStallHarness({ eventsAvailable: false });
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-no-activity-signal");
      harness.advance(60 * 60_000);

      const result = await harness.driver.reconcileRunningPipelines();

      expect(result.reconciledThreads).toBe(0);
      expect(harness.state.stopCalls).toBe(0);
      expect(harness.spawnCount()).toBe(1);
      expect(stageThreadsFor(harness, pipeline.pipelineId)[0]?.status).toBe("running");
    } finally {
      harness.close();
    }
  });

  it("stops a silent worker before starting its retry", async () => {
    const harness = createStallHarness({ stopBehavior: "confirm" });
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-silent-worker");
      harness.advance(STALE_LIMIT_MS + 60_000);

      const result = await harness.driver.reconcileRunningPipelines();

      expect(result.reconciledThreads).toBe(1);
      expect(harness.state.stopCalls).toBe(1);
      expect(harness.spawnCount()).toBe(2);
      expect(harness.state.operationLog.indexOf("stop:thr_worker_1")).toBeGreaterThanOrEqual(0);
      expect(harness.state.operationLog.indexOf("stop:thr_worker_1")).toBeLessThan(
        harness.state.operationLog.indexOf("spawn:thr_worker_2"),
      );
      const rows = stageThreadsFor(harness, pipeline.pipelineId);
      const original = rows.find(row => row.stageKey === "wave_exec:w0:stall-node");
      const retry = rows.find(row => row.stageKey === "wave_exec:w0:stall-node:retry1");
      expect(original).toMatchObject({
        status: "failed",
      });
      expect(original?.error).toContain("stalled / timed out");
      expect(retry).toMatchObject({
        status: "running",
      });
    } finally {
      harness.close();
    }
  });

  it("does not spawn a second worker while stop confirmation keeps failing", async () => {
    const harness = createStallHarness({ stopBehavior: "stopping" });
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-unconfirmed-stop");
      harness.advance(STALE_LIMIT_MS + 60_000);

      const first = await harness.driver.reconcileRunningPipelines();
      const second = await harness.driver.reconcileRunningPipelines();

      expect(first.reconciledThreads).toBe(0);
      expect(second.reconciledThreads).toBe(0);
      expect(harness.state.stopCalls).toBe(2);
      expect(harness.spawnCount()).toBe(1);
      const rows = stageThreadsFor(harness, pipeline.pipelineId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        stageKey: "wave_exec:w0:stall-node",
        status: "running",
      });
    } finally {
      harness.close();
    }
  });

  it("accepts a late result while no retry thread has started", async () => {
    const harness = createStallHarness();
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-late-result");
      const original = stageThreadsFor(harness, pipeline.pipelineId)[0];
      harness.handoffRepo.completeStageThread({
        threadId: original.threadId,
        status: "failed",
        error: "stage thread stalled / timed out after 1500s",
      });

      await harness.driver.handleThreadIdle({
        threadId: original.threadId,
        lastAssistantText: PASS_REPORT,
      });

      const late = harness.handoffRepo.findStageThreadByThreadId(original.threadId);
      expect(late).toMatchObject({
        status: "completed",
        verdict: "pass",
      });
      expect(late?.summary).toContain("npx vitest run tests/invented-worker.test.ts");
      expect(
        stageThreadsFor(harness, pipeline.pipelineId).some(row => row.stageKey.includes(":retry")),
      ).toBe(false);
    } finally {
      harness.close();
    }
  });

  it("accepts a late result that arrives while retry planning is still waiting for project context", async () => {
    let holdProjectContext = false;
    let contextEntered!: () => void;
    let releaseContext!: () => void;
    const contextEnteredPromise = new Promise<void>((resolve) => {
      contextEntered = resolve;
    });
    const releaseContextPromise = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    const harness = createStallHarness({
      resolveProjectContext: async () => {
        if (holdProjectContext) {
          contextEntered();
          await releaseContextPromise;
        }
        return { summary: null, structure: null, ownerRules: null };
      },
    });
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-late-result-race");
      const original = stageThreadsFor(harness, pipeline.pipelineId)[0];
      holdProjectContext = true;

      const failurePromise = harness.driver.handleThreadFailed({
        threadId: original.threadId,
        error: "stage thread stalled / timed out after 1500s",
      });
      await contextEnteredPromise;
      expect(harness.handoffRepo.findStageThreadByThreadId(original.threadId)?.status).toBe("failed");
      expect(harness.spawnCount()).toBe(1);

      const idlePromise = harness.driver.handleThreadIdle({
        threadId: original.threadId,
        lastAssistantText: PASS_REPORT,
      });
      releaseContext();
      await Promise.all([failurePromise, idlePromise]);

      expect(harness.handoffRepo.findStageThreadByThreadId(original.threadId)).toMatchObject({
        status: "completed",
        verdict: "pass",
      });
      expect(
        stageThreadsFor(harness, pipeline.pipelineId).some(row => row.stageKey.includes(":retry")),
      ).toBe(false);
    } finally {
      releaseContext();
      harness.close();
    }
  });

  it("does not let a late result overwrite an already started retry", async () => {
    const harness = createStallHarness();
    try {
      const pipeline = await startWavePipeline(harness, "run-v190-late-after-retry");
      const original = stageThreadsFor(harness, pipeline.pipelineId)[0];
      harness.handoffRepo.completeStageThread({
        threadId: original.threadId,
        status: "failed",
        error: "stage thread stalled / timed out after 1500s",
      });
      harness.handoffRepo.insertStageThreadSync({
        pipelineId: pipeline.pipelineId,
        stage: "wave_exec",
        stageKey: original.stageKey + ":retry1",
        threadId: "thr_retry_already_started",
        role: "code-worker",
        modelRole: original.modelRole,
        waveIndex: original.waveIndex,
        nodeId: original.nodeId,
      });

      await harness.driver.handleThreadIdle({
        threadId: original.threadId,
        lastAssistantText: PASS_REPORT,
      });

      expect(harness.handoffRepo.findStageThreadByThreadId(original.threadId)).toMatchObject({
        status: "failed",
      });
    } finally {
      harness.close();
    }
  });
});
