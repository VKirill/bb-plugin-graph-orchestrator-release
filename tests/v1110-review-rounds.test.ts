import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  boundedPrompt,
} from "@/src/modules/execution-pool/server";
import {
  CARD_MAX_FILES,
  computeFindingId,
  numberFindings,
  planNextHandoffTransition,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";

const NO_VERDICT = "missing_structured_handoff_status";

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: [nodeId + ".1 It works"], ...extra,
  };
}

function change(paths: string[]) {
  return {
    patchPath: ".graph-orchestrator/change.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0",
    fileCount: paths.length, added: 1, deleted: 0, files: paths.map((path) => ({ path, added: 5, deleted: 1, omitted: false })),
  };
}

function run(reviewers: string[], overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-rounds", runId: "run-rounds", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run", hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend",
    title: "Invented run", goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    coderFixAttempts: 2, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers, riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStageThreadRecord["stage"], stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-rounds", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}

const review = (round: string, kind: string, blockers: string[] = [], extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("review_fanout", "review_fanout:" + round + ":" + kind, {
    modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass", ...extra,
  });
/** A reviewer that was asked three times and never gave a verdict. */
const silent = (round: string, kind: string) => ["", ":retry1", ":retry2"].map((suffix) =>
  record("review_fanout", "review_fanout:" + round + ":" + kind + suffix, {
    modelRole: kind, blockers: [NO_VERDICT], verdict: "blocked", summary: null,
  }));
const checks = (key: string, extra: Partial<HandoffStageThreadRecord> = {}) => record("stage0_verify", key, { role: "host", ...extra });

const resume = { type: "manual.resume" as const };
const checksPassed = { type: "stage0.completed" as const, ok: true, summary: "ok" };

function plan(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent = resume) {
  const actions = planNextHandoffTransition(pipeline, records, event);
  const threads = actions.flatMap((action: HandoffPlannerAction) => (action.type === "spawn_threads" ? action.threads : []));
  const statuses = actions.flatMap((action) => (action.type === "mark_status" && action.status !== undefined ? [action.status] : []));
  return { actions, threads, statuses, roles: threads.map((thread) => thread.modelRole) };
}

const bodyOf = ({ actions }: { actions: HandoffPlannerAction[] }): string =>
  String(actions.find((action) => action.type === "notify_parent")?.body);

/** The judge ends its work with a green verdict. */
function judgedGreen(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[]) {
  const judge = record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge", status: "running", verdict: null });
  return plan({ ...pipeline, stage: "merge_judge" }, [...records, judge], {
    type: "thread.idle", threadId: judge.threadId,
    lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_LANE: green\nHANDOFF_SUMMARY: reviewed\nHANDOFF_BLOCKERS: []",
  });
}

describe("a reviewer that stays silent", () => {
  it("sends the run to the owner, and a judge an earlier version started still finishes it", () => {
    const key = "stage0_verify:r0";
    const both = [checks(key), review("r0", "spec-critic"), ...silent("r0", "code-critic")];
    const given = plan(run(["spec-critic", "code-critic"]), both);
    expect(given).toMatchObject({ roles: [], statuses: ["awaiting_human"] });
    expect(bodyOf(given)).toContain("code-critic gave no verdict");
    const judged = judgedGreen(run(["spec-critic", "code-critic"]), both);
    expect(judged).toMatchObject({ roles: [], statuses: ["completed"] });
    // The same when it broke off instead.
    const broken = [checks(key), review("r0", "spec-critic"), review("r0", "code-critic", [], { status: "failed", verdict: null, error: "lost" })];
    expect(plan(run(["spec-critic", "code-critic"]), broken)).toMatchObject({ roles: [], statuses: ["awaiting_human"] });
    expect(judgedGreen(run(["spec-critic", "code-critic"]), broken).statuses).toEqual(["completed"]);
  });

  it("does not fail the run when it was the only one", () => {
    const only = [checks("stage0_verify:r0"), ...silent("r0", "code-critic")];
    const given = plan(run(["code-critic"]), only);
    expect(given).toMatchObject({ roles: [], statuses: ["awaiting_human"] });
    expect(bodyOf(given)).toContain("code-critic gave no verdict");
    // A judge that an earlier version left here is started anew and knows it as well.
    const lost = record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge", status: "running", verdict: null });
    const again = plan(run(["code-critic"], { stage: "merge_judge" }), [...only, lost],
      { type: "thread.failed", threadId: lost.threadId, error: "connection lost" });
    expect(again.roles).toEqual(["merge-judge"]);
    expect(again.threads[0]!.prompt).toContain("code-critic review unavailable");
  });

  it("still leaves the findings of the others open", () => {
    const found = [checks("stage0_verify:r0"), review("r0", "spec-critic", ["K1.1 is missing"]), ...silent("r0", "code-critic")];
    const repaired = plan(run(["spec-critic", "code-critic"]), found);
    // The first repair of a run with two tiers is the coder tier.
    expect(repaired).toMatchObject({ statuses: [], roles: ["code-worker"] });
    const blockers = /Known blockers:\n((?:- .*\n)+)/.exec(repaired.threads[0]!.prompt)?.[1];
    expect(blockers).toBe("- F1 K1.1 is missing\n");
    // A stored judge cannot wave it through either.
    expect(judgedGreen(run(["spec-critic", "code-critic"]), found)).toMatchObject({ statuses: ["awaiting_human"], roles: [] });
  });
});

describe("a finding keeps one number in the whole run", () => {
  const two = ["spec-critic", "code-critic"];

  it("also when another reviewer stayed silent", () => {
    const first = [...silent("r0", "spec-critic"), review("r0", "code-critic", ["src/K1.ts:4 crashes on null"])];
    expect(plan(run(two), first).threads[0]!.prompt).toContain("- F1 src/K1.ts:4 crashes on null");
    const next = plan(run(two, { stage: "stage0_verify", fixRound: 1 }), first, checksPassed);
    expect(next.threads[1]!.prompt).toContain("Findings of the previous round:\n- F1 src/K1.ts:4 crashes on null");
  });

  it("when it is still open, and a new finding gets the next free number", () => {
    const rounds = [
      review("r0", "spec-critic", ["K1.1 is missing"]), review("r0", "code-critic", ["src/K1.ts:4 crashes on null"]),
      review("r1", "spec-critic", ["K1.2 is missing"]), review("r1", "code-critic", ["F2 src/K1.ts:4 still crashes on null"]),
    ];
    const fixer = plan(run(two, { fixRound: 1 }), rounds).threads[0]!.prompt;
    expect(fixer).toContain("- F3 K1.2 is missing\n- F2 src/K1.ts:4 still crashes on null");
    expect(fixer).not.toContain("F1 F2");
    const [spec, code] = plan(run(two, { stage: "stage0_verify", fixRound: 2 }), rounds, checksPassed).threads;
    expect(spec!.prompt).toContain("- F3 K1.2 is missing");
    expect(code!.prompt).toContain("- F2 src/K1.ts:4 still crashes on null");
  });

  it("and a number the run never gave is not believed", () => {
    expect(numberFindings(["F5 key does not refresh", "x"])).toEqual([{ id: "F1", text: "F5 key does not refresh" }, { id: "F2", text: "x" }]);
    expect(numberFindings(["F2 a", "[F2] b", "c"], 4)).toEqual([{ id: "F2", text: "a" }, { id: "F5", text: "b" }, { id: "F6", text: "c" }]);
    expect(computeFindingId("F12 src/a.ts:4 crashes on null")).toBe(computeFindingId("src/a.ts:4 crashes on null"));
  });

  it("while a failed check gets a number of its own kind", () => {
    const failed = { type: "stage0.completed" as const, ok: false, blockers: ["npm test failed: invented"] };
    expect(plan(run(two, { stage: "stage0_verify" }), [], failed).threads[0]!.prompt).toContain("- C1 npm test failed: invented");
  });
});

describe("a reviewer with findings", () => {
  const grown = change(["a", "b", "c", "d", "e", "f"].map((name) => "src/" + name + ".ts"));

  it("comes back even when the repair made the change small again", () => {
    const first = [review("r0", "spec-critic", ["K1.1 is missing"]), review("r0", "code-critic", ["src/a.ts:4 crashes"])];
    expect(plan(run(["code-critic"], { stage: "stage0_verify", reviewChange: grown }), [], checksPassed).roles).toEqual(["code-critic"]);
    const next = plan(run(["code-critic"], { stage: "stage0_verify", fixRound: 1, reviewChange: change(["src/a.ts"]) }), first, checksPassed);
    expect(next.roles).toEqual(["spec-critic", "code-critic"]);
    expect(next.threads[0]!.prompt).toContain("- F1 K1.1 is missing");
    expect(next.threads[1]!.prompt).toContain("- F2 src/a.ts:4 crashes");
    expect(next.threads[1]!.prompt).not.toContain("No spec reviewer runs beside you");
  });

  it("is heard before a small fix may go out without a review", () => {
    const fix = run(["code-critic"], {
      routeKind: "fix", stage: "stage0_verify", quickLoopEligible: true, reviewChange: change(["src/a.ts"]),
      routePlan: { version: 1, size: "tiny", researchRays: [], reviewers: ["code-critic"], riskZones: [] },
    });
    const next = (pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[]) =>
      planNextHandoffTransition(pipeline, records, checksPassed, { directQuickLoopDelivery: true });
    expect(next(fix, []).some((action) => action.type === "spawn_threads")).toBe(false);
    const reviewed = next({ ...fix, fixRound: 1 }, [review("r0", "code-critic", ["src/auth.ts:4 lets everybody in"])]);
    expect(reviewed.some((action) => action.type === "spawn_threads")).toBe(true);
  });
});

describe("an agent that replaces a lost one knows the same", () => {
  const lose = (record: HandoffStageThreadRecord): HandoffPlannerEvent => ({
    type: "thread.infrastructure_interrupted", threadId: record.threadId, kind: "host_daemon_disconnected", error: null, now: 5, hostConnected: true,
  });
  const first = review("r0", "code-critic", ["src/K1.ts:4 crashes on null"]);

  it("as a reviewer of a repair", () => {
    const running = review("r1", "code-critic", [], { status: "running", verdict: null });
    const { threads } = plan(run(["code-critic"], { fixRound: 1 }), [first, running], lose(running));
    expect(threads).toHaveLength(1);
    expect(threads[0]!.prompt).toContain("- F1 src/K1.ts:4 crashes on null");
    expect(threads[0]!.prompt).toContain("This is a repair round");
    expect(threads[0]!.prompt).toContain("The program decides from the effect what holds the run");
    expect(threads[0]!.prompt).toContain("The next rarer variant of a finding that was just closed is rare_case");
  });

  it("as a fixer", () => {
    const running = record("fixer", "fixer:r1", { role: "code-worker", modelRole: "code-worker", status: "running", verdict: null });
    const { threads } = plan(run(["code-critic"], { stage: "fixer", fixRound: 1 }), [first, running], lose(running));
    expect(threads[0]!.prompt).toContain("Known blockers:\n- F1 src/K1.ts:4 crashes on null");
  });

  it("as a reviewer of a closing round, asked again or replaced", () => {
    const closing = run(["code-critic"], {
      closingRound: 1, closingHistory: [{ round: 1, openItems: ["src/K1.ts:9 loses the last row"] }],
    });
    const key = "review_fanout:c1:code-critic";
    const quiet = record("review_fanout", key, { modelRole: "code-critic", blockers: [NO_VERDICT], verdict: "blocked" });
    const running = record("review_fanout", key, { modelRole: "code-critic", status: "running", verdict: null });
    for (const { threads } of [plan(closing, [quiet]), plan(closing, [running], lose(running))]) {
      expect(threads.map((thread) => thread.modelRole)).toEqual(["code-critic"]);
      expect(threads[0]!.prompt).toContain("src/K1.ts:9 loses the last row");
    }
  });
});

describe("a plan that a program sends back", () => {
  const large = task("one", { prompt: "UNIQUE-PROMPT-ONE", ownsPaths: Array.from({ length: CARD_MAX_FILES + 1 }, (_, index) => "src/one" + String(index) + ".ts") });
  const good = task("two", { prompt: "UNIQUE-PROMPT-TWO" });
  const architect = (key: string, extra: Partial<HandoffStageThreadRecord>) => record("spec_architect", key, { modelRole: "spec-architect", ...extra });
  const planning = (extra = {}) => run(["code-critic"], { stage: "spec_architect", waveTasks: [], ...extra });

  it("reaches the next architect whole, and is stored", () => {
    const { actions, threads } = plan(planning(), [architect("spec_architect", { waveTasks: [large, good] })]);
    expect(actions).toContainEqual(expect.objectContaining({ type: "mark_status", waveTasks: [large, good] }));
    expect(threads[0]!.stageKey).toBe("spec_architect:r1");
    for (const text of ["one owns 21 files", "UNIQUE-PROMPT-ONE", "UNIQUE-PROMPT-TWO", "doneWhen: two.1 It works"]) {
      expect(threads[0]!.prompt).toContain(text);
    }
    expect(threads[0]!.prompt).not.toContain("previous plan_critic blockers");
  });

  it("gets its chance also when the first answer held no plan at all", () => {
    const empty = architect("spec_architect", { verdict: "blocked", blockers: [NO_VERDICT] });
    for (const [tasks, reason] of [
      [[task("one", { dependsOn: ["ghost"] })], "unknown dependency ghost"],
      [[large], "one owns 21 files"],
      [[task("one", { dependsOn: ["two"] }), task("two", { waveIndex: 1 })], "one in wave 0 depends on two, which runs only in wave 1"],
    ] as const) {
      const sent = plan(planning(), [empty, architect("spec_architect:r1", { waveTasks: [...tasks] })]);
      expect(sent).toMatchObject({ roles: ["spec-architect"], statuses: [] });
      expect(sent.threads[0]!.stageKey).toBe("spec_architect:r2");
      expect(sent.threads[0]!.prompt).toContain(reason);
    }
    const fits = plan(planning(), [empty, architect("spec_architect:r1", { waveTasks: [good] })]);
    expect(fits.roles).toEqual(["code-worker"]);
  });
});

describe("many promised points", () => {
  it("all reach the reviewer of the goal, shortened alike when they do not fit", () => {
    const tasks = (count: number) => Array.from({ length: count }, (_, index) => {
      const id = "K" + String(index + 1);
      return task(id, { doneWhen: Array.from({ length: 5 }, (_unused, point) => id + "." + String(point + 1) + " " + "long text ".repeat(34)) });
    });
    const listed = (count: number) => {
      const waveTasks = tasks(count);
      const { threads } = plan(run(["spec-critic"], { stage: "stage0_verify", waveTasks, reviewChange: change(["src/a.ts"]) }), [], checksPassed);
      const prompt = boundedPrompt(threads[0]!.prompt);
      expect(prompt).not.toContain("prompt truncated");
      return { prompt, missing: waveTasks.flatMap((entry) => entry.doneWhen!).filter((point) => !prompt.includes("- " + point.split(" ")[0]! + " long")) };
    };
    expect(listed(2)).toMatchObject({ missing: [] });
    expect(listed(2).prompt).not.toContain("shortened here");
    const many = listed(60);
    expect(many.missing).toEqual([]);
    expect(many.prompt).toContain("Long ones are shortened here");
  });
});
