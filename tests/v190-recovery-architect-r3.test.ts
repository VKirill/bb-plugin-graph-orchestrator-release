import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffWaveTaskInput,
} from "@/src/contracts/handoff-schemas";
import type { RunZeroLeakWorkerHostOutput } from "@/src/contracts/execution-schemas";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS,
  HANDOFF_RESEARCH_FANOUT_MIGRATION_STATEMENTS,
  HANDOFF_TWO_TIER_MIGRATION_STATEMENTS,
  HANDOFF_V160_MIGRATION_STATEMENTS,
  createGitDeliveryService,
  createHandoffDriverService,
  createHandoffSqliteRepo,
  type HandoffDriverService,
  type HandoffSqliteRepo,
  type PreparedRunWorkspace,
} from "@/src/modules/execution-pool/server";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { runZeroLeakWorkerOnHost } from "@/src/modules/execution-pool/server/host";
import {
  diffCheckLocationLines,
  runStage0DeterministicChecks,
  type Stage0RunCommandInput,
} from "@/src/modules/execution-pool";
import { probeBbHostConnected } from "@/server";

const TEST_NOW_MS = 1_780_000_000_000;
const INVENTED_SECRET = "sk-" + "inventedSecretValue0123456789abcdefABCDEF";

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

interface SpawnRecord {
  threadKey: string;
  title: string;
  prompt: string;
  nodeId?: string;
  environmentId?: string;
  threadId: string;
}

interface Harness {
  db: Database.Database;
  handoffRepo: HandoffSqliteRepo;
  driver: HandoffDriverService;
  spawns: SpawnRecord[];
  stage0Calls: string[];
  /** Number of upcoming spawn attempts that throw after BB already created the keyed thread. */
  failNextSpawns(count: number): void;
  advanceMs(value: number): void;
  close(): void;
}

