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
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";

const PILOT: HandoffWaveTask = {
  nodeId: "pilot",
  title: "Invented pilot",
  prompt: "Implement the invented pilot slice.",
  waveIndex: 0,
  ownsPaths: ["src/invented-pilot.ts"],
  dependsOn: [],
  isPilot: true,
  workType: "backend",
};
const DEPENDENT: HandoffWaveTask = {
  nodeId: "dependent",
  title: "Invented dependent",
  prompt: "Build on the invented pilot.",
  waveIndex: 1,
  ownsPaths: ["src/invented-dependent.ts"],
  dependsOn: ["pilot"],
  workType: "backend",
};
const TWO_NODE_TASKS: HandoffWaveTask[] = [PILOT, DEPENDENT];
const ONE_NODE_TASKS: HandoffWaveTask[] = [PILOT];

const ORDINARY_ITEM = "src/invented.ts:12 repair the empty-result regression";
const OWNER_ITEM = "CAPTCHA required on the invented live verification page";

type MatrixStage =
  | "research_fanout"
  | "spec_architect"
  | "plan_critic"
  | "wave_exec"
  | "review_fanout"
  | "fixer"
  | "recovery_architect"
  | "merge_judge"
  | "content_draft"
  | "content_voice_review"
  | "content_revise";

type MatrixEventKind =
  | "completed_pass"
  | "completed_fail"
  | "blocked_owner"
  | "blocked_ordinary"
  | "thread_failed"
  | "thread_archived"
  | "infrastructure_interruption";

type BudgetState = "regular_left" | "regular_used";
type ClosingState = "closing_unused" | "closing_active" | "closing_used";

interface MatrixRow {
  stage: MatrixStage;
  eventKind: MatrixEventKind;
  budget: BudgetState;
  closing: ClosingState;
  waveNode: boolean;
}

// stage0_verify and content_ai_detect are host-backed deterministic actions rather than BB-agent
// thread stages, so the seven thread lifecycle events in this matrix cannot reach them.
const MATRIX_STAGES: MatrixStage[] = [
  "research_fanout",
  "spec_architect",
  "plan_critic",
  "wave_exec",
  "review_fanout",
  "fixer",
  "recovery_architect",
  "merge_judge",
  "content_draft",
  "content_voice_review",
  "content_revise",
];
const MATRIX_EVENTS: MatrixEventKind[] = [
  "completed_pass",
  "completed_fail",
  "blocked_owner",
  "blocked_ordinary",
  "thread_failed",
  "thread_archived",
  "infrastructure_interruption",
];
const BUDGETS: BudgetState[] = ["regular_left", "regular_used"];
const CLOSINGS: ClosingState[] = ["closing_unused", "closing_active", "closing_used"];

function rows(): MatrixRow[] {
  const generated: MatrixRow[] = [];
  for (const stage of MATRIX_STAGES) {
    for (const eventKind of MATRIX_EVENTS) {
      for (const budget of BUDGETS) {
        for (const closing of CLOSINGS) {
          for (const waveNode of [false, true]) {
            const nodeCarrier = stage === "fixer" || stage === "recovery_architect";
            if (waveNode && !nodeCarrier && stage !== "wave_exec") {
              continue;
            }
            if (!waveNode && stage === "wave_exec") {
              continue;
            }
            generated.push({ stage, eventKind, budget, closing, waveNode });
          }
        }
      }
    }
  }
  return generated;
}

function rowId(row: MatrixRow): string {
  return [
    row.stage,
    row.eventKind,
    row.budget,
    row.closing,
    row.waveNode ? "wave-node" : "no-wave-node",
  ].join("/");
}

function fixRoundFor(budget: BudgetState): number {
  return budget === "regular_used" ? 2 : 0;
}

function closingRoundFor(closing: ClosingState): number {
  if (closing === "closing_active") {
    return 1;
  }
  if (closing === "closing_used") {
    return 4;
  }
  return 0;
}

function closingHistoryFor(closing: ClosingState) {
  if (closing === "closing_unused") {
    return [];
  }
  const rounds = closing === "closing_active" ? [1] : [1, 2, 3, 4];
  return rounds.map(round => ({
    round,
    openItems: ["seed closing item " + String(round)],
  }));
}

