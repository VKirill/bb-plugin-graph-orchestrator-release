import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type {
  HandoffPipelineRecord,
  HandoffStageThreadRecord,
  HandoffStartPipelineOutput,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  createCoreBridgeService,
  type CoreBridgeService,
} from "@/src/modules/core-bridge/server";
import {
  HANDOFF_MIGRATION_STATEMENTS,
  HANDOFF_TOOL_NAMES,
  createExecutionHostClientRepo,
  createExecutionPoolService,
  createExecutionPoolSqliteRepo,
  createHandoffDriverService,
  createHandoffRpcHandlers,
  createHandoffSqliteRepo,
  handoffRpcContract,
  registerHandoffTools,
  type ExecutionPoolService,
  type HandoffDriverService,
  type HandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";

type FakeHost = ReturnType<typeof createFakePluginHost>;
type ThreadResponse = PluginThreadEventPayloads["thread.idle"]["thread"];

const TEST_NOW_MS = 1_770_000_000_000;

interface HandoffIntegrationEnv {
  dataDir: string;
  host: FakeHost;
  coreBridgeService: CoreBridgeService;
  handoffRepo: HandoffSqliteRepo;
  executionPoolService: ExecutionPoolService;
  handoffDriverService: HandoffDriverService;
  sentNotices: unknown[];
  spawnedThreads: Array<Record<string, unknown>>;
  armIdleDuringNextSpawn(assistantText: string): void;
  idleDuringSpawnEmissions(): Promise<{ errors: unknown[] }>[];
  setStage0Result(result: { ok: boolean; summary?: string; blockers?: string[]; error?: string }): void;
  now(): number;
}

function makeThreadResponse(threadId: string, projectId: string, status: ThreadResponse["status"] = "idle"): ThreadResponse {
  const now = Date.now();
  return {
    activeBackgroundAgentCount: 0,
    archivedAt: null,
    canEditMessages: true,
    canRestoreEnvironment: false,
    canSpawnChild: false,
    createdAt: now,
    deletedAt: null,
    environmentId: null,
    failedTurn: null,
    id: threadId,
    lastReadAt: null,
    latestAttentionAt: now,
    lifecycleOwnerThreadId: null,
    originKind: null,
    originPluginId: "graph-orchestrator",
    parentNotifications: "auto",
    parentThreadId: null,
    pinnedAt: null,
    projectId,
    providerId: "fake-provider",
    queuedMessageCount: 0,
    runtime: {
      displayStatus: status === "error" ? "error" : status,
      failure: null,
    },
    sectionId: null,
    sourceThreadId: null,
    status,
    title: "Handoff test thread " + threadId,
    titleFallback: "Handoff test thread " + threadId,
    updatedAt: now,
    visibility: "visible",
    workEnvironmentIds: [],
  };
}

function createHandoffIntegrationEnv(): HandoffIntegrationEnv {
  const dataDir = mkdtempSync(join(tmpdir(), "go-handoff-int-data-"));
  const host = createFakePluginHost({
    dataDir,
    pluginId: "graph-orchestrator",
  });
  const currentNow = TEST_NOW_MS;
  let nextThreadNumber = 1;
  let armedIdleText: string | null = null;
  let stage0Result = { ok: true };
  const idleDuringSpawnEmissions: Array<Promise<{ errors: unknown[] }>> = [];
  const sentNotices: unknown[] = [];
  const spawnedThreads: Array<Record<string, unknown>> = [];

  const proxiedSdk = host.bb.sdk as unknown as {
    threads: {
      spawn: (args: unknown) => Promise<unknown>;
      get: (args: unknown) => Promise<unknown>;
      output: (args: unknown) => Promise<unknown>;
      send: (...args: unknown[]) => Promise<unknown>;
    };
  };
  host.harness.sdk.stub("threads.spawn", async (rawArgs: unknown) => {
    const args = rawArgs as Record<string, unknown>;
    spawnedThreads.push(args);
    const threadId = "thr_handoff_" + String(nextThreadNumber);
    nextThreadNumber += 1;
    if (armedIdleText !== null) {
      const assistantText = armedIdleText;
      armedIdleText = null;
      const projectId = typeof args.projectId === "string" ? args.projectId : "proj-handoff-test";
      idleDuringSpawnEmissions.push(host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse(threadId, projectId),
        lastAssistantText: assistantText,
      }) as Promise<{ errors: unknown[] }>);
    }
    return { threadId, reused: false };
  });
  host.harness.sdk.stub("threads.get", async (rawArgs: unknown) => {
    const args = rawArgs as { threadId?: string };
    return makeThreadResponse(args.threadId ?? "thr_missing", "proj-handoff-test");
  });
  host.harness.sdk.stub("threads.send", async (...args: unknown[]) => {
    sentNotices.push(args);
    return {};
  });
  Object.defineProperty(host.bb, "sdk", {
    value: {
      threads: {
        spawn: (args: unknown) => proxiedSdk.threads.spawn(args),
        get: (args: unknown) => proxiedSdk.threads.get(args),
        output: (args: unknown) => proxiedSdk.threads.output(args),
        send: (...args: unknown[]) => proxiedSdk.threads.send(...args),
      },
    },
    configurable: true,
  });

  const coreBridgeService = createCoreBridgeService(host.bb);
  const handoffRepo = createHandoffSqliteRepo(host.bb, {
    nowFn: () => currentNow,
  });
  handoffRepo.migrate();
  const executionSqliteRepo = createExecutionPoolSqliteRepo(host.bb, {
    nowFn: () => currentNow,
  });
  const executionPoolService = createExecutionPoolService({
    sqliteRepo: executionSqliteRepo,
    hostCaller: createExecutionHostClientRepo(host.bb, { allowLocalHostFallback: true }),
    coreBridgeService,
    resolveRoleModelBinding: async roleKey => ({
      providerId: "provider-" + roleKey,
      model: "model-" + roleKey,
    }),
    nowFn: () => currentNow,
  });
  const handoffDriverService = createHandoffDriverService({
    handoffRepo,
    executionPoolService,
    coreBridgeService,
    runStage0Check: async () => stage0Result,
    getSettings: () => ({
      maxParallelWorkers: 3,
      autoEscalateFailures: 2,
      maxFixRoundsBlockers: 2,
      maxFixRoundsZeroBug: 4,
      allowGreenAutoAdvance: true,
    }),
    nowFn: () => currentNow,
  });

  host.bb.events.on("thread.idle", payload =>
    handoffDriverService.handleThreadIdle({
      threadId: payload.thread.id,
      lastAssistantText: payload.lastAssistantText,
    }));
  host.bb.events.on("thread.failed", payload =>
    handoffDriverService.handleThreadFailed({
      threadId: payload.thread.id,
      error: payload.error,
    }));
  host.bb.events.on("thread.archived", payload =>
    handoffDriverService.handleThreadArchived({
      threadId: payload.thread.id,
    }));

  host.bb.rpc.register(handoffRpcContract, createHandoffRpcHandlers({
    handoffDriverService,
    coreBridgeService,
  }));
  registerHandoffTools(host.bb, {
    handoffDriverService,
    coreBridgeService,
  });

  return {
    dataDir,
    host,
    coreBridgeService,
    handoffRepo,
    executionPoolService,
    handoffDriverService,
    sentNotices,
    spawnedThreads,
    armIdleDuringNextSpawn(assistantText: string) {
      armedIdleText = assistantText;
    },
    idleDuringSpawnEmissions() {
      return [...idleDuringSpawnEmissions];
    },
    setStage0Result(result) {
      stage0Result = result;
    },
    now() {
      return currentNow;
    },
  };
}