function createHarness(options?: {
  stage0Results?: Array<{ ok: boolean; summary?: string; error?: string; blockers?: string[] }>;
  isHostConnected?: (input: { hostId: string | null }) => boolean | null;
  parentWorkspace?: boolean;
  resolveEnvironmentHostId?: string | null;
  notifyDelivered?: (threadId: string) => boolean;
  prepareRunWorkspace?: () => Promise<PreparedRunWorkspace>;
}): Harness {
  const db = new Database(":memory:");
  migrateHandoffSchema(db);
  const bb = { storage: { database: () => db } } as unknown as BbPluginApi;
  let now = TEST_NOW_MS;
  let pendingFailures = 0;
  const handoffRepo = createHandoffSqliteRepo(bb, { nowFn: () => now });
  const spawns: SpawnRecord[] = [];
  const stage0Calls: string[] = [];
  const keyToThread = new Map<string, string>();
  const stage0Queue = [...(options?.stage0Results ?? [])];
  const driver = createHandoffDriverService({
    handoffRepo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async (params) => {
        const existing = keyToThread.get(params.threadKey);
        const threadId = existing ?? "thr_r3_" + String(keyToThread.size + 1);
        keyToThread.set(params.threadKey, threadId);
        spawns.push({
          threadKey: params.threadKey,
          title: params.title,
          prompt: params.prompt,
          ...(params.nodeId === undefined ? {} : { nodeId: params.nodeId }),
          ...(params.environmentId === undefined ? {} : { environmentId: params.environmentId }),
          threadId,
        });
        if (pendingFailures > 0) {
          pendingFailures -= 1;
          throw new Error("invented SDK disconnect after keyed thread creation");
        }
        return {
          ok: true,
          threadId,
          reused: existing !== undefined,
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
      notifyThread: vi.fn(async (params: { threadId: string }) => ({
        delivered: options?.notifyDelivered?.(params.threadId) ?? true,
        via: "vk-system-notice" as const,
      })),
      publishRealtime: vi.fn(),
      ...(options?.parentWorkspace ? {
        resolveThreadWorkspace: async () => ({
          projectId: "proj-invented", environmentId: "env-parent", hostId: "host-parent", workspacePath: "/parent",
        }),
      } : {}),
      ...(options?.resolveEnvironmentHostId === undefined
        ? {}
        : {
            resolveEnvironmentWorkspace: vi.fn(async (input: { environmentId: string }) => ({
              environmentId: input.environmentId,
              projectId: null,
              workspacePath: options.parentWorkspace ? "/target" : null,
              hostId: options.resolveEnvironmentHostId ?? null,
            })),
          }),
    } as never,
    runStage0Check: async ({ stageKey }) => {
      stage0Calls.push(stageKey);
      return stage0Queue.shift() ?? { ok: true, summary: "STAGE0 invented exit=0" };
    },
    ...(options?.isHostConnected === undefined
      ? {}
      : { isHostConnected: (input: { hostId: string | null }) => options.isHostConnected!(input) }),
    ...(options?.prepareRunWorkspace === undefined ? {} : { prepareRunWorkspace: options.prepareRunWorkspace }),
    nowFn: () => now,
    getSettings: () => ({ slopFreeZones: [], parentChatNotifications: "off" }),
  });
  return {
    db,
    handoffRepo,
    driver,
    spawns,
    stage0Calls,
    failNextSpawns(count: number) {
      pendingFailures = count;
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
  harness: Harness,
  input: {
    runId: string;
    stage: HandoffStage;
    hostId?: string | null;
    parentThreadId?: string | null;
    waveTasks?: HandoffWaveTaskInput[];
    maxParallelWorkers?: number;
  },
): HandoffPipelineRecord {
  return harness.handoffRepo.createPipeline({
    runId: input.runId,
    projectId: "proj-invented",
    environmentId: "env-invented",
    workspaceRoot: "/invented/workspace",
    hostId: input.hostId === undefined ? "host-invented" : input.hostId,
    parentThreadId: input.parentThreadId === undefined ? "thr_parent_invented" : input.parentThreadId,
    routeKind: "feature",
    workType: "backend",
    title: "Invented recovery run",
    goal: "Exercise recovery paths with invented evidence.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: input.maxParallelWorkers ?? 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: input.stage,
    waveTasks: input.waveTasks ?? [],
  });
}

function insertRunning(
  harness: Harness,
  pipeline: HandoffPipelineRecord,
  input: { stage: HandoffStage; stageKey: string; threadId: string; role?: string; modelRole?: string; nodeId?: string | null; waveIndex?: number | null },
): void {
  harness.handoffRepo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: input.stage,
    stageKey: input.stageKey,
    threadId: input.threadId,
    role: input.role ?? "code-worker",
    modelRole: input.modelRole ?? input.stage,
    providerId: null,
    model: null,
    waveIndex: input.waveIndex ?? null,
    nodeId: input.nodeId ?? null,
  });
}

function report(status: "pass" | "fail" | "blocked", blockers: string[] = []): string {
  return [
    "Invented report.",
    "HANDOFF_STATUS: " + status,
    "HANDOFF_SUMMARY: invented " + status + " summary",
    "HANDOFF_BLOCKERS: " + JSON.stringify(blockers),
  ].join("\n");
}

const TWO_NODE_WAVE: HandoffWaveTaskInput[] = [
  {
    nodeId: "node-a",
    title: "Invented node A",
    prompt: "Implement invented slice A.",
    waveIndex: 0,
    ownsPaths: ["src/a.ts"],
    dependsOn: [],
  },
  {
    nodeId: "node-b",
    title: "Invented node B",
    prompt: "Implement invented slice B.",
    waveIndex: 0,
    ownsPaths: ["src/b.ts"],
    dependsOn: [],
  },
];

describe("v1.9.0 recovery architect r3: journaled spawn intents", () => {
  it.each(["owner", "offline", "replay failure"])("protects a partial wave on %s", async kind => {
    const harness = createHarness({ isHostConnected: () => false });
    try {
      const pipeline = seedPipeline(harness, { runId: "run_partial", stage: "wave_exec", waveTasks: TWO_NODE_WAVE });
      for (const task of TWO_NODE_WAVE) {
        insertRunning(harness, pipeline, {
          stage: "wave_exec", stageKey: "wave_exec:w0:" + task.nodeId,
          threadId: "thr_" + task.nodeId, nodeId: task.nodeId, waveIndex: 0,
        });
      }
      harness.failNextSpawns(kind === "replay failure" ? 2 : 1);
      await expect(harness.driver.handleThreadFailed({ threadId: "thr_node-a", error: "429 rate limit" })).rejects.toThrow();
      if (kind === "offline") {
        await harness.driver.handleThreadFailed({ threadId: "thr_node-b", error: "host offline" });
      } else {
        await harness.driver.handleThreadIdle({
          threadId: "thr_node-b", lastAssistantText: kind === "owner" ? report("blocked", ["Owner must solve CAPTCHA"]) : report("pass"),
        });
      }
      const latest = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(latest?.closingRound ?? 0).toBe(0);
      if (kind === "replay failure") {
        expect(harness.handoffRepo.listPendingSpawns(pipeline.pipelineId)).toHaveLength(1);
        await harness.driver.reconcileRunningPipelines();
        expect(harness.spawns).toHaveLength(2);
        harness.advanceMs(5 * 60_000);
        await harness.driver.reconcileRunningPipelines();
        expect(harness.spawns).toHaveLength(3);
        expect(new Set(harness.spawns.map(row => row.threadKey)).size).toBe(1);
      } else {
        expect(harness.spawns).toHaveLength(1);
        if (kind === "owner") expect(latest?.humanStopReason).toBe("owner_input");
        else expect(latest?.infrastructureWaits?.["wave_exec:w0:node-b"]).toBeDefined();
      }
    } finally {
      harness.close();
    }
  });

  it("binds the explicit environment instead of the parent checkout", async () => {
    const harness = createHarness({ parentWorkspace: true, resolveEnvironmentHostId: "host-target" });
    try {
      const started = await harness.driver.startPipeline({
        runId: "run_target", projectId: "proj-invented", routeKind: "fix", parentThreadId: "thr_parent",
        environmentId: "env-target", title: "Target binding", goal: "Fix an invented defect.", waveTasks: [TWO_NODE_WAVE[0]!],
      });
      expect(started.pipeline).toMatchObject({ hostId: "host-target", workspaceRoot: "/target" });
    } finally {
      harness.close();
    }
  });

  it("replays spec_architect:r1 after a plan critic failure when its spawn throws, instead of reusing round 0", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_plan_revision", stage: "plan_critic" });
      insertRunning(harness, pipeline, { stage: "spec_architect", stageKey: "spec_architect", threadId: "thr_arch0", role: "pm-readonly" });
      harness.handoffRepo.completeStageThread({
        threadId: "thr_arch0", status: "completed", verdict: "pass", summary: "plan v0", blockers: [], error: null,
      });
      insertRunning(harness, pipeline, { stage: "plan_critic", stageKey: "plan_critic", threadId: "thr_critic0", role: "critic", modelRole: "plan-critic" });
      harness.failNextSpawns(1);
      await expect(harness.driver.handleThreadIdle({
        threadId: "thr_critic0",
        lastAssistantText: report("fail", ["invented plan gap: missing rollback step"]),
      })).rejects.toThrow();
      const failedSpawnKey = harness.spawns[0]?.threadKey;
      expect(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.stage).toBe("spec_architect");

      await harness.driver.reconcileRunningPipelines();

      const rows = harness.handoffRepo.listStageThreads(pipeline.pipelineId);
      expect(rows.map((row) => row.stageKey)).toContain("spec_architect:r1");
      expect(rows.filter((row) => row.status === "running").map((row) => row.stageKey)).toEqual(["spec_architect:r1"]);
      expect(harness.spawns).toHaveLength(2);
      expect(harness.spawns[1]?.threadKey).toBe(failedSpawnKey);
      expect(harness.spawns[1]?.prompt).toContain("missing rollback step");
    } finally {
      harness.close();
    }
  });

  it("replays the spec_architect transient retry instead of failing the run on the old failed record", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_arch_retry", stage: "spec_architect" });
      insertRunning(harness, pipeline, { stage: "spec_architect", stageKey: "spec_architect", threadId: "thr_arch_fail", role: "pm-readonly" });
      harness.failNextSpawns(1);
      await expect(harness.driver.handleThreadFailed({
        threadId: "thr_arch_fail",
        error: "provider returned 429 too many requests",
      })).rejects.toThrow();

      await harness.driver.reconcileRunningPipelines();

      const latest = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(latest?.status).toBe("running");
      expect(latest?.error).toBeNull();
      const running = harness.handoffRepo.listStageThreads(pipeline.pipelineId).filter((row) => row.status === "running");
      expect(running.map((row) => row.stageKey)).toEqual(["spec_architect:retry1"]);
      expect(harness.spawns[1]?.threadKey).toBe(harness.spawns[0]?.threadKey);
    } finally {
      harness.close();
    }
  });

  it("replays a wave worker transient retry with its own key while a sibling runs, spending no closing round", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_wave_retry", stage: "wave_exec", waveTasks: TWO_NODE_WAVE });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-a", threadId: "thr_node_a", nodeId: "node-a", waveIndex: 0 });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-b", threadId: "thr_node_b", nodeId: "node-b", waveIndex: 0 });
      harness.failNextSpawns(1);
      await expect(harness.driver.handleThreadFailed({
        threadId: "thr_node_a",
        error: "upstream 429 rate limit",
      })).rejects.toThrow();
      const retryKey = harness.spawns[0]?.threadKey;

      await harness.driver.reconcileRunningPipelines();

      const latest = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(latest?.closingRound ?? 0).toBe(0);
      expect(latest?.stage).toBe("wave_exec");
      const running = harness.handoffRepo.listStageThreads(pipeline.pipelineId).filter((row) => row.status === "running");
      expect(running.map((row) => row.stageKey).sort()).toEqual(["wave_exec:w0:node-a:retry1", "wave_exec:w0:node-b"]);
      expect(new Set(harness.spawns.map((spawn) => spawn.threadKey))).toEqual(new Set([retryKey]));
    } finally {
      harness.close();
    }
  });

  it("replays a pending retry before planning a sibling's completion event", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_wave_event", stage: "wave_exec", waveTasks: TWO_NODE_WAVE });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-a", threadId: "thr_node_a", nodeId: "node-a", waveIndex: 0 });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-b", threadId: "thr_node_b", nodeId: "node-b", waveIndex: 0 });
      harness.failNextSpawns(1);
      await expect(harness.driver.handleThreadFailed({ threadId: "thr_node_a", error: "503 service unavailable" })).rejects.toThrow();

      await harness.driver.handleThreadIdle({ threadId: "thr_node_b", lastAssistantText: report("pass") });

      const latest = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(latest?.closingRound ?? 0).toBe(0);
      expect(latest?.stage).toBe("wave_exec");
      const running = harness.handoffRepo.listStageThreads(pipeline.pipelineId).filter((row) => row.status === "running");
      expect(running.map((row) => row.stageKey)).toEqual(["wave_exec:w0:node-a:retry1"]);
    } finally {
      harness.close();
    }
  });
});