function isContentStage(stage: MatrixStage): boolean {
  return stage === "content_draft" || stage === "content_voice_review" || stage === "content_revise";
}

function nodeCarrier(stage: MatrixStage, waveNode: boolean): boolean {
  return waveNode && (stage === "fixer" || stage === "recovery_architect");
}

function tasksFor(row: MatrixRow): HandoffWaveTask[] {
  if (
    row.stage === "wave_exec" ||
    row.stage === "spec_architect" ||
    row.stage === "plan_critic" ||
    nodeCarrier(row.stage, row.waveNode)
  ) {
    return TWO_NODE_TASKS;
  }
  return ONE_NODE_TASKS;
}

function makePipeline(row: MatrixRow): HandoffPipelineRecord {
  const fixRound = fixRoundFor(row.budget);
  const closingRound = closingRoundFor(row.closing);
  return {
    pipelineId: "hp-matrix-invented",
    runId: "run-matrix-invented",
    projectId: "proj-invented",
    environmentId: "env-invented",
    workspaceRoot: "/invented/workspace",
    hostId: "host-invented",
    parentThreadId: "thr-parent",
    routeKind: "feature",
    workType: isContentStage(row.stage) ? "content-post" : "backend",
    title: "Invented matrix pipeline",
    goal: "Exercise every reachable invented transition matrix row.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    parallelResearchEnabled: row.stage === "research_fanout",
    allowGreenAutoAdvance: true,
    stage: row.stage,
    status: "running",
    fixRound,
    currentWaveIndex: 0,
    closingRound,
    closingHistory: closingHistoryFor(row.closing).map(entry =>
      nodeCarrier(row.stage, row.waveNode)
        ? { ...entry, originStage: "wave_exec" as const, originNodeId: "pilot" }
        : entry
    ),
    humanStopReason: null,
    ownerNeed: null,
    waveTasks: tasksFor(row),
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
  };
}

function makeStageThread(overrides: Partial<HandoffStageThreadRecord> & {
  stage: HandoffStage;
  stageKey: string;
  threadId: string;
}): HandoffStageThreadRecord {
  return {
    stageThreadId: "hst-" + overrides.stageKey,
    pipelineId: "hp-matrix-invented",
    role: "code-worker",
    modelRole: "code-worker",
    providerId: null,
    model: null,
    waveIndex: null,
    nodeId: null,
    status: "completed",
    verdict: "pass",
    mergeLane: null,
    summary: "invented pass evidence",
    blockers: [],
    waveTasks: [],
    error: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: 1200,
    ...overrides,
  };
}

function singletonStageKey(stage: HandoffStage, round: number, closingRound: number): string {
  if (
    stage === "stage0_verify" ||
    stage === "review_fanout" ||
    stage === "fixer" ||
    stage === "recovery_architect" ||
    stage === "merge_judge"
  ) {
    return stage + ":" + (closingRound > 0 ? "c" + String(closingRound) : "r" + String(round));
  }
  return stage;
}

function currentStageKey(row: MatrixRow, pipeline: HandoffPipelineRecord): string {
  const round = pipeline.fixRound;
  const closingRound = pipeline.closingRound ?? 0;
  switch (row.stage) {
    case "research_fanout":
      return "research_fanout:research-arch";
    case "spec_architect":
    case "plan_critic":
      return row.stage;
    case "wave_exec":
      return "wave_exec:w0:pilot";
    case "review_fanout":
      return singletonStageKey("review_fanout", round, closingRound) + ":code-critic";
    case "fixer":
    case "recovery_architect":
    case "merge_judge":
      return singletonStageKey(row.stage, round, closingRound);
    case "content_draft":
      return "content_draft";
    case "content_voice_review":
      return "content_voice_review:r" + String(round);
    case "content_revise":
      return "content_revise:r" + String(round);
  }
}