async function disposeHandoffIntegrationEnv(env: HandoffIntegrationEnv): Promise<void> {
  try {
    await env.host.harness.lifecycle.dispose();
  } finally {
    rmSync(env.dataDir, { recursive: true, force: true });
  }
}

function makeTask(nodeId: string, overrides: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId,
    title: "Task " + nodeId,
    prompt: "Implement " + nodeId + " and report evidence.",
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId],
    dependsOn: [],
    ...overrides,
  };
}

function passText(summary: string, extraLines: readonly string[] = []): string {
  return [
    "Evidence collected.",
    "HANDOFF_STATUS: pass",
    "HANDOFF_SUMMARY: " + summary,
    "HANDOFF_BLOCKERS: []",
    ...extraLines,
  ].join("\n");
}

function blockedText(summary: string, blockers: readonly string[]): string {
  return [
    "Evidence collected.",
    "HANDOFF_STATUS: blocked",
    "HANDOFF_SUMMARY: " + summary,
    "HANDOFF_BLOCKERS: " + JSON.stringify(blockers),
  ].join("\n");
}

async function emitIdle(env: HandoffIntegrationEnv, threadId: string, assistantText: string): Promise<void> {
  const result = await env.host.harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse(threadId, "proj-handoff-test"),
    lastAssistantText: assistantText,
  });
  expect(result.errors).toEqual([]);
}

