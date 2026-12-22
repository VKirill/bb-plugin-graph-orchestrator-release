import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import {
  computeFindingId,
  planNextHandoffTransition,
  type HandoffTransitionRuntimeContext,
} from "@/src/modules/execution-pool";

const HEADING = "Closed by earlier repairs of this run:";
const UNCONFIRMED = "Found earlier, and no reviewer has confirmed a repair yet. See to it that the code settles these too:";
const RULE = "Say in the words of the task what must never happen to its user";

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-cause", runId: "run-cause", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run", hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend",
    title: "Invented run", goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [{
      nodeId: "K1", title: "K1", prompt: "Do K1", waveIndex: 0, ownsPaths: ["src/plan.ts"], dependsOn: [], doneWhen: ["K1.1 It works"],
    }],
    error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function review(round: number, blockers: string[]): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-cause", stage: "review_fanout",
    stageKey: "review_fanout:r" + String(round) + ":code-critic", threadId: "thr-" + String(clock), role: "critic",
    modelRole: "code-critic", providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed",
    verdict: blockers.length > 0 ? "fail" : "pass", mergeLane: null, waveTasks: [], summary: "done", blockers, error: null,
    createdAt: clock, updatedAt: clock, completedAt: clock,
  };
}

function stage(name: "fixer" | "stage0_verify", round: number, overrides: Partial<HandoffStageThreadRecord>): HandoffStageThreadRecord {
  return {
    ...review(round, []), stage: name, stageKey: name + ":r" + String(round),
    role: name === "fixer" ? "code-worker" : "host", modelRole: name === "fixer" ? "code-worker" : "stage0-zero-llm", ...overrides,
  };
}

/** The text of the fixer that starts after these stages. */
function fixerText(
  pipeline: HandoffPipelineRecord, stages: HandoffStageThreadRecord[], context: HandoffTransitionRuntimeContext = {},
): string {
  const threads = planNextHandoffTransition(pipeline, stages, { type: "manual.resume" }, context)
    .flatMap((action) => (action.type === "spawn_threads" ? action.threads : []));
  expect(threads).toHaveLength(1);
  return threads[0]!.prompt;
}

const partUnder = (heading: string, text: string) => text.split(heading + "\n")[1]?.match(/^(?:- .*\n)+/)?.[0];
const closedPart = (text: string) => partUnder(HEADING, text);