function currentThread(row: MatrixRow, pipeline: HandoffPipelineRecord): HandoffStageThreadRecord {
  const stageKey = currentStageKey(row, pipeline);
  const common = {
    stage: row.stage as HandoffStage,
    stageKey,
    threadId: "thr-matrix-current",
    status: "running" as const,
    verdict: null,
    completedAt: null,
  };
  if (row.stage === "research_fanout") {
    return makeStageThread({ ...common, role: "research-readonly", modelRole: "research-arch" });
  }
  if (row.stage === "spec_architect") {
    return makeStageThread({ ...common, role: "pm-readonly", modelRole: "spec-architect" });
  }
  if (row.stage === "plan_critic") {
    return makeStageThread({ ...common, role: "critic", modelRole: "plan-critic" });
  }
  if (row.stage === "wave_exec") {
    return makeStageThread({
      ...common,
      role: "code-worker",
      modelRole: "code-worker",
      waveIndex: 0,
      nodeId: "pilot",
    });
  }
  if (row.stage === "review_fanout") {
    return makeStageThread({ ...common, role: "critic", modelRole: "code-critic" });
  }
  if (row.stage === "fixer" || row.stage === "recovery_architect") {
    return makeStageThread({
      ...common,
      role: "code-worker",
      modelRole: row.stage === "fixer" ? "fixer" : "spec-architect",
      ...(row.waveNode ? { waveIndex: 0, nodeId: "pilot" } : {}),
    });
  }
  if (row.stage === "merge_judge") {
    return makeStageThread({ ...common, role: "critic", modelRole: "merge-judge" });
  }
  if (row.stage === "content_draft") {
    return makeStageThread({ ...common, role: "docs-writer", modelRole: "content-writer" });
  }
  if (row.stage === "content_voice_review") {
    return makeStageThread({ ...common, role: "critic", modelRole: "content-editor" });
  }
  return makeStageThread({ ...common, role: "docs-writer", modelRole: "content-writer" });
}

function passedWaveSupport(pipeline: HandoffPipelineRecord): HandoffStageThreadRecord[] {
  return pipeline.waveTasks.map((task, index) => makeStageThread({
    stage: "wave_exec",
    stageKey: "wave_exec:w" + String(task.waveIndex) + ":" + task.nodeId,
    threadId: "thr-matrix-wave-pass-" + String(index),
    role: "code-worker",
    modelRole: "code-worker",
    waveIndex: task.waveIndex,
    nodeId: task.nodeId,
  }));
}

function supportThreads(row: MatrixRow, pipeline: HandoffPipelineRecord): HandoffStageThreadRecord[] {
  const support: HandoffStageThreadRecord[] = [];
  if (row.stage === "research_fanout") {
    for (const ray of ["research-patterns", "research-deps"]) {
      support.push(makeStageThread({
        stage: "research_fanout",
        stageKey: "research_fanout:" + ray,
        threadId: "thr-matrix-" + ray,
        role: "research-readonly",
        modelRole: ray,
      }));
    }
  }
  if (
    row.stage === "review_fanout" ||
    row.stage === "fixer" ||
    row.stage === "recovery_architect" ||
    row.stage === "merge_judge"
  ) {
    if (!nodeCarrier(row.stage, row.waveNode)) {
      support.push(...passedWaveSupport(pipeline));
    } else {
      support.push(makeStageThread({
        stage: "wave_exec",
        stageKey: "wave_exec:w0:pilot",
        threadId: "thr-matrix-wave-origin-failed",
        role: "code-worker",
        modelRole: "code-worker",
        waveIndex: 0,
        nodeId: "pilot",
        verdict: "fail",
        blockers: [ORDINARY_ITEM],
      }));
    }
  }
  if (row.stage === "review_fanout") {
    const base = singletonStageKey("review_fanout", pipeline.fixRound, pipeline.closingRound ?? 0);
    for (const critic of ["spec-critic", "security-critic"]) {
      support.push(makeStageThread({
        stage: "review_fanout",
        stageKey: base + ":" + critic,
        threadId: "thr-matrix-" + critic,
        role: "critic",
        modelRole: critic,
      }));
    }
  }
  if (row.stage === "merge_judge") {
    support.push(makeStageThread({
      stage: "stage0_verify",
      stageKey: singletonStageKey("stage0_verify", pipeline.fixRound, pipeline.closingRound ?? 0),
      threadId: "thr-matrix-stage0-pass",
      role: "host",
      modelRole: "stage0-zero-llm",
      summary: "STAGE0 check=invented exit=0",
    }));
  }
  if (row.stage === "content_voice_review" || row.stage === "content_revise") {
    support.push(makeStageThread({
      stage: "content_draft",
      stageKey: "content_draft",
      threadId: "thr-matrix-content-draft",
      role: "docs-writer",
      modelRole: "content-writer",
      summary: "Invented publishable draft text.",
    }));
  }
  return support;
}

