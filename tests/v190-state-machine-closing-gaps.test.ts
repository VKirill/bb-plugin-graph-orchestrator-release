import { describe, expect, it } from "vitest";
import type {
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  planNextHandoffTransition,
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
  {
    nodeId: "dependent",
    title: "Invented dependent",
    prompt: "Build on the invented pilot.",
    waveIndex: 1,
    ownsPaths: ["src/invented-dependent.ts"],
    dependsOn: ["pilot"],
    workType: "backend",
  },
];

function makePipeline(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return {
    pipelineId: "hp-closing-gaps",
    runId: "run-closing-gaps",
    projectId: "proj-invented",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: "backend",
    title: "Invented closing-gap pipeline",
    goal: "Verify state-machine closing-gap transitions.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage: "fixer",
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
    pipelineId: "hp-closing-gaps",
    role: "code-worker",
    modelRole: "code-worker",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "fail",
    mergeLane: null,
    summary: "invented stage report",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function markActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function spawnActions(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "spawn_threads" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "spawn_threads" }> => action.type === "spawn_threads");
}

function waveWorker(): HandoffStageThreadRecord {
  return makeStageThread({
    stage: "wave_exec",
    stageKey: "wave_exec:w0:pilot",
    threadId: "thr-wave-pilot",
    waveIndex: 0,
    nodeId: "pilot",
    verdict: "fail",
    blockers: ["repair the invented pilot defect"],
  });
}

describe("v1.9.0 state-machine closing gaps", () => {
  for (const eventType of ["thread.failed", "thread.archived"] as const) {
    it(eventType + " of a wave-node fixer at the regular cap starts wave closing recovery", () => {
      const pipeline = makePipeline({ stage: "fixer", fixRound: 2, maxFixRounds: 2 });
      const fixer = makeStageThread({
        stage: "fixer",
        stageKey: "fixer:r2",
        threadId: "thr-fixer-cap-" + eventType,
        waveIndex: 0,
        nodeId: "pilot",
        status: "running",
        verdict: null,
        blockers: ["repair the invented pilot defect"],
        completedAt: null,
      });

      const earlier = { ...fixer, stageKey: "fixer:r1", threadId: "thr-fixer-r1", stageThreadId: "st-fixer-r1", status: "completed" as const, verdict: "fail" as const };

      const actions = planNextHandoffTransition(pipeline, [waveWorker(), earlier, fixer], eventType === "thread.failed"
        ? { type: eventType, threadId: fixer.threadId, error: "invented provider crash" }
        : { type: eventType, threadId: fixer.threadId });

      expect(markActions(actions).some(action => action.status === "failed")).toBe(false);
      const mark = markActions(actions)[0];
      expect(mark).toMatchObject({ stage: "fixer", closingRound: 1, error: null });
      expect(mark?.closingHistory?.[0]).toMatchObject({
        round: 1,
        originStage: "wave_exec",
        originNodeId: "pilot",
      });
      expect(spawnActions(actions)[0]?.threads[0]).toMatchObject({
        stageKey: "fixer:c1",
        modelRole: "fixer-strong",
      });
    });
  }

  it("stops at once when a merge-judge closing fixer reports owner-only input", () => {
    const pipeline = makePipeline({
      stage: "fixer",
      closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["record the invented verification receipt"] }],
    });
    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:c1",
      threadId: "thr-fixer-c1-owner",
      modelRole: "fixer-strong",
      verdict: "blocked",
      blockers: ["CAPTCHA required on the invented live verification page"],
    });

    const actions = planNextHandoffTransition(pipeline, [fixer], { type: "manual.resume" });
    expect(actions.some(action => action.type === "run_host_stage0")).toBe(false);
    expect(spawnActions(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      stage: "merge_judge",
      status: "awaiting_human",
      humanStopReason: "owner_input",
    });
    expect(markActions(actions)[0]?.ownerNeed).toContain("CAPTCHA");
  });

  it("carries a merge-judge closing fixer's new ordinary item into the next closing round", () => {
    const freshItem = "src/invented.ts:42 repair the new empty-result regression";
    const pipeline = makePipeline({
      stage: "fixer",
      closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["record the invented verification receipt"] }],
    });
    const fixer = makeStageThread({
      stage: "fixer",
      stageKey: "fixer:c1",
      threadId: "thr-fixer-c1-fresh",
      modelRole: "fixer-strong",
      verdict: "fail",
      blockers: [freshItem],
    });

    const actions = planNextHandoffTransition(pipeline, [fixer], { type: "manual.resume" });
    expect(actions.some(action => action.type === "run_host_stage0")).toBe(false);
    const mark = markActions(actions)[0];
    expect(mark).toMatchObject({ stage: "fixer", closingRound: 2, error: null });
    expect(mark?.closingHistory?.find(entry => entry.round === 2)?.openItems).toEqual(["C2 " + freshItem]);
    expect(spawnActions(actions)[0]?.threads[0]?.stageKey).toBe("fixer:c2");
  });

  it("treats identical short closing items as repeated items for no-progress detection", () => {
    const pipeline = makePipeline({
      stage: "merge_judge",
      closingRound: 2,
      closingHistory: [
        { round: 1, openItems: ["commit"] },
        { round: 2, openItems: ["commit"] },
      ],
    });
    const stage0 = makeStageThread({
      stage: "stage0_verify",
      stageKey: "stage0_verify:c2",
      threadId: "thr-stage0-c2",
      role: "host",
      modelRole: "stage0-zero-llm",
      verdict: "pass",
      blockers: [],
    });
    const judge = makeStageThread({
      stage: "merge_judge",
      stageKey: "merge_judge:c2",
      threadId: "thr-judge-c2",
      role: "critic",
      modelRole: "merge-judge",
      verdict: "blocked",
      mergeLane: "yellow",
      blockers: ["commit"],
    });

    const passedWaveWorkers = TASKS.map(task => makeStageThread({
      stage: "wave_exec",
      stageKey: "wave_exec:w" + String(task.waveIndex) + ":" + task.nodeId,
      threadId: "thr-wave-pass-" + task.nodeId,
      waveIndex: task.waveIndex,
      nodeId: task.nodeId,
      verdict: "pass",
      blockers: [],
    }));

    const actions = planNextHandoffTransition(pipeline, [...passedWaveWorkers, stage0, judge], { type: "manual.resume" });
    expect(spawnActions(actions)).toHaveLength(0);
    expect(markActions(actions)[0]).toMatchObject({
      status: "awaiting_human",
      humanStopReason: "no_progress",
    });
  });
});