async function emitFailed(env: HandoffIntegrationEnv, threadId: string, error: string): Promise<void> {
  const result = await env.host.harness.behavior.emitThreadEvent("thread.failed", {
    thread: makeThreadResponse(threadId, "proj-handoff-test", "error"),
    error,
  });
  expect(result.errors).toEqual([]);
}

async function emitArchived(env: HandoffIntegrationEnv, threadId: string): Promise<void> {
  const result = await env.host.harness.behavior.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse(threadId, "proj-handoff-test"),
  });
  expect(result.errors).toEqual([]);
}

function statusFor(env: HandoffIntegrationEnv, runId: string): {
  pipeline: HandoffPipelineRecord;
  stageThreads: HandoffStageThreadRecord[];
} {
  const status = env.handoffDriverService.getStatus({ runId });
  if (status.pipeline === null) {
    throw new Error("Missing handoff pipeline " + runId);
  }
  return { pipeline: status.pipeline, stageThreads: status.stageThreads };
}

function threadByStageKey(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): HandoffStageThreadRecord {
  const record = stageThreads.find(candidate => candidate.stageKey === stageKey);
  if (record === undefined) {
    throw new Error("Missing handoff stage thread " + stageKey + "; have " + stageThreads.map(candidate => candidate.stageKey).join(","));
  }
  return record;
}

function parseToolJson(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return JSON.parse(result) as Record<string, unknown>;
  }
  throw new Error("Unexpected handoff agent tool result shape");
}