describe("v1.9.0 recovery architect r3: infrastructure waits", () => {
  it("does not restore a Stage-0 wait whose rerun passed when the follow-up critic spawn throws", async () => {
    const harness = createHarness({
      stage0Results: [
        { ok: false, error: "stage0_infrastructure_wait: invented environment workspace not resolved yet" },
        { ok: true, summary: "STAGE0 invented exit=0" },
      ],
    });
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_stage0_wait", stage: "stage0_verify" });
      await harness.driver.reconcileRunningPipelines();
      expect(harness.stage0Calls).toHaveLength(1);
      expect(Object.keys(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.infrastructureWaits ?? {})).toHaveLength(1);

      harness.failNextSpawns(1);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.stage0Calls).toHaveLength(2);
      const afterPass = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(afterPass?.stage).toBe("review_fanout");
      expect(afterPass?.infrastructureWaits ?? {}).toEqual({});

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.stage0Calls).toHaveLength(2);
      const running = harness.handoffRepo.listStageThreads(pipeline.pipelineId).filter((row) => row.status === "running");
      expect(running.length).toBeGreaterThan(0);
      expect(running.every((row) => row.stage === "review_fanout")).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("checks the run's own environment host, not any connected host, when the run has no hostId", async () => {
    const probedHostIds: Array<string | null> = [];
    const harness = createHarness({
      resolveEnvironmentHostId: "host-target-invented",
      isHostConnected: ({ hostId }) => {
        probedHostIds.push(hostId);
        return hostId === "host-target-invented" ? false : hostId === null ? true : null;
      },
    });
    try {
      const pipeline = seedPipeline(harness, {
        runId: "run_r3_env_host",
        stage: "spec_architect",
        hostId: null,
        parentThreadId: null,
      });
      insertRunning(harness, pipeline, { stage: "spec_architect", stageKey: "spec_architect", threadId: "thr_arch_cut", role: "pm-readonly" });
      await harness.driver.handleThreadFailed({
        threadId: "thr_arch_cut",
        error: "Thread interrupted because the host daemon disconnected",
      });
      expect(probedHostIds).toContain("host-target-invented");
      expect(probedHostIds).not.toContain(null);
      expect(harness.spawns).toHaveLength(0);
      expect(Object.keys(harness.handoffRepo.getPipelineById(pipeline.pipelineId)?.infrastructureWaits ?? {})).toEqual(["spec_architect"]);
    } finally {
      harness.close();
    }
  });

  it("never reports a host as connected from another host's status", async () => {
    const bb = {
      sdk: {
        hosts: {
          list: async () => [{ id: "host-other-invented", status: "connected" }],
        },
      },
    } as unknown as Parameters<typeof probeBbHostConnected>[0];
    await expect(probeBbHostConnected(bb, { hostId: null })).resolves.toBeNull();
    await expect(probeBbHostConnected(bb, { hostId: "host-target-invented" })).resolves.toBe(false);
  });

  it("gives an interrupted closing fixer's replacement the round's open items", async () => {
    const harness = createHarness({ isHostConnected: () => true });
    try {
      const pipeline = seedPipeline(harness, { runId: "run_r3_closing_items", stage: "fixer" });
      harness.handoffRepo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        closingRound: 1,
        closingHistory: [{ round: 1, openItems: ["invented item: commit the validated migration file"], originStage: "merge_judge" }],
      });
      insertRunning(harness, pipeline, { stage: "fixer", stageKey: "fixer:c1", threadId: "thr_closing_fixer", modelRole: "fixer" });
      await harness.driver.handleThreadFailed({
        threadId: "thr_closing_fixer",
        error: "Thread interrupted because the host daemon disconnected",
      });
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]?.prompt).toContain("invented item: commit the validated migration file");
      expect(harness.spawns[0]?.prompt).toContain("cut off by infrastructure");
    } finally {
      harness.close();
    }
  });

  it("keeps the wave origin when continue follows a 24 h timeout of a wave-node fixer", async () => {
    const harness = createHarness({ isHostConnected: () => false, notifyDelivered: () => false });
    try {
      const pipeline = seedPipeline(harness, {
        runId: "run_r3_continue_origin",
        stage: "fixer",
        waveTasks: [
          ...TWO_NODE_WAVE,
          {
            nodeId: "node-c",
            title: "Invented dependent node C",
            prompt: "Implement invented slice C on top of A.",
            waveIndex: 1,
            ownsPaths: ["src/c.ts"],
            dependsOn: ["node-a"],
          },
        ],
      });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-a", threadId: "thr_wave_a", nodeId: "node-a", waveIndex: 0 });
      harness.handoffRepo.completeStageThread({
        threadId: "thr_wave_a", status: "completed", verdict: "fail", summary: "a failed", blockers: ["invented: node A test fails"], error: null,
      });
      insertRunning(harness, pipeline, { stage: "wave_exec", stageKey: "wave_exec:w0:node-b", threadId: "thr_wave_b", nodeId: "node-b", waveIndex: 0 });
      harness.handoffRepo.completeStageThread({
        threadId: "thr_wave_b", status: "completed", verdict: "pass", summary: "b ok", blockers: [], error: null,
      });
      harness.handoffRepo.updatePipelineState({ pipelineId: pipeline.pipelineId, fixRound: 1 });
      insertRunning(harness, pipeline, { stage: "fixer", stageKey: "fixer:r1", threadId: "thr_node_fixer", nodeId: "node-a", waveIndex: 0, modelRole: "fixer" });
      await harness.driver.handleThreadFailed({
        threadId: "thr_node_fixer",
        error: "Thread interrupted because the host daemon disconnected",
      });
      harness.advanceMs(24 * 60 * 60_000 + 1);
      await harness.driver.reconcileRunningPipelines();
      const stopped = harness.handoffRepo.getPipelineById(pipeline.pipelineId);
      expect(stopped?.status).toBe("awaiting_human");
      expect(stopped?.humanStopReason).toBe("infrastructure_offline");

      expect(harness.handoffRepo.listUndeliveredNoticeOutbox({ limit: 10 })).toEqual([
        expect.objectContaining({ title: "Execution host stayed offline for 24 hours" }),
      ]);
      expect(await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "advance" }))
        .toMatchObject({ ok: false, reasonCode: "advance_not_available" });

      const continued = await harness.driver.continuePipeline({ runId: "run_r3_continue_origin" });
      expect(continued.ok).toBe(true);
      // The repair stays with its wave node, so the dependent task still starts after it.
      expect(continued.pipeline).toMatchObject({ stage: "fixer", status: "running", fixRound: 2, closingRound: 0 });
      expect(continued.pipeline?.closingHistory ?? []).toEqual([]);
      expect(harness.handoffRepo.listStageThreads(pipeline.pipelineId).find((record) => record.stageKey === "fixer:r2"))
        .toMatchObject({ status: "running", nodeId: "node-a" });
    } finally {
      harness.close();
    }
  });
});

