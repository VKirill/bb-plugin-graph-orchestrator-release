import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStage, type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { countLlmStageSpawns, type HandoffPlannerEvent, planNextHandoffTransition } from "@/src/modules/execution-pool";

const LIMIT = 48;
const task = (nodeId: string) =>
  ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [], doneWhen: ["It works"] });

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>>): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: null, workspaceRoot: "/copy", hostId: "host", parentThreadId: null,
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1"), task("K2"), task("K3")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "large", researchRays: [], reviewers: ["spec-critic", "code-critic", "security-critic"], riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp", stage, stageKey, threadId: "thr-" + String(clock), role: "critic", modelRole: stage,
    providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [],
    summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock, ...extra,
  };
}
/** Agents of earlier work, so that `left` more may start beside the given ones. */
const earlier = (given: number, left: number) =>
  Array.from({ length: LIMIT - left - given }, (_, index) => record("research_fanout", "research_fanout:old" + String(index)));
const SILENT = { verdict: "blocked" as const, blockers: ["missing_structured_handoff_status"] };

function started(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent = { type: "manual.resume" }): string[] {
  return planNextHandoffTransition(pipeline, records, event)
    .flatMap((action) => (action.type === "spawn_threads" ? action.threads : [])).map(({ stageKey }) => stageKey);
}

describe("several agents that are started again at once", () => {
  const reviews = () => ["spec-critic", "code-critic", "security-critic"].map((kind) =>
    record("review_fanout", "review_fanout:r0:" + kind, { modelRole: kind, ...SILENT }));

  it("stay together within the limit of the run", () => {
    for (const left of [1, 2]) {
      const records = [...earlier(3, left), ...reviews()];
      const again = started(run({}), records);
      expect(again).toHaveLength(left);
      expect(countLlmStageSpawns(records) + again.length).toBe(LIMIT);
    }
    expect(started(run({}), [...earlier(3, 10), ...reviews()])).toHaveLength(3);
  });

  it("do so also when they repair cards", () => {
    const repairs = ["K1", "K2", "K3"].map((id) =>
      record("fixer", "fixer:r1:card:" + id, { role: "code-worker", modelRole: "code-worker", status: "failed", verdict: null, error: "provider down" }));
    expect(started(run({ stage: "fixer", fixRound: 1 }), [...earlier(3, 1), ...repairs])).toEqual(["fixer:r1:card:K1:retry1"]);
  });

  it("do so also when the owner lets a stopped run go on", () => {
    const pipeline = run({ status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Go on?" });
    expect(started(pipeline, [...earlier(3, 1), ...reviews()], { type: "manual.advance" })).toHaveLength(1);
  });
});