function idleText(row: MatrixRow): string {
  const status = row.eventKind === "completed_pass"
    ? "pass"
    : row.eventKind === "completed_fail"
      ? "fail"
      : "blocked";
  const blockers = row.eventKind === "completed_pass"
    ? []
    : [row.eventKind === "blocked_owner" ? OWNER_ITEM : ORDINARY_ITEM];
  const lines = [
    "Invented matrix report.",
    "HANDOFF_STATUS: " + status,
    "HANDOFF_SUMMARY: invented " + row.eventKind + " outcome",
    "HANDOFF_BLOCKERS: " + JSON.stringify(blockers),
  ];
  if (row.stage === "merge_judge") {
    lines.splice(1, 0, "HANDOFF_LANE: " + (status === "pass" ? "green" : status === "blocked" ? "yellow" : "red"));
  }
  if (row.eventKind === "blocked_owner") {
    lines.push("HANDOFF_STOP_REASON: owner_input");
    lines.push("HANDOFF_OWNER_NEED: Complete the invented CAPTCHA verification.");
  }
  if (row.stage === "spec_architect" && row.eventKind === "completed_pass") {
    lines.push("HANDOFF_WAVE_TASKS: " + JSON.stringify(TWO_NODE_TASKS));
  }
  return lines.join("\n");
}

function eventFor(row: MatrixRow): HandoffPlannerEvent {
  const threadId = "thr-matrix-current";
  if (
    row.eventKind === "completed_pass" ||
    row.eventKind === "completed_fail" ||
    row.eventKind === "blocked_owner" ||
    row.eventKind === "blocked_ordinary"
  ) {
    return {
      type: "thread.idle",
      threadId,
      lastAssistantText: idleText(row),
    };
  }
  if (row.eventKind === "thread_failed") {
    return {
      type: "thread.failed",
      threadId,
      error: "invented provider process exited without a verdict",
    };
  }
  if (row.eventKind === "thread_archived") {
    return { type: "thread.archived", threadId };
  }
  return {
    type: "thread.infrastructure_interrupted",
    threadId,
    error: "Thread interrupted because the host daemon disconnected",
    kind: "host_daemon_disconnected",
    hostConnected: true,
    now: 10_000,
  };
}

function hasPlannedWork(actions: readonly HandoffPlannerAction[]): boolean {
  return actions.some(action =>
    action.type === "spawn_threads" ||
    action.type === "run_host_stage0" ||
    action.type === "run_content_ai_detect"
  );
}

function marks(actions: readonly HandoffPlannerAction[]): Array<Extract<HandoffPlannerAction, { type: "mark_status" }>> {
  return actions.filter((action): action is Extract<HandoffPlannerAction, { type: "mark_status" }> => action.type === "mark_status");
}

function actionSummary(actions: readonly HandoffPlannerAction[]): string {
  if (actions.length === 0) {
    return "<no actions>";
  }
  return actions.map(action => {
    if (action.type === "spawn_threads") {
      return "spawn[" + action.threads.map(thread => thread.stageKey + ":" + thread.modelRole).join(",") + "]";
    }
    if (action.type === "mark_status") {
      return "mark[" + Object.entries(action)
        .filter(([key]) => key !== "type")
        .map(([key, value]) => key + "=" + String(typeof value === "object" ? JSON.stringify(value) : value))
        .join(",") + "]";
    }
    if (action.type === "run_host_stage0") {
      return "host_stage0[" + action.stageKey + "]";
    }
    if (action.type === "run_content_ai_detect") {
      return "content_ai[" + action.stageKey + "]";
    }
    return action.type;
  }).join(" | ");
}