describe("v1.9.0 recovery architect r3: run start and notice outbox", () => {
  it("stores the run only after its working copy exists and starts it once for repeated calls", async () => {
    let finishCopy: (() => void) | null = null;
    const harness = createHarness({
      prepareRunWorkspace: () => new Promise((resolve) => {
        finishCopy = () => resolve({
          kind: "ready",
          own: { environmentId: "env-copy-invented", workspacePath: "/invented/copies/run", hostId: "host-invented" },
          runWorkspace: runWorkspaceSchema.parse({ mode: "own", sourcePath: "/invented/source-checkout" }),
          message: "The run works in its own copy.",
        });
      }),
    });
    const start = {
      runId: "run_r3_start_race",
      projectId: "proj-invented",
      workspaceRoot: "/invented/source-checkout",
      hostId: "host-invented",
      routeKind: "fix" as const,
      title: "Invented fix run",
      goal: "Fix an invented defect.",
      waveTasks: [TWO_NODE_WAVE[0]!],
    };
    try {
      const started = harness.driver.startPipeline(start);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await harness.driver.startPipeline(start)).toMatchObject({ ok: false, reasonCode: "start_in_progress" });
      await harness.driver.reconcileRunningPipelines();
      expect(harness.driver.listPipelines()).toHaveLength(0);
      expect(harness.spawns).toHaveLength(0);

      finishCopy!();
      expect(await started).toMatchObject({
        ok: true,
        message: expect.stringMatching(/^The run works in its own copy\. Stages: coder → project checks → /) as string,
        pipeline: { workspaceRoot: "/invented/copies/run", runWorkspace: { mode: "own" } },
      });
      await harness.driver.reconcileRunningPipelines();
      expect(harness.spawns).toHaveLength(1);
      expect(harness.spawns[0]!.environmentId).toBe("env-copy-invented");
      expect(await harness.driver.startPipeline(start)).toMatchObject({ reasonCode: "pipeline_already_exists" });
    } finally {
      harness.close();
    }
  });

  it("stores nothing when the working copy is refused, so the same call can be repeated", async () => {
    let attempt = 0;
    const harness = createHarness({
      prepareRunWorkspace: async () => {
        attempt += 1;
        return attempt === 1
          ? { kind: "refused", reasonCode: "uncommitted_changes", message: "Two files.", uncommittedFiles: ["a.ts", "b.ts"] }
          : { kind: "ready", runWorkspace: runWorkspaceSchema.parse({ mode: "shared", sourcePath: null }) };
      },
    });
    const start = {
      runId: "run_r3_refused", projectId: "proj-invented", routeKind: "fix" as const,
      title: "Invented fix run", goal: "Fix an invented defect.", waveTasks: [TWO_NODE_WAVE[0]!],
    };
    try {
      expect(await harness.driver.startPipeline(start)).toEqual({
        ok: false, reasonCode: "uncommitted_changes", pipeline: null, message: "Two files.",
        uncommittedFiles: ["a.ts", "b.ts"],
      });
      expect(harness.driver.listPipelines()).toHaveLength(0);
      expect(harness.spawns).toHaveLength(0);
      expect(await harness.driver.startPipeline(start)).toMatchObject({ ok: true });
    } finally {
      harness.close();
    }
  });

  it("retries a reachable parent's notice even when 100 older notices target an unreachable parent", async () => {
    const harness = createHarness({ notifyDelivered: (threadId) => threadId === "thr_parent_reachable" });
    try {
      const pipelines = Array.from({ length: 101 }, (_unused, index) =>
        seedPipeline(harness, { runId: "run_r3_outbox_" + String(index), stage: "spec_architect" }));
      for (const [index, pipeline] of pipelines.entries()) {
        harness.handoffRepo.upsertNoticeOutbox({
          pipelineId: pipeline.pipelineId,
          eventKey: "awaiting_human",
          parentThreadId: index === 100 ? "thr_parent_reachable" : "thr_parent_unreachable",
          title: "Invented notice " + String(index),
          body: "Invented body",
          level: "error",
          attempts: 2,
          deliveryError: "invented outage",
        });
        harness.advanceMs(1);
      }
      harness.advanceMs(60 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      const remaining = harness.handoffRepo.listUndeliveredNoticeOutbox({ limit: 500 });
      expect(remaining).toHaveLength(100);
      expect(remaining.some((notice) => notice.parentThreadId === "thr_parent_reachable")).toBe(false);
    } finally {
      harness.close();
    }
  });
});

