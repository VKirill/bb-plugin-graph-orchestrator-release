import { describe, expect, it } from "vitest";
import { handoffPipelineRecordSchema } from "@/src/contracts/handoff-schemas";
import type {
  HandoffInfrastructureWait,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  classifyInfrastructureInterruption,
  planNextHandoffTransition,
  stableHandoffThreadKey,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";

const TASKS: HandoffWaveTask[] = [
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
];

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-infra-invented",
    runId: "run-infra-invented",
    projectId: "proj-invented",
    environmentId: "env-invented",
    workspaceRoot: "/invented/workspace",
    hostId: "host-invented",
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: "backend",
    title: "Invented infrastructure pipeline",
    goal: "Verify infrastructure interruption transitions.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "wave_exec",
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    closingRound: 0,
    closingHistory: [],
    humanStopReason: null,
    ownerNeed: null,
    waveTasks: TASKS,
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
    pipelineId: "hp-infra-invented",
    role: "code-worker",
    modelRole: "code-worker",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "running",
    verdict: null,
    mergeLane: null,
    summary: null,
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: null,
    ...overrides,
  };
}

function waveWorker(): HandoffStageThreadRecord {
  return makeStageThread({
    stage: "wave_exec",
    stageKey: "wave_exec:w0:pilot",
    threadId: "thr-infra-pilot",
    waveIndex: 0,
    nodeId: "pilot",
  });
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function spawnActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "spawn_threads" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads");
}

function infraEvent(threadId: string, hostConnected: boolean, now = 10_000) {
  return {
    type: "thread.infrastructure_interrupted" as const,
    threadId,
    error: "Thread interrupted because the host daemon disconnected",
    kind: "host_daemon_disconnected" as const,
    hostConnected,
    now,
  };
}

