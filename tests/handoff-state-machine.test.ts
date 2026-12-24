import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  extractStructuredHandoffVerdict,
  handoffOwnsPathsOverlap,
  initialHandoffStageForRoute,
  planNextHandoffTransition,
  selectNextWaveTasksToDispatch,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";

function makeTask(nodeId: string, overrides: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId,
    title: "Task " + nodeId,
    prompt: "Implement " + nodeId,
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId],
    dependsOn: [],
    ...overrides,
  };
}

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-test",
    runId: "run-handoff-test",
    projectId: "proj-test",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    title: "Autonomous test pipeline",
    goal: "Verify deterministic handoff transitions.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    allowGreenAutoAdvance: true,
    stage: "wave_exec",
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

function makeStageThread(overrides: Partial<HandoffStageThreadRecord> & {
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
}): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst-" + overrides.stageKey,
    pipelineId: "hp-test",
    role: "critic",
    modelRole: "code-critic",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "passed",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function spawnActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "spawn_threads" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads");
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function actionTypes(actions: readonly HandoffPlannerAction[]): string[] {
  return actions.map(action => action.type);
}

describe("extractStructuredHandoffVerdict", () => {
  it("parses status, summary, JSON blockers, merge lane, and spec-architect wave tasks deterministically", () => {
    const text = [
      "Implementation evidence is complete.",
      "HANDOFF_LANE: yellow",
      "HANDOFF_STATUS: blocked",
      "HANDOFF_SUMMARY: Two material blockers remain",
      "HANDOFF_BLOCKERS:",
      "```json",
      "[\"missing test evidence\", \"src/a.ts still fails lint\"]",
      "```",
      "HANDOFF_WAVE_TASKS:",
      JSON.stringify([makeTask("alpha")]),
    ].join("\n");

    expect(extractStructuredHandoffVerdict(text)).toEqual({
      status: "blocked",
      blockers: ["missing test evidence", "src/a.ts still fails lint"],
      summary: "Two material blockers remain",
      waveTasks: [makeTask("alpha")],
      mergeLane: "yellow",
      stopReason: null,
      ownerNeed: null,
    });
  });

  it("uses a conservative blocked verdict for freeform prose or empty output without crashing", () => {
    expect(extractStructuredHandoffVerdict("I think this is probably done.")).toMatchObject({
      status: "blocked",
      blockers: ["missing_structured_handoff_status"],
    });
    expect(extractStructuredHandoffVerdict(null)).toMatchObject({
      status: "blocked",
      blockers: ["missing_structured_handoff_status"],
    });
    expect(extractStructuredHandoffVerdict("HANDOFF_STATUS: pass\nHANDOFF_BLOCKERS: none")).toMatchObject({
      status: "pass",
      blockers: [],
    });
  });
});