describe("v1.9.0 recovery architect r3: Stage-0 secret handling", () => {
  it("keeps only locations from git diff --check output", () => {
    const output = [
      "src/config.ts:3: trailing whitespace.",
      "+export const token = \"" + INVENTED_SECRET + "\";   ",
      "src/config.ts:9: leftover conflict marker",
      "+<<<<<<< HEAD",
    ].join("\n");
    const kept = diffCheckLocationLines(output);
    expect(kept).toBe("src/config.ts:3: trailing whitespace.\nsrc/config.ts:9: leftover conflict marker");
    expect(kept).not.toContain(INVENTED_SECRET);
  });

  it("never returns the added line from git diff --check on the host", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "go-r3-diffcheck-"));
    try {
      const git = (...args: string[]): void => {
        execFileSync("git", args, { cwd: repo, stdio: "ignore" });
      };
      git("init", "-q");
      git("config", "user.email", "invented@example.invalid");
      git("config", "user.name", "Invented");
      writeFileSync(path.join(repo, "config.ts"), "export const a = 1;\n");
      git("add", "-A");
      git("commit", "-q", "-m", "init");
      writeFileSync(path.join(repo, "config.ts"), "export const a = 1;\nexport const token = \"" + INVENTED_SECRET + "\";   \n");
      const result = await runZeroLeakWorkerOnHost({
        workspaceRoot: repo,
        argv: ["git", "diff", "--check"],
        timeoutMs: 20000,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdoutSnippet).toContain("config.ts:2: trailing whitespace");
      expect(result.stdoutSnippet + result.stderrSnippet).not.toContain(INVENTED_SECRET);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("scans the worktree for secrets after the project checks ran", async () => {
    const order: string[] = [];
    const ok = (stdout = ""): RunZeroLeakWorkerHostOutput => ({
      launched: true, exitCode: 0, timedOut: false, durationMs: 1, exposedEnvKeys: [],
      stdoutSnippet: stdout, stderrSnippet: "",
    });
    const result = await runStage0DeterministicChecks({
      hostId: "host-invented",
      workspaceRoot: "/invented/workspace",
      routeKind: "feature",
      workspaceSource: "environment-worktree",
      runCommand: async ({ argv }: Stage0RunCommandInput) => {
        order.push(argv.join(" "));
        if (argv.join(" ") === "git rev-parse --short HEAD") return ok("abc1234\n");
        return ok();
      },
      findChecks: async () => checksOf(JSON.stringify({ scripts: { test: "vitest run" } })),
      scanSecrets: async (input: { target: "worktree" | "commit-range" }) => {
        order.push("scan:" + input.target);
        return {
          findings: input.target === "worktree" ? [{ file: "reports/out.env", line: 1, rule: "invented-api-key" }] : [],
          findingCount: input.target === "worktree" ? 1 : 0,
          findingsTruncated: false,
          scanErrors: [],
          scanErrorCount: 0,
          scanErrorsTruncated: false,
          scannedUntrackedFiles: 1,
          durationMs: 1,
        };
      },
    } as never);
    const testIndex = order.findIndex((command) => command.includes("test"));
    const scanIndex = order.indexOf("scan:worktree");
    expect(testIndex).toBeGreaterThanOrEqual(0);
    expect(scanIndex).toBeGreaterThan(testIndex);
    expect(result.ok).toBe(false);
    expect(result.blockers?.join("\n")).toContain("reports/out.env");
  });

  it("resolves the target before delivery even for a run stored with its parent's host", async () => {
    const calls: unknown[] = [];
    const service = createGitDeliveryService({
      coreBridgeService: {
        resolveEnvironmentWorkspace: async () => ({
          environmentId: "env-target", hostId: "host-target", projectId: "proj-invented", workspacePath: "/target",
        }),
      } as never,
      hostCaller: {
        inspectRunSource: () => Promise.reject(new Error("no machine here")),
        runZeroLeakWorker: async (input, options) => {
          calls.push([input.workspaceRoot, options?.hostId]);
          throw new Error("stop after probe");
        },
      },
      getGitDeliverySettings: () => ({ baseBranch: "main" }) as never,
    });
    const receipt = await service.deliverAndCleanup({
      pipeline: {
        pipelineId: "pipe_old", environmentId: "env-target", hostId: "host-parent", workspaceRoot: "/parent",
        projectId: "proj-invented", routeKind: "feature",
      } as never,
      stageThreads: [],
    });
    expect(receipt.ok).toBe(false);
    expect(calls).toEqual([["/target", "host-target"]]);
  });

  it("refuses the delivery auto-commit when the staged tree holds an added secret", async () => {
    const commands: string[] = [];
    const service = createGitDeliveryService({
      coreBridgeService: {},
      hostCaller: {
        inspectRunSource: () => Promise.reject(new Error("no machine here")),
        runZeroLeakWorker: vi.fn(async (input: { argv: string[] }) => {
          const command = input.argv.join(" ");
          commands.push(command);
          const stdout = command === "git status --porcelain"
            ? "?? generated/secret.env\n"
            : command === "git rev-parse --abbrev-ref HEAD"
              ? "feat/invented\n"
              : command === "git rev-parse --is-inside-work-tree"
                ? "true\n"
                : command === "git write-tree"
                  ? "b".repeat(40) + "\n"
                  : command.startsWith("git rev-parse --verify")
                    ? "a".repeat(40) + "\n"
                    : "";
          return {
            launched: true, exitCode: 0, timedOut: false, durationMs: 1, exposedEnvKeys: [],
            stdoutSnippet: stdout, stderrSnippet: "",
          };
        }),
        scanAddedSecrets: vi.fn(async () => ({
          findings: [{ file: "generated/secret.env", line: 1, rule: "invented-api-key" }],
          findingCount: 1,
          findingsTruncated: false,
          scanErrors: [],
          scanErrorCount: 0,
          scanErrorsTruncated: false,
          scannedUntrackedFiles: 1,
          durationMs: 1,
        })),
      },
      getGitDeliverySettings: async () => ({
        worktreeIsolation: "shared-checkout",
        branchStrategy: "current-branch",
        branchPrefix: "feat/",
        baseBranch: "main",
        autoCommit: true,
        deliveryTarget: "commit-only",
        prAutoComment: false,
      }) as never,
    });
    const receipt = await service.deliverAndCleanup({
      pipeline: {
        pipelineId: "hp_invented_delivery",
        runId: "run_r3_delivery",
        projectId: "proj-invented",
        environmentId: null,
        workspaceRoot: "/invented/workspace",
        hostId: "host-invented",
        routeKind: "feature",
        title: "Invented delivery",
      } as never,
      stageThreads: [],
    });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("generated/secret.env:1 (invented-api-key)");
    expect(receipt.error).not.toContain(INVENTED_SECRET);
    expect(commands.some((command) => command.startsWith("git commit"))).toBe(false);
  });
});