describe("v1.9.0 infrastructure interruption transitions", () => {
  it("loads stored pipeline rows that predate the infrastructure wait fields", () => {
    const pipeline = makePipeline();
    const legacyPayload = { ...pipeline } as Record<string, unknown>;
    delete legacyPayload.infrastructureWaits;
    delete legacyPayload.infrastructureInterruptionCounts;
    const parsed = handoffPipelineRecordSchema.parse(legacyPayload);
    expect(parsed.infrastructureWaits).toEqual({});
    expect(parsed.infrastructureInterruptionCounts).toEqual({});
  });

  it("classifies only infrastructure interruption wording", () => {
    expect(classifyInfrastructureInterruption("Thread interrupted because the host daemon disconnected")).toBe("host_daemon_disconnected");
    expect(classifyInfrastructureInterruption("Execution host is offline")).toBe("host_offline");
    expect(classifyInfrastructureInterruption("BB server restart interrupted the thread")).toBe("bb_server_restart");
    expect(classifyInfrastructureInterruption("BB server was restarted while the thread ran")).toBe("bb_server_restart");
    expect(classifyInfrastructureInterruption("provider exploded with a model error")).toBeNull();
  });

  it("reruns the same logical stage key without consuming a round when the host is connected", () => {
    const pipeline = makePipeline({ closingRound: 1, closingHistory: [{ round: 1, openItems: ["invented open item"] }] });
    const worker = waveWorker();
    const actions = planNextHandoffTransition(pipeline, [worker], infraEvent(worker.threadId, true));

    expect(markActions(actions).some(action => action.status === "failed" || action.stage === "failed")).toBe(false);
    expect(markActions(actions).some(action => action.fixRound !== undefined || action.closingRound !== undefined)).toBe(false);
    expect(markActions(actions)[0]?.infrastructureInterruptionCounts).toEqual({ "wave_exec:w0:pilot": 1 });
    const spawned = spawnActions(actions)[0]?.threads[0];
    expect(spawned).toMatchObject({
      stageKey: "wave_exec:w0:pilot",
      nodeId: "pilot",
      waveIndex: 0,
    });
    expect(spawned?.threadKey).not.toBe(stableHandoffThreadKey(pipeline.pipelineId, "wave_exec:w0:pilot"));
    expect(spawned?.prompt).toContain("predecessor was cut off");
    expect(spawned?.prompt).toContain("partial edits are in the workspace tree");
  });

  it("waits without spawning while the host is offline and stops clearly after 24 hours", () => {
    const pipeline = makePipeline();
    const worker = waveWorker();
    const interrupted = planNextHandoffTransition(pipeline, [worker], infraEvent(worker.threadId, false, 20_000));

    expect(spawnActions(interrupted)).toHaveLength(0);
    expect(markActions(interrupted)).toHaveLength(1);
    expect(markActions(interrupted)[0]).toMatchObject({ error: null });
    expect(markActions(interrupted)[0]?.infrastructureWaits?.["wave_exec:w0:pilot"]).toMatchObject({
      stageKey: "wave_exec:w0:pilot",
      stage: "wave_exec",
      kind: "host_daemon_disconnected",
      startedAt: 20_000,
    });
    expect(markActions(interrupted)[0]?.status).toBeUndefined();

    const waitingPipeline = makePipeline({
      infrastructureWaits: markActions(interrupted)[0]?.infrastructureWaits,
    });
    const stillWaiting = planNextHandoffTransition(waitingPipeline, [{ ...worker, status: "failed", error: "host daemon disconnected" }], {
      type: "infrastructure.wait_check",
      hostConnected: false,
      now: 20_000 + 23 * 60 * 60 * 1000,
    });
    expect(stillWaiting).toEqual([]);

    const expired = planNextHandoffTransition(waitingPipeline, [{ ...worker, status: "failed", error: "host daemon disconnected" }], {
      type: "infrastructure.wait_check",
      hostConnected: false,
      now: 20_000 + 24 * 60 * 60 * 1000,
    });
    expect(spawnActions(expired)).toHaveLength(0);
    expect(markActions(expired)[0]).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "infrastructure_offline",
    });
    expect(markActions(expired)[0]?.ownerNeed).toContain("disconnected execution host");

    const expiredBeforeReconnect = planNextHandoffTransition(waitingPipeline, [{ ...worker, status: "failed", error: "host daemon disconnected" }], {
      type: "infrastructure.wait_check",
      hostConnected: true,
      now: 20_000 + 24 * 60 * 60 * 1000,
    });
    expect(spawnActions(expiredBeforeReconnect)).toHaveLength(0);
    expect(markActions(expiredBeforeReconnect)[0]).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "infrastructure_offline",
    });
  });

  it("restarts the interrupted stage after the host reconnects and clears the recorded wait", () => {
    const wait: HandoffInfrastructureWait = {
      stageKey: "wave_exec:w0:pilot",
      stage: "wave_exec",
      kind: "host_daemon_disconnected",
      startedAt: 20_000,
    };
    const pipeline = makePipeline({ infrastructureWaits: { "wave_exec:w0:pilot": wait } });
    const worker = { ...waveWorker(), status: "failed" as const, error: "host daemon disconnected" };
    const actions = planNextHandoffTransition(pipeline, [worker], {
      type: "infrastructure.wait_check",
      hostConnected: true,
      now: 30_000,
    });

    expect(markActions(actions)[0]?.infrastructureWaits).toEqual({});
    expect(markActions(actions).some(action => action.fixRound !== undefined || action.closingRound !== undefined)).toBe(false);
    expect(spawnActions(actions)[0]?.threads[0]).toMatchObject({
      stageKey: "wave_exec:w0:pilot",
      nodeId: "pilot",
    });
  });

  it("uses the ordinary thread.failed path after three online interruptions of one logical stage key", () => {
    const pipeline = makePipeline({
      infrastructureInterruptionCounts: { "wave_exec:w0:pilot": 3 },
    });
    const worker = waveWorker();
    const actions = planNextHandoffTransition(pipeline, [worker], infraEvent(worker.threadId, true));

    expect(spawnActions(actions)[0]?.threads[0]).toMatchObject({
      stageKey: "fixer:c1",
      modelRole: "fixer-strong",
    });
    expect(spawnActions(actions).some(action =>
      action.threads.some(thread => thread.stageKey === "wave_exec:w0:pilot" && thread.title.includes("infrastructure retry"))
    )).toBe(false);
    expect(markActions(actions)[0]?.infrastructureInterruptionCounts).toEqual({ "wave_exec:w0:pilot": 4 });
  });

  it("simply reruns an interrupted merge judge without changing rounds", () => {
    const pipeline = makePipeline({
      stage: "merge_judge",
      fixRound: 2,
      closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["invented judge item"] }],
    });
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:c1",
      threadId: "thr-infra-judge",
      role: "critic",
      modelRole: "merge-judge",
    });
    const actions = planNextHandoffTransition(pipeline, [judge], infraEvent(judge.threadId, true));

    expect(markActions(actions).some(action => action.fixRound !== undefined || action.closingRound !== undefined)).toBe(false);
    expect(spawnActions(actions)[0]?.threads[0]).toMatchObject({
      stageKey: "merge_judge:c1",
      role: "critic",
      modelRole: "merge-judge",
    });
  });
});