describe("selectNextWaveTasksToDispatch", () => {
  it("runs disjoint tasks in parallel and skips colliding owners up to maxParallelWorkers", () => {
    const tasks = [
      makeTask("task-1", { ownsPaths: ["src/feature/one"] }),
      makeTask("task-2", { ownsPaths: ["src/feature/one/nested"] }),
      makeTask("task-3", { ownsPaths: ["src/feature/three"] }),
    ];
    const selected = selectNextWaveTasksToDispatch({
      tasks,
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: [],
      maxParallelWorkers: 2,
      pilotFirstRequired: false,
    });
    expect(selected.map(task => task.nodeId)).toEqual(["task-1", "task-3"]);
  });

  it("serializes colliding ownsPaths across input order and respects running workers", () => {
    const tasks = [
      makeTask("task-1", { ownsPaths: ["src/shared"] }),
      makeTask("task-2", { ownsPaths: ["src/shared/file.ts"] }),
      makeTask("task-3", { ownsPaths: ["src/other"] }),
    ];
    expect(handoffOwnsPathsOverlap(tasks[0]!.ownsPaths, tasks[1]!.ownsPaths)).toBe(true);
    const first = selectNextWaveTasksToDispatch({
      tasks,
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: false,
    });
    expect(first.map(task => task.nodeId)).toEqual(["task-1", "task-3"]);
    const second = selectNextWaveTasksToDispatch({
      tasks,
      waveIndex: 0,
      completedNodeIds: ["task-1", "task-3"],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: false,
    });
    expect(second.map(task => task.nodeId)).toEqual(["task-2"]);
  });

  it("holds all non-pilot fanout behind the Pilot-First barrier until the pilot completes", () => {
    const pilot = makeTask("pilot", { isPilot: true });
    const follower = makeTask("follower", { ownsPaths: ["src/follower"] });
    const before = selectNextWaveTasksToDispatch({
      tasks: [follower, pilot],
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(before.map(task => task.nodeId)).toEqual(["pilot"]);
    const whileRunning = selectNextWaveTasksToDispatch({
      tasks: [follower, pilot],
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: ["pilot"],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(whileRunning).toEqual([]);
    const after = selectNextWaveTasksToDispatch({
      tasks: [follower, pilot],
      waveIndex: 0,
      completedNodeIds: ["pilot"],
      runningNodeIds: [],
      maxParallelWorkers: 3,
      pilotFirstRequired: true,
    });
    expect(after.map(task => task.nodeId)).toEqual(["follower"]);
  });

  it("respects dependsOn even when ownership is disjoint", () => {
    const first = makeTask("first");
    const second = makeTask("second", { ownsPaths: ["src/second"], dependsOn: ["first"] });
    const selected = selectNextWaveTasksToDispatch({
      tasks: [first, second],
      waveIndex: 0,
      completedNodeIds: [],
      runningNodeIds: [],
      maxParallelWorkers: 2,
      pilotFirstRequired: false,
    });
    expect(selected.map(task => task.nodeId)).toEqual(["first"]);
  });
});

describe("planNextHandoffTransition route state machines", () => {
  it("uses the required initial stage for every route kind", () => {
    expect(initialHandoffStageForRoute("feature")).toBe("spec_architect");
    expect(initialHandoffStageForRoute("fix")).toBe("wave_exec");
    expect(initialHandoffStageForRoute("docs")).toBe("wave_exec");
    expect(initialHandoffStageForRoute("research")).toBe("wave_exec");
  });

  it("drives feature through spec architect, plan critic, and pilot-first wave execution", () => {
    const waveTasks = [
      makeTask("api", { isPilot: true }),
      makeTask("ui", { ownsPaths: ["src/ui"], dependsOn: ["api"] }),
    ];
    const pipeline = makePipeline({ stage: "spec_architect", waveTasks: [] });
    const initial = planNextHandoffTransition(pipeline, [], { type: "pipeline.started" });
    expect(actionTypes(initial)).toEqual(["spawn_threads"]);
    expect(spawnActions(initial)[0]?.threads[0]).toMatchObject({
      role: "pm-readonly",
      modelRole: "spec-architect",
    });

    const architect = makeStageThread({
      stage: "spec_architect",
      stageKey: "spec_architect",
      threadId: "thr-spec",
      role: "pm-readonly",
      modelRole: "spec-architect",
      waveTasks,
    });
    const afterArchitect = planNextHandoffTransition(pipeline, [architect], {
      type: "thread.idle",
      threadId: "thr-spec",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: plan ready",
    });
    expect(markActions(afterArchitect)[0]).toMatchObject({ stage: "plan_critic", waveTasks });
    expect(spawnActions(afterArchitect)[0]?.threads[0]).toMatchObject({
      role: "critic",
      modelRole: "plan-critic",
    });

    const criticPipeline = { ...pipeline, stage: "plan_critic" as const, waveTasks };
    const critic = makeStageThread({
      stage: "plan_critic",
      stageKey: "plan_critic",
      threadId: "thr-critic",
      modelRole: "plan-critic",
    });
    const afterCritic = planNextHandoffTransition(criticPipeline, [critic], {
      type: "thread.idle",
      threadId: "thr-critic",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: plan approved",
    });
    expect(markActions(afterCritic)[0]).toMatchObject({ stage: "wave_exec", currentWaveIndex: 0 });
    expect(spawnActions(afterCritic)[0]?.threads).toHaveLength(1);
    expect(spawnActions(afterCritic)[0]?.threads[0]).toMatchObject({
      role: "code-worker",
      modelRole: "code-worker",
      nodeId: "api",
    });
  });

  it("drives fix from wave completion into host Stage-0 and then one code critic", () => {
    const task = makeTask("bugfix");
    const pipeline = makePipeline({ routeKind: "fix", stage: "wave_exec", waveTasks: [task] });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:bugfix",
      threadId: "thr-worker",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "bugfix",
    });
    const afterWave = planNextHandoffTransition(pipeline, [worker], {
      type: "thread.idle",
      threadId: "thr-worker",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: fix complete",
    });
    expect(actionTypes(afterWave)).toEqual(["mark_status", "run_host_stage0"]);
    expect(afterWave[1]).toMatchObject({ type: "run_host_stage0", stageKey: "stage0_verify:r0" });

    const stage0Pipeline = { ...pipeline, stage: "stage0_verify" as const };
    const afterStage0 = planNextHandoffTransition(stage0Pipeline, [], {
      type: "stage0.completed",
      ok: true,
    });
    expect(markActions(afterStage0)[0]).toMatchObject({ stage: "review_fanout" });
    expect(spawnActions(afterStage0)[0]?.threads.map(thread => thread.modelRole)).toEqual([
      "code-critic",
    ]);
  });

  it("drives docs through one spec-critic ray into merge judge", () => {
    const task = makeTask("docs", { ownsPaths: ["docs"] });
    const pipeline = makePipeline({ routeKind: "docs", stage: "wave_exec", waveTasks: [task] });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:docs",
      threadId: "thr-docs",
      role: "docs-writer",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "docs",
    });
    const afterWave = planNextHandoffTransition(pipeline, [worker], {
      type: "thread.idle",
      threadId: "thr-docs",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: docs complete",
    });
    expect(markActions(afterWave)[0]).toMatchObject({ stage: "review_fanout" });
    expect(spawnActions(afterWave)[0]?.threads).toHaveLength(1);
    expect(spawnActions(afterWave)[0]?.threads[0]).toMatchObject({
      role: "critic",
      modelRole: "spec-critic",
    });
  });

  it("completes research immediately after the read-only wave and notifies the parent", () => {
    const pipeline = makePipeline({ routeKind: "research", stage: "wave_exec" });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:main",
      threadId: "thr-research",
      role: "research-readonly",
      modelRole: "pm-readonly",
      waveIndex: 0,
      nodeId: "main",
    });
    const actions = planNextHandoffTransition(pipeline, [worker], {
      type: "thread.idle",
      threadId: "thr-research",
      lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: research complete",
    });
    expect(actionTypes(actions)).toEqual(["mark_status", "notify_parent"]);
    expect(markActions(actions)[0]).toMatchObject({ stage: "done", status: "completed" });
  });
});