describe("handoff driver SQLite, RPC, and tool integration", () => {
  it("installs append-only migrations after all existing module DDL and exposes trusted RPC plus agent tools", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      expect(HANDOFF_MIGRATION_STATEMENTS).toHaveLength(6);
      const database = env.host.bb.storage.database();
      const rows = database
        .prepare("SELECT id FROM _bb_migrations ORDER BY id ASC")
        .all() as Array<{ id: number }>;
      expect(rows.map(row => row.id)).toEqual(Array.from({ length: 81 }, (_unused, index) => index));

      const started = await env.host.harness.behavior.callRpc("handoffStartPipeline", {
        runId: "run-handoff-rpc",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "research",
        title: "RPC research",
        goal: "Research the handoff integration surface.",
      }) as HandoffStartPipelineOutput;
      expect(started).toMatchObject({ ok: true, reasonCode: "started" });
      expect(started.pipeline?.stage).toBe("wave_exec");

      const duplicate = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-rpc",
        projectId: "proj-handoff-test",
        routeKind: "research",
        title: "RPC research duplicate",
        goal: "Must not create a second pipeline.",
      });
      expect(duplicate).toMatchObject({ ok: false, reasonCode: "pipeline_already_exists" });

      const untrusted = await env.host.harness.behavior.callRpc("handoffStartPipeline", {
        runId: "run-handoff-untrusted",
        projectId: "proj-handoff-test",
        routeKind: "research",
        title: "Untrusted research",
        goal: "Must be rejected.",
      }, {
        experimental_caller: { kind: "plugin", pluginId: "untrusted-plugin" },
      }) as HandoffStartPipelineOutput;
      expect(untrusted).toMatchObject({ ok: false, reasonCode: "operator_caller_forbidden", pipeline: null });

      const status = await env.host.harness.behavior.callRpc("handoffGetStatus", {
        runId: "run-handoff-rpc",
      }) as { pipeline: HandoffPipelineRecord | null; stageThreads: HandoffStageThreadRecord[] };
      expect(status.pipeline?.runId).toBe("run-handoff-rpc");
      expect(status.stageThreads).toHaveLength(1);
      expect(status.stageThreads[0]).toMatchObject({
        stage: "wave_exec",
        role: "research-readonly",
        modelRole: "pm-readonly",
        status: "running",
      });

      const listed = await env.host.harness.behavior.callRpc("handoffListPipelines", {
        projectId: "proj-handoff-test",
      }) as HandoffPipelineRecord[];
      expect(listed.map(pipeline => pipeline.runId)).toEqual(["run-handoff-rpc"]);

      expect(env.host.harness.inspection.registrations.agentTools.map(tool => tool.name)).toEqual(
        expect.arrayContaining([...HANDOFF_TOOL_NAMES]),
      );
      const toolStarted = parseToolJson(await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_handoff_start",
        {
          runId: "run-handoff-tool",
          projectId: "proj-handoff-test",
          routeKind: "docs",
          title: "Tool docs",
          goal: "Write documentation through the registered agent tool.",
        },
        { threadId: "thr-parent", projectId: "proj-handoff-test" },
      ));
      expect(toolStarted).toMatchObject({ ok: true, reasonCode: "started" });
      const toolStatus = parseToolJson(await env.host.harness.behavior.callAgentTool(
        "graph_orchestrator_handoff_status",
        { runId: "run-handoff-tool" },
        { threadId: "thr-parent", projectId: "proj-handoff-test" },
      ));
      expect(toolStatus).toMatchObject({
        pipeline: expect.objectContaining({ runId: "run-handoff-tool", routeKind: "docs" }),
      });
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });

  it("inserts the stage-thread row synchronously before a lifecycle event emitted during spawn can be handled", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      env.armIdleDuringNextSpawn(passText("research finished inside the spawn race window"));
      const started = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-spawn-race",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "research",
        title: "Spawn race research",
        goal: "Prove lifecycle events cannot beat the synchronous thread insert.",
      });
      expect(started.ok).toBe(true);
      const emissions = env.idleDuringSpawnEmissions();
      expect(emissions).toHaveLength(1);
      await Promise.all(emissions);

      const state = statusFor(env, "run-handoff-spawn-race");
      expect(state.pipeline).toMatchObject({
        stage: "done",
        status: "completed",
      });
      expect(state.stageThreads).toHaveLength(1);
      expect(state.stageThreads[0]).toMatchObject({
        status: "completed",
        verdict: "pass",
      });
      expect(env.sentNotices.length).toBeGreaterThan(0);
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });

  it("serializes concurrent wave completions, respects ownership collisions, waits for every review ray, and auto-advances green", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      const waveTasks = [
        makeTask("alpha", { ownsPaths: ["src/shared"] }),
        makeTask("beta", { ownsPaths: ["src/shared/nested"] }),
        makeTask("gamma", { ownsPaths: ["src/independent"] }),
      ];
      const started = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-waves",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "fix",
        title: "Concurrent wave fix",
        goal: "Fix disjoint slices without double-advancing the pipeline.",
        maxFixRounds: 2,
        autoEscalateFailures: 2,
        maxParallelWorkers: 3,
        pilotFirstRequired: false,
        waveTasks,
      });
      expect(started.ok).toBe(true);

      let state = statusFor(env, "run-handoff-waves");
      const alpha = threadByStageKey(state.stageThreads, "wave_exec:w0:alpha");
      const gamma = threadByStageKey(state.stageThreads, "wave_exec:w0:gamma");
      expect(alpha.status).toBe("running");
      expect(gamma.status).toBe("running");
      expect(state.stageThreads.filter(record => record.stage === "wave_exec")).toHaveLength(2);

      await Promise.all([
        env.handoffDriverService.handleThreadIdle({
          threadId: alpha.threadId,
          lastAssistantText: passText("alpha completed"),
        }),
        env.handoffDriverService.handleThreadIdle({
          threadId: gamma.threadId,
          lastAssistantText: passText("gamma completed"),
        }),
      ]);

      state = statusFor(env, "run-handoff-waves");
      expect(state.pipeline.stage).toBe("wave_exec");
      const beta = threadByStageKey(state.stageThreads, "wave_exec:w0:beta");
      expect(beta.status).toBe("running");
      expect(state.stageThreads.filter(record => record.stageKey === "wave_exec:w0:beta")).toHaveLength(1);
      expect(state.stageThreads.filter(record => record.stage === "stage0_verify")).toHaveLength(0);

      await emitIdle(env, beta.threadId, passText("beta completed after the ownership collision cleared"));
      state = statusFor(env, "run-handoff-waves");
      expect(state.pipeline).toMatchObject({ stage: "review_fanout", status: "running", fixRound: 0 });
      expect(state.stageThreads.filter(record => record.stage === "stage0_verify")).toHaveLength(1);
      expect(threadByStageKey(state.stageThreads, "stage0_verify:r0")).toMatchObject({
        status: "completed",
        verdict: "pass",
      });
      const codeCritic = threadByStageKey(state.stageThreads, "review_fanout:r0:code-critic");
      const specCritic = threadByStageKey(state.stageThreads, "review_fanout:r0:spec-critic");
      expect(codeCritic.status).toBe("running");
      expect(specCritic.status).toBe("running");

      await emitIdle(env, codeCritic.threadId, passText("code review is clean"));
      state = statusFor(env, "run-handoff-waves");
      expect(state.pipeline.stage).toBe("review_fanout");
      expect(state.stageThreads.filter(record => record.stage === "merge_judge")).toHaveLength(0);

      await emitIdle(env, specCritic.threadId, passText("spec review is clean"));
      state = statusFor(env, "run-handoff-waves");
      expect(state.pipeline.stage).toBe("merge_judge");
      const mergeJudge = threadByStageKey(state.stageThreads, "merge_judge:r0");
      expect(mergeJudge.status).toBe("running");

      await emitIdle(env, mergeJudge.threadId, passText("green merge verdict", ["HANDOFF_LANE: green"]));
      state = statusFor(env, "run-handoff-waves");
      expect(state.pipeline).toMatchObject({ stage: "done", status: "completed" });
      expect(env.sentNotices.length).toBeGreaterThan(0);
      expect(env.host.harness.inspection.realtimeSignals.some(signal =>
        signal.channel === "graph-orchestrator" &&
        typeof signal.payload === "object" &&
        signal.payload !== null &&
        (signal.payload as { type?: unknown }).type === "handoff.pipeline.updated"
      )).toBe(true);
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });

  it("pauses without advancing, resumes deterministically, escalates a failed fixer once, and sends the spent budget to merge judgment", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      const started = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-pause-failure",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "fix",
        title: "Pause and failure fix",
        goal: "Verify pause, resume, fixer escalation, and the hard round cap.",
        maxFixRounds: 2,
        autoEscalateFailures: 2,
        pilotFirstRequired: false,
        waveTasks: [makeTask("repair")],
      });
      expect(started.ok).toBe(true);

      const paused = await env.handoffDriverService.pauseOrResume({
        runId: "run-handoff-pause-failure",
        action: "pause",
      });
      expect(paused).toMatchObject({ ok: true, reasonCode: "paused" });
      let state = statusFor(env, "run-handoff-pause-failure");
      const worker = threadByStageKey(state.stageThreads, "wave_exec:w0:repair");
      await emitIdle(env, worker.threadId, passText("repair completed while paused"));
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.pipeline).toMatchObject({ stage: "wave_exec", status: "paused" });
      expect(threadByStageKey(state.stageThreads, "wave_exec:w0:repair").status).toBe("completed");

      const resumed = await env.handoffDriverService.pauseOrResume({
        runId: "run-handoff-pause-failure",
        action: "resume",
      });
      expect(resumed).toMatchObject({ ok: true, reasonCode: "resumed" });
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.pipeline).toMatchObject({ stage: "review_fanout", status: "running" });

      const codeCritic = threadByStageKey(state.stageThreads, "review_fanout:r0:code-critic");
      const specCritic = threadByStageKey(state.stageThreads, "review_fanout:r0:spec-critic");
      await emitIdle(env, codeCritic.threadId, blockedText("code review found a blocker", ["repair misses the regression test"]));
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.stageThreads.filter(record => record.stage === "fixer")).toHaveLength(0);

      await emitIdle(env, specCritic.threadId, passText("spec review passed"));
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.pipeline).toMatchObject({ stage: "fixer", fixRound: 1 });
      const fixerRoundOne = threadByStageKey(state.stageThreads, "fixer:r1");
      expect(fixerRoundOne).toMatchObject({
        status: "running",
        modelRole: "fixer",
      });

      await emitFailed(env, fixerRoundOne.threadId, "provider crashed during first fixer round");
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.pipeline).toMatchObject({ stage: "fixer", status: "running", fixRound: 2 });
      expect(threadByStageKey(state.stageThreads, "fixer:r1").status).toBe("failed");
      const fixerRoundTwo = threadByStageKey(state.stageThreads, "fixer:r2");
      expect(fixerRoundTwo).toMatchObject({
        status: "running",
        modelRole: "fixer-strong",
        providerId: "provider-fixer-strong",
        model: "model-fixer-strong",
      });

      await emitFailed(env, fixerRoundTwo.threadId, "provider crashed at the hard round cap");
      state = statusFor(env, "run-handoff-pause-failure");
      expect(state.pipeline).toMatchObject({ stage: "merge_judge", status: "running", fixRound: 2 });
      expect(state.pipeline.error).toBeNull();
      expect(state.stageThreads.filter(record => record.stageKey === "fixer:r3")).toHaveLength(0);
      expect(threadByStageKey(state.stageThreads, "merge_judge:r2").status).toBe("running");
      expect(env.sentNotices.length).toBeGreaterThan(0);
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });

  it("recovers a running non-fixer stage thread that is archived instead of abandoning the run", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      const started = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-archived",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "docs",
        title: "Archived docs worker",
        goal: "Verify archived lifecycle handling.",
        pilotFirstRequired: false,
      });
      expect(started.ok).toBe(true);
      const stateBefore = statusFor(env, "run-handoff-archived");
      const worker = threadByStageKey(stateBefore.stageThreads, "wave_exec:w0:main");
      expect(worker.role).toBe("docs-writer");

      await emitArchived(env, worker.threadId);
      const stateAfter = statusFor(env, "run-handoff-archived");
      expect(threadByStageKey(stateAfter.stageThreads, "wave_exec:w0:main").status).toBe("archived");
      expect(stateAfter.pipeline).toMatchObject({ stage: "fixer", status: "running" });
      expect(stateAfter.pipeline.error).toBeNull();
      expect(stateAfter.pipeline.closingRound ?? 0).toBe(1);
      expect(threadByStageKey(stateAfter.stageThreads, "fixer:c1").status).toBe("running");
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });

  it("reconciles missed thread.idle completions on restart and skips empty fresh threads", async () => {
    const env = createHandoffIntegrationEnv();
    try {
      const started = await env.handoffDriverService.startPipeline({
        runId: "run-handoff-reconcile",
        projectId: "proj-handoff-test",
        parentThreadId: "thr-parent",
        routeKind: "feature",
        title: "Restart-proof reconcile test",
        goal: "Recover a completed spec_architect stage whose thread.idle event fired during plugin restart.",
        pilotFirstRequired: false,
      });
      expect(started.ok).toBe(true);
      const before = statusFor(env, "run-handoff-reconcile");
      const specThread = threadByStageKey(before.stageThreads, "spec_architect");
      expect(specThread.status).toBe("running");

      // Case 1: Fresh thread showing idle with null output (<30s old) must NOT be finalized early.
      env.host.harness.sdk.stub("threads.get", async () =>
        makeThreadResponse(specThread.threadId, "proj-handoff-test", "idle"),
      );
      env.host.harness.sdk.stub("threads.output", async () => ({ output: null }));

      const skipped = await env.handoffDriverService.reconcileRunningPipelines();
      expect(skipped).toEqual({ checkedPipelines: 1, reconciledThreads: 0 });
      expect(statusFor(env, "run-handoff-reconcile").pipeline).toMatchObject({
        stage: "spec_architect",
        status: "running",
      });

      // Case 2: Thread completed with real assistant output while plugin was reloading.
      const wavePlan: HandoffWaveTask[] = [
        {
          nodeId: "guard-core",
          title: "Core guard",
          waveIndex: 0,
          ownsPaths: ["src/guard.php"],
          dependsOn: [],
          isPilot: true,
          prompt: "Add anti-spam core guard.",
        },
      ];
      env.host.harness.sdk.stub("threads.output", async () => ({
        output: [
          "HANDOFF_STATUS: pass",
          "HANDOFF_SUMMARY: Built 1-task plan.",
          "HANDOFF_BLOCKERS: []",
          "HANDOFF_WAVE_TASKS:",
          JSON.stringify(wavePlan),
        ].join("\n"),
      }));

      const recovered = await env.handoffDriverService.reconcileRunningPipelines();
      expect(recovered).toEqual({ checkedPipelines: 1, reconciledThreads: 1 });

      const after = statusFor(env, "run-handoff-reconcile");
      expect(after.pipeline).toMatchObject({
        stage: "plan_critic",
        status: "running",
      });
      expect(threadByStageKey(after.stageThreads, "spec_architect").status).toBe("completed");
      expect(threadByStageKey(after.stageThreads, "plan_critic").status).toBe("running");
    } finally {
      await disposeHandoffIntegrationEnv(env);
    }
  });
});