describe("what a repair is told about the repairs before it", () => {
  it("is nothing in the first round, because nothing was repaired yet", () => {
    const text = fixerText(run(), [review(0, ["src/plan.ts:4 drops the text when the source is empty"])]);
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain(RULE);
  });

  it("is what they closed, with the rule to look for the same cause", () => {
    const text = fixerText(run({ fixRound: 1 }), [
      review(0, ["src/plan.ts:4 drops the text when the source is empty"]),
      review(1, ["src/plan.ts:9 drops the text when the caption changed"]),
    ]);
    expect(text).toContain("- F2 src/plan.ts:9 drops the text when the caption changed");
    expect(closedPart(text)).toBe("- F1 src/plan.ts:4 drops the text when the source is empty\n");
    expect(text).toContain(RULE);
  });

  it("leaves out a finding that is still open", () => {
    const text = fixerText(run({ fixRound: 1 }), [
      review(0, ["src/plan.ts:4 drops the text", "src/plan.ts:30 counts twice"]),
      review(1, ["F1 src/plan.ts:4 still drops the text"]),
    ]);
    expect(closedPart(text)).toBe("- F2 src/plan.ts:30 counts twice\n");
  });

  it("leaves out what belongs to a task that left the run", () => {
    const text = fixerText(run({
      fixRound: 1,
      setAside: [{
        tasks: [{ nodeId: "K2", title: "K2", prompt: "Do K2", waveIndex: 0, ownsPaths: ["src/other.ts"], dependsOn: [] }],
        stuck: ["K2"], findings: ["F1 src/other.ts:1 crashes"], branchName: "feat/run-open-k2", files: ["src/other.ts"],
      }],
    }), [review(0, ["src/other.ts:1 crashes"]), review(1, ["src/plan.ts:9 drops the text"])]);
    expect(text).not.toContain(HEADING);
  });

  const LOST = "src/plan.ts:4 drops the text when the source is empty";

  it("calls nothing closed after a repair that broke off, and hands its findings on", () => {
    const text = fixerText(run({ stage: "fixer", fixRound: 1 }), [
      review(0, [LOST]), stage("fixer", 1, { status: "failed", verdict: null, error: "the agent broke off" }),
    ]);
    expect(partUnder("Known blockers:", text)).toBe("- F1 " + LOST + "\n");
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain(UNCONFIRMED);
  });

  it("names what a blocked repair was started for beside what it reported", () => {
    const text = fixerText(run({ stage: "fixer", fixRound: 1 }), [
      review(0, [LOST]), stage("fixer", 1, { verdict: "blocked", blockers: ["the test does not start"] }),
    ]);
    expect(partUnder("Known blockers:", text)).toContain("the test does not start");
    expect(partUnder(UNCONFIRMED, text)).toBe("- F1 " + LOST + "\n");
    expect(text).not.toContain(HEADING);
  });

  it("calls nothing closed while the checks after the repair fail", () => {
    const text = fixerText(run({ stage: "stage0_verify", fixRound: 1 }), [
      review(0, [LOST]), stage("fixer", 1, {}),
      stage("stage0_verify", 1, { verdict: "blocked", blockers: ["Stage-0 typecheck failed (exit 2): src/plan.ts(4,1)"] }),
    ]);
    expect(partUnder("Known blockers:", text)).toContain("typecheck failed");
    expect(partUnder(UNCONFIRMED, text)).toBe("- F1 " + LOST + "\n");
    expect(text).not.toContain(HEADING);
  });

  it("waits for the reviewer who found it when that one breaks off", () => {
    const security = (record: HandoffStageThreadRecord): HandoffStageThreadRecord =>
      ({ ...record, modelRole: "security-critic", stageKey: record.stageKey.replace("code-critic", "security-critic") });
    const both = { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic", "security-critic"], riskZones: [] };
    const text = fixerText(run({ fixRound: 1, routePlan: both }), [
      review(0, []), security(review(0, ["src/plan.ts:7 prints the token"])),
      review(1, ["src/plan.ts:30 counts twice"]), security({ ...review(1, []), status: "failed", verdict: null, error: "broke off" }),
    ]);
    expect(partUnder("Known blockers:", text)).toBe("- F2 src/plan.ts:30 counts twice\n");
    expect(partUnder(UNCONFIRMED, text)).toBe("- F1 src/plan.ts:7 prints the token\n");
    expect(text).not.toContain(HEADING);
  });

  it("leaves out every earlier finding of a task that left the run", () => {
    const rounds = [
      review(0, ["src/other.ts:1 loses the text when empty", "src/plan.ts:30 counts twice"]),
      review(1, ["src/other.ts:5 loses the text when reworded"]), review(2, ["src/plan.ts:3 still imports src/other.ts"]),
    ];
    const taskOf = (item: string) => [item.startsWith("src/other.ts") ? "K2" : "K1"];
    const text = fixerText(run({
      fixRound: 2,
      setAside: [{
        tasks: [{ nodeId: "K2", title: "K2", prompt: "Do K2", waveIndex: 0, ownsPaths: ["src/other.ts"], dependsOn: [] }],
        stuck: ["K2"], findings: ["F3 src/other.ts:5 loses the text when reworded"], branchName: "feat/run-open-k2", files: ["src/other.ts"],
      }],
    }), rounds, {
      reviews: new Map(rounds.map(({ threadId, blockers }) =>
        [threadId, { tasksByFinding: new Map(blockers.map((item) => [item, taskOf(item)])), noted: [] }])),
    });
    expect(closedPart(text)).toBe("- F2 src/plan.ts:30 counts twice\n");
    expect(text).not.toContain(UNCONFIRMED);
  });

  it("leaves out what the owner accepted in a later wording", () => {
    const later = "src/plan.ts:4 still drops the text because of the header branch";
    const text = fixerText(run({ fixRound: 1 }), [review(0, [LOST]), review(1, ["F1 " + later, "src/plan.ts:30 counts twice"])],
      { acceptedFindingIds: new Set([computeFindingId(later)]) });
    expect(partUnder("Known blockers:", text)).toBe("- F2 src/plan.ts:30 counts twice\n");
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain(UNCONFIRMED);
  });

  it("leaves out what its reviewer now calls a rare case", () => {
    const second = review(1, ["src/plan.ts:30 counts twice"]);
    const text = fixerText(run({ fixRound: 1 }), [review(0, [LOST]), second], {
      reviews: new Map([[second.threadId, {
        tasksByFinding: new Map(), noted: ["src/plan.ts:4 only an empty caption — nobody writes one"], notedNumbers: ["F1"],
      }]]),
    });
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain(UNCONFIRMED);
  });

  it("does not call a finding closed that came back without its number", () => {
    const text = fixerText(run({ fixRound: 1 }), [review(0, [LOST]), review(1, [LOST])]);
    expect(partUnder("Known blockers:", text)).toContain(LOST);
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain(UNCONFIRMED);
  });
});