describe("v1.9.0 exhaustive thread-stage transition matrix", () => {
  it.each(["fixer", "recovery_architect"] as const)("replays a missing wave %s without losing the node or round", stage => {
    const row: MatrixRow = { stage, budget: "regular_left", closing: "closing_unused", waveNode: true, eventKind: "completed_pass" };
    const pipeline = { ...makePipeline(row), fixRound: stage === "fixer" ? 1 : 2 };
    const history = supportThreads(row, pipeline);
    if (stage === "recovery_architect") {
      history.push(makeStageThread({
        stage: "fixer", stageKey: "fixer:r1", threadId: "previous", nodeId: "pilot", waveIndex: 0,
        verdict: "fail", blockers: [ORDINARY_ITEM],
      }));
    }
    const replay = planNextHandoffTransition(pipeline, history, { type: "manual.resume" });
    const spawn = replay.find(a => a.type === "spawn_threads")?.threads[0];
    expect(spawn).toMatchObject({ nodeId: "pilot", waveIndex: 0, stageKey: currentStageKey(row, pipeline) });
    expect(spawn?.prompt).toContain(ORDINARY_ITEM);
    const next = planNextHandoffTransition(pipeline, [...history, {
      ...currentThread(row, pipeline), nodeId: spawn!.nodeId, waveIndex: spawn!.waveIndex,
    }], eventFor(row));
    expect(next.find(a => a.type === "spawn_threads")?.threads[0]?.nodeId).toBe(DEPENDENT.nodeId);
  });

  it.each(["wave_exec", "review_fanout", "research_fanout"] as const)(
    "prioritizes owner blockers and waits for interrupted peers in %s", stage => {
      const row: MatrixRow = { stage, budget: "regular_left", closing: "closing_unused", waveNode: stage === "wave_exec", eventKind: "blocked_owner" };
      const pipeline = makePipeline(row);
      const current = currentThread(row, pipeline);
      const support = supportThreads(row, pipeline);
      const peer = stage === "wave_exec"
        ? { ...current, stageKey: "wave_exec:w0:parallel", nodeId: "parallel", threadId: "parallel" }
        : support.find(record => record.stage === stage)!;
      if (stage === "wave_exec") {
        pipeline.waveTasks = [...pipeline.waveTasks, { ...PILOT, nodeId: "parallel", isPilot: false, ownsPaths: ["src/parallel.ts"] }];
      }
      const running = { ...peer, status: "running" as const, verdict: null, completedAt: null };
      const owner = planNextHandoffTransition(pipeline, [running, current], eventFor(row));
      expect(marks(owner)[0]?.humanStopReason).toBe("owner_input");
      expect(hasPlannedWork(owner)).toBe(false);
      const siblings = [...support.filter(record => record !== peer), current];
      const interrupted = planNextHandoffTransition(pipeline, [...siblings, running], {
        type: "thread.infrastructure_interrupted", threadId: peer.threadId, kind: "host_offline",
        hostConnected: false, now: 100, error: "host offline",
      });
      const waiting = { ...pipeline, infrastructureWaits: marks(interrupted)[0]!.infrastructureWaits };
      for (const eventKind of ["completed_pass", "completed_fail", "thread_failed", "thread_archived"] as const) {
        const actions = planNextHandoffTransition(waiting, [...siblings, {
          ...peer, status: "failed", verdict: null, error: "host offline",
        }], eventFor({ ...row, eventKind }));
        expect(actions).toEqual([]);
      }
    },
  );

  it("keeps every generated reachable row in an allowed autonomous outcome", () => {
    const generatedRows = rows();
    expect(generatedRows).toHaveLength(546);
    const violations: string[] = [];
    // ADR-010 §4 permits no_progress only for bounded loops.
    const boundedLoops = new Set(["spec_architect", "plan_critic", "wave_exec", "review_fanout", "fixer",
      "recovery_architect", "merge_judge", "content_draft", "content_voice_review", "content_revise"]);
    for (const row of generatedRows) {
      const pipeline = makePipeline(row);
      const current = currentThread(row, pipeline);
      const stageThreads = [...supportThreads(row, pipeline), current];
      const actions = planNextHandoffTransition(pipeline, stageThreads, eventFor(row));
      const markActions = marks(actions);
      const failed = markActions.some(action => action.status === "failed" || action.stage === "failed");
      const completed = markActions.some(action => action.status === "completed" || action.stage === "done");
      const awaitingHuman = markActions.find(action => action.status === "awaiting_human");
      const planned = hasPlannedWork(actions);
      const id = rowId(row);
      const addViolation = (message: string): void => {
        violations.push(id + " — " + message + " — " + actionSummary(actions));
      };

      if (actions.length === 0) {
        addViolation("left the running pipeline with no thread, host action, or recorded infrastructure wait");
      }
      if (failed) {
        addViolation("failed the run");
      }
      if (!failed && !completed && awaitingHuman === undefined && !planned && actions.length > 0) {
        addViolation("produced neither planned work nor a terminal/human-stop outcome");
      }
      if (awaitingHuman !== undefined) {
        const reason = awaitingHuman.humanStopReason;
        if (reason !== "owner_input" && reason !== "no_go" &&
          !(reason === "no_progress" && boundedLoops.has(row.stage))) {
          addViolation("stopped without a structured humanStopReason");
        }
      }

      const ordinaryFixable = row.eventKind === "completed_fail" || row.eventKind === "blocked_ordinary";
      // No new run gets closing rounds. A run left in one, and the two stages that only come after the repairs
      // (recovery_architect, and merge_judge of an earlier version), stop for the owner instead of repairing.
      const repairsLeft = row.budget === "regular_left" && row.closing === "closing_unused" &&
        row.stage !== "recovery_architect" && row.stage !== "merge_judge";
      if (ordinaryFixable && repairsLeft && (failed || awaitingHuman !== undefined)) {
        addViolation("stopped or failed an ordinary fixable item while repairs remained");
      }

      if (row.eventKind === "blocked_owner") {
        if (awaitingHuman === undefined || awaitingHuman.humanStopReason !== "owner_input") {
          addViolation("owner-only item did not stop immediately with owner_input");
        }
        if (planned) {
          addViolation("owner-only item started another agent or host action");
        }
      }

      if (row.eventKind === "infrastructure_interruption") {
        const interruption = eventFor(row);
        if (interruption.type !== "thread.infrastructure_interrupted") throw new Error(id);
        const offline = planNextHandoffTransition(pipeline, stageThreads, { ...interruption, hostConnected: false });
        const wait = marks(offline)[0]?.infrastructureWaits?.[current.stageKey];
        if (!wait || hasPlannedWork(offline) || marks(offline).some(action =>
          action.fixRound !== undefined || action.closingRound !== undefined ||
          (action.status !== undefined && action.status !== "running"))) {
          addViolation("offline interruption did not wait without spending a round");
        }
        const waiting = { ...pipeline, infrastructureWaits: marks(offline)[0]?.infrastructureWaits ?? {} };
        const timeout = planNextHandoffTransition(waiting, stageThreads, {
          type: "infrastructure.wait_check", hostConnected: false, now: interruption.now + 24 * 60 * 60_000,
        });
        const stop = marks(timeout)[0];
        if (stop?.humanStopReason !== "infrastructure_offline" || planNextHandoffTransition({
          ...pipeline, status: "awaiting_human", humanStopReason: stop.humanStopReason,
        }, stageThreads, { type: "manual.advance" }).length !== 0) {
          addViolation("offline timeout allowed manual advance without recovery");
        }
        const consumedRound = markActions.some(action =>
          action.fixRound !== undefined || action.closingRound !== undefined
        );
        if (failed || awaitingHuman !== undefined) {
          addViolation("infrastructure interruption failed or stopped the run");
        }
        if (consumedRound) {
          addViolation("infrastructure interruption consumed a fix or closing round");
        }
        if (!planned) {
          addViolation("connected-host infrastructure interruption did not restart work");
        }
      }

      const deliberatelyUnfinishedWave =
        row.stage === "wave_exec" || nodeCarrier(row.stage, row.waveNode);
      if (completed && deliberatelyUnfinishedWave) {
        addViolation("completed even though the dependent wave node was still unfinished");
      }
    }

    expect(violations).toEqual([]);
  });

});