describe("review fanout, fixer escalation, failures, and human advance", () => {
  function reviewRecords(round: number, securityStatus: "running" | "completed", securityVerdict: "pass" | "fail" | "blocked" = "pass", blockers: string[] = []): HandoffStageThreadRecord[] {
    return [
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r" + String(round) + ":spec-critic",
        threadId: "thr-spec-critic",
        modelRole: "spec-critic",
      }),
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r" + String(round) + ":code-critic",
        threadId: "thr-code-critic",
        modelRole: "code-critic",
      }),
      makeStageThread({
        stage: "review_fanout",
        stageKey: "review_fanout:r" + String(round) + ":security-critic",
        threadId: "thr-security-critic",
        modelRole: "security-critic",
        status: securityStatus,
        verdict: securityStatus === "completed" ? securityVerdict : null,
        blockers,
        completedAt: securityStatus === "completed" ? 1200 : null,
      }),
    ];
  }

  it("waits for every reviewer an earlier version started before deciding clean versus blockers", () => {
    const pipeline = makePipeline({ stage: "review_fanout" });
    const waiting = planNextHandoffTransition(pipeline, reviewRecords(0, "running"), { type: "manual.resume" });
    expect(waiting).toEqual([]);

    const checks = makeStageThread({
      stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "thr-checks", role: "host", modelRole: "stage0-zero-llm",
    });
    const clean = planNextHandoffTransition(pipeline, [checks, ...reviewRecords(0, "completed")], { type: "manual.resume" });
    expect(markActions(clean)[0]).toMatchObject({ stage: "done", status: "completed" });
    expect(spawnActions(clean)).toHaveLength(0);

    const blocked = planNextHandoffTransition(
      pipeline,
      reviewRecords(0, "completed", "blocked", ["security evidence is missing"]),
      { type: "manual.resume" },
    );
    expect(markActions(blocked)[0]).toMatchObject({ stage: "fixer", fixRound: 1 });
    expect(spawnActions(blocked)[0]?.threads[0]).toMatchObject({
      role: "code-worker",
      modelRole: "fixer",
    });
    expect(spawnActions(blocked)[0]?.threads[0]?.prompt).toContain("Stage: fixer round 1");
  });

  it("escalates fixer to fixer-strong at the configured threshold and stops for the owner at maxFixRounds", () => {
    const roundOnePipeline = makePipeline({ stage: "fixer", fixRound: 1, maxFixRounds: 3, autoEscalateFailures: 2 });
    const roundOneFixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r1",
      threadId: "thr-fixer-r1",
      role: "code-worker",
      modelRole: "fixer",
      verdict: "fail",
      blockers: ["tests still fail"],
    });
    const escalate = planNextHandoffTransition(roundOnePipeline, [roundOneFixer], { type: "manual.resume" });
    expect(markActions(escalate)[0]).toMatchObject({ stage: "fixer", fixRound: 2 });
    expect(spawnActions(escalate)[0]?.threads[0]?.modelRole).toBe("fixer-strong");

    const roundThreePipeline = { ...roundOnePipeline, fixRound: 3 };
    const roundThreeFixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r3",
      threadId: "thr-fixer-r3",
      role: "code-worker",
      modelRole: "fixer-strong",
      verdict: "blocked",
      blockers: ["unsafe migration remains"],
    });
    const roundTwoFixer = { ...roundOneFixer, stageKey: "fixer:r2", threadId: "thr-fixer-r2" };
    const capped = planNextHandoffTransition(roundThreePipeline, [roundOneFixer, roundTwoFixer, roundThreeFixer], { type: "manual.resume" });
    expect(markActions(capped)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    expect(String(capped.find(action => action.type === "notify_parent")?.body)).toContain("unsafe migration remains");
    expect(spawnActions(capped)).toHaveLength(0);
  });

  it("escalates thread.failed inside bounded fixer rounds and hands cap exhaustion to the owner", () => {
    const fixerPipeline = makePipeline({ stage: "fixer", fixRound: 1, maxFixRounds: 3, autoEscalateFailures: 2 });
    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:r1",
      threadId: "thr-fixer",
      role: "code-worker",
      modelRole: "fixer",
      status: "running",
      verdict: null,
      completedAt: null,
    });
    const escalated = planNextHandoffTransition(fixerPipeline, [fixer], {
      type: "thread.failed",
      threadId: "thr-fixer",
      error: "provider exploded",
    });
    expect(markActions(escalated)[0]).toMatchObject({ fixRound: 2 });
    expect(spawnActions(escalated)[0]?.threads[0]?.modelRole).toBe("fixer-strong");

    const belowThresholdPipeline = { ...fixerPipeline, autoEscalateFailures: 3 };
    const forcedStrong = planNextHandoffTransition(belowThresholdPipeline, [fixer], {
      type: "thread.failed",
      threadId: "thr-fixer",
      error: "provider exploded before the verdict-loop threshold",
    });
    expect(spawnActions(forcedStrong)[0]?.threads[0]?.modelRole).toBe("fixer-strong");

    const capPipeline = { ...fixerPipeline, fixRound: 3 };
    const cappedFixer = { ...fixer, stageKey: "fixer:r3", threadId: "thr-fixer-r3" };
    const ended = { status: "completed" as const, verdict: "fail" as const };
    const failedAtCap = planNextHandoffTransition(capPipeline, [
      { ...fixer, ...ended }, { ...fixer, ...ended, stageKey: "fixer:r2", threadId: "thr-fixer-r2" }, cappedFixer,
    ], {
      type: "thread.failed",
      threadId: "thr-fixer-r3",
      error: "provider exploded again",
    });
    expect(markActions(failedAtCap)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    expect(spawnActions(failedAtCap)).toHaveLength(0);

    const workerPipeline = makePipeline({ stage: "wave_exec", waveTasks: [makeTask("worker")] });
    const worker = makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w0:worker",
      threadId: "thr-worker-failed",
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "worker",
      status: "running",
      verdict: null,
      completedAt: null,
    });
    const failed = planNextHandoffTransition(workerPipeline, [worker], {
      type: "thread.failed",
      threadId: "thr-worker-failed",
      error: "worker crashed",
    });
    expect(markActions(failed)[0]).toMatchObject({ stage: "fixer", fixRound: 1, error: null });
    expect(markActions(failed)[0]?.closingRound ?? 0).toBe(0);
    expect(spawnActions(failed)[0]?.threads[0]).toMatchObject({
      stageKey: "fixer:r1",
      modelRole: "fixer",
      nodeId: "worker",
    });
  });

  it("finishes on a stored green judge and stops for the owner on a yellow one", () => {
    const pipeline = makePipeline({ stage: "merge_judge" });
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:r0",
      threadId: "thr-stage0-green",
      role: "host",
      modelRole: "stage0-zero-llm",
    });
    const green = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:r0",
      threadId: "thr-merge-green",
      modelRole: "merge-judge",
      mergeLane: "green",
    });
    const greenActions = planNextHandoffTransition(pipeline, [stage0, green], { type: "manual.resume" });
    expect(markActions(greenActions)[0]).toMatchObject({ stage: "done", status: "completed" });

    const yellow = { ...green, threadId: "thr-merge-yellow", mergeLane: "yellow" as const };
    const yellowActions = planNextHandoffTransition(pipeline, [yellow], { type: "manual.resume" });
    expect(markActions(yellowActions)[0]).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress" });
    expect(spawnActions(yellowActions)).toHaveLength(0);
    const awaitingPipeline = { ...pipeline, status: "awaiting_human" as const };
    const advanced = planNextHandoffTransition(awaitingPipeline, [yellow], { type: "manual.advance" });
    expect(markActions(advanced)[0]).toMatchObject({ stage: "done", status: "completed" });
  });
});
