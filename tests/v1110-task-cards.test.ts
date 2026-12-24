import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  handoffTaskCardSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffTaskCard,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  buildHierarchicalStagePrompt,
  CARD_MAX_FILES,
  cardProblems,
  cardsToWaveTasks,
  evaluateHandoffAutoTriage,
  pathsCardsRelyOn,
  planNextHandoffTransition,
  taskSizeProblems,
  type HandoffPlannerAction,
} from "@/src/modules/execution-pool";

function card(id: string, extra: Record<string, unknown> = {}): HandoffTaskCard {
  return handoffTaskCardSchema.parse({
    id, result: "Result of " + id + ".", doneWhen: [{ text: "It works", check: "npx vitest run tests/" + id + ".test.ts" }],
    files: ["src/" + id + ".ts", "tests/" + id + ".test.ts"], ...extra,
  });
}

function pipeline(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-cards", runId: "run-cards", projectId: "proj-invented", environmentId: "env-copy",
    workspaceRoot: "/copies/run-cards", hostId: "host-invented", parentThreadId: null, routeKind: "feature",
    workType: "backend", title: "Invented run", goal: "The whole invented request.", qualityLoopMode: "blockers-only",
    maxFixRounds: 2, coderFixAttempts: 1, fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3,
    pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", fixRound: 0,
    currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "tiny", researchRays: [], reviewers: ["code-critic"], riskZones: [] },
    runWorkspace: { mode: "own", sourcePath: "/project" }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStageThreadRecord["stage"], stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-cards", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stageKey.split(":")[2] ?? stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed",
    verdict: "pass", mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}

function threadsOf(actions: readonly HandoffPlannerAction[]) {
  return actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : []));
}

const resume = { type: "manual.resume" as const };

describe("a task card", () => {
  it("becomes a short numbered text for one coder", () => {
    const [task] = cardsToWaveTasks([card("K1", {
      doneWhen: [{ text: "Digits alone are no commit", check: "npx vitest run a" }, { text: "The help text says so" }],
      newFiles: ["./src/new.ts"], readFirst: ["src/K1.ts:40 validateLesson"], doNot: ["Change the version"],
    })]);
    expect(task).toMatchObject({ nodeId: "K1", waveIndex: 0, ownsPaths: ["src/K1.ts", "tests/K1.test.ts", "src/new.ts"] });
    expect(task!.prompt.split("\n")).toEqual([
      "Result: Result of K1.", "Done when:",
      "- K1.1 Digits alone are no commit [check: npx vitest run a]", "- K1.2 The help text says so [a reviewer checks it]",
      "Files to change:", "- src/K1.ts", "- tests/K1.test.ts", "Files to create:", "- src/new.ts",
      "Read first:", "- src/K1.ts:40 validateLesson", "Do not:", "- Change the version",
    ]);
  });

  it("starts as early as its dependencies allow, whatever the order of the list", () => {
    const tasks = cardsToWaveTasks([card("K3", { dependsOn: ["K2"] }), card("K1"), card("K2", { dependsOn: ["K1"] }), card("K4")]);
    expect(tasks.map((task) => [task.nodeId, task.waveIndex])).toEqual([["K3", 2], ["K1", 0], ["K2", 1], ["K4", 0]]);
    // A cycle is reported by the graph check; the wave count only has to end.
    expect(cardsToWaveTasks([card("A", { dependsOn: ["B"] }), card("B", { dependsOn: ["A"] })])).toHaveLength(2);
  });

  it("is sent back with advice when it is too large, and passes with a reason", () => {
    const many = Array.from({ length: CARD_MAX_FILES + 1 }, (_, index) => "src/f" + String(index) + ".ts");
    const big = card("K1", { files: many, doneWhen: many.slice(0, 6).map((text) => ({ text })) });
    const problems = cardProblems([big]).join("\n");
    expect(problems).toContain("K1 owns 21 files, the limit is 20");
    expect(problems).toContain('K1 has 6 "done when" points');
    expect(cardProblems([card("K1", { files: many.slice(0, 15) })])).toEqual([]);
    expect(cardProblems([{ ...big, sizeException: "One rename that touches twenty-one files at once" }])).toEqual([]);
    expect(cardProblems([{ ...big, sizeException: "because" }])).not.toEqual([]);
    expect(cardProblems([card("K1", { doNot: ["x".repeat(1000), "y".repeat(1000), "z".repeat(1000)] })]).join()).toContain("the limit is 2500");
    expect(cardProblems([card("K1", { files: ["src/**"] })]).join()).toContain("instead of a pattern");
    expect(cardProblems([card("K1", { files: [] })]).join()).toContain("names no file");
    expect(cardProblems([card("K1", { files: ["../other/a.ts", "/etc/hosts", "C:\\a.ts"] })]).join()).toContain("start at the project folder");
    expect(cardProblems([card("K1"), card("K2")])).toEqual([]);
  });

  it("relies on files that exist, except those another card creates", () => {
    expect(pathsCardsRelyOn([
      card("K1", { files: ["src/a.ts"], newFiles: ["src/shared.ts"], readFirst: ["docs/map.md:12 the table", "README.md", "the queue code"] }),
      card("K2", { files: ["src/shared.ts", "src\\b.ts"] }),
    ])).toEqual(["src/a.ts", "docs/map.md", "README.md", "src/b.ts"]);
  });

  it("needs no plan, and several cards bring a reviewer for the whole request", () => {
    const decide = (cards: HandoffTaskCard[]) => evaluateHandoffAutoTriage({
      requestedRouteKind: "fix", requestedWorkType: "backend", title: "Invented", fromCards: true, waveTasks: cardsToWaveTasks(cards),
      goal: "Not sure why it fails, see lib/x/a.ts, lib/y/b.ts, lib/z/c.ts and lib/q/d.ts. " + "x".repeat(4000), parallelResearchEnabled: true,
    });
    expect(decide([card("K1")])).toMatchObject({ effectiveRouteKind: "fix", routeSize: "tiny", effectiveParallelResearch: false });
    expect(decide([card("K1"), card("K2")])).toMatchObject({ effectiveRouteKind: "fix", routeSize: "large", effectiveParallelResearch: false });
  });
});

describe("what a coder with a card reads", () => {
  const cards = cardsToWaveTasks([card("K1"), card("K2")]);
  const prompt = (overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>>) => {
    const threads = threadsOf(planNextHandoffTransition(pipeline({ waveTasks: cards, ...overrides }), [], { type: "pipeline.started" }));
    expect(threads.map((thread) => thread.nodeId)).toEqual(["K1", "K2"]);
    return threads[0]!.prompt;
  };
  const fromCards = { version: 1, size: "large", researchRays: [], reviewers: ["code-critic", "spec-critic"], riskZones: [], fromCards: true };

  it("is the card and the place of the request, not the request itself", () => {
    const text = prompt({ routePlan: fromCards });
    expect(text).toContain("K1.1 It works");
    expect(text).toContain("/copies/run-cards/.graph-orchestrator/task.txt");
    expect(text).not.toContain("The whole invented request.");
  });

  it("is the request as well when no file holds it or an architect wrote the task", () => {
    expect(prompt({ routePlan: fromCards, runWorkspace: { mode: "shared", sourcePath: "/project" } })).toContain("The whole invented request.");
    expect(prompt({})).toContain("The whole invented request.");
  });

  it("holds the points of an architect's task, numbered", () => {
    const task: HandoffWaveTask = {
      nodeId: "api", title: "api", prompt: "Build it.", waveIndex: 0, ownsPaths: ["src/api.ts"], dependsOn: [], doneWhen: ["It answers 200"],
    };
    const text = buildHierarchicalStagePrompt("wave_exec", pipeline({ waveTasks: [task] }), { task });
    expect(text).toContain("api.1 It answers 200");
    expect(text).toContain("answer each by its number");
  });
});

describe("a plan of the architect", () => {
  const task = (nodeId: string, count: number, dependsOn: string[] = []): HandoffWaveTask => ({
    nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, dependsOn,
    ownsPaths: Array.from({ length: count }, (_, index) => "src/" + nodeId + String(index) + ".ts"),
  });
  const after = (records: HandoffStageThreadRecord[], overrides = {}) =>
    planNextHandoffTransition(pipeline({ stage: "spec_architect", routePlan: { version: 1, size: "large", researchRays: [], reviewers: ["code-critic"], riskZones: [] }, ...overrides }), records, resume);
  const architect = (key: string, tasks: HandoffWaveTask[]) => record("spec_architect", key, { waveTasks: tasks, modelRole: "spec-architect" });

  it("comes back once with the oversized or broken tasks named", () => {
    for (const [tasks, reason] of [
      [[task("one", 21)], "one owns 21 files"],
      [[task("one", 1, ["ghost"])], "unknown dependency ghost"],
    ] as const) {
      const threads = threadsOf(after([architect("spec_architect", [...tasks])]));
      expect(threads.map((thread) => thread.modelRole)).toEqual(["spec-architect"]);
      expect(threads[0]!.prompt).toContain(reason);
    }
  });

  it("goes on when the second plan is still large, and an older run keeps its plan reviewer", () => {
    const large = [task("one", 21)];
    const second = threadsOf(after([architect("spec_architect", large), architect("spec_architect:r1", large)]));
    expect(second.map((thread) => thread.modelRole)).toEqual(["code-worker"]);
    expect(threadsOf(after([architect("spec_architect", large)], { routePlan: null })).map((thread) => thread.modelRole)).toEqual(["plan-critic"]);
    expect(taskSizeProblems({ ...large[0]!, sizeException: "One rename across twenty-one files" })).toEqual([]);
  });
});

describe("findings between rounds", () => {
  const reviewers = { version: 1 as const, size: "large" as const, researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] };
  const run = (overrides = {}) => pipeline({ routePlan: reviewers, waveTasks: cardsToWaveTasks([card("K1")]), ...overrides });
  const review = (round: number, kind: string, blockers: string[], extra = {}) => record(
    "review_fanout", "review_fanout:r" + String(round) + ":" + kind, { modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass", ...extra },
  );
  const silent = { verdict: "blocked" as const, summary: null };

  it("keep their number from the reviewer to the fixer and back", () => {
    const first = [review(0, "spec-critic", ["K1.1 is missing"]), review(0, "code-critic", ["src/K1.ts:4 crashes on null"])];
    const [fixer] = threadsOf(planNextHandoffTransition(run({ stage: "review_fanout" }), first, resume));
    expect(fixer!.prompt).toContain("- F1 K1.1 is missing\n- F2 src/K1.ts:4 crashes on null");
    // The checks after the first repair failed, so round 1 had no review.
    const passed = { type: "stage0.completed" as const, ok: true, summary: "ok" };
    const again = threadsOf(planNextHandoffTransition(run({ stage: "stage0_verify", fixRound: 2 }), first, passed));
    const [spec, code] = again.map((thread) => thread.prompt);
    expect(spec).toContain("Findings of the previous round:\n- F1 K1.1 is missing");
    expect(spec).not.toContain("F2 src/K1.ts");
    expect(code).toContain("- F2 src/K1.ts:4 crashes on null");
    expect(code).toContain("This is a repair round");
    // A reviewer that is asked again still gets them.
    const lost = record("review_fanout", "review_fanout:r1:code-critic", { modelRole: "code-critic", blockers: ["missing_structured_handoff_status"], ...silent });
    const repeated = threadsOf(planNextHandoffTransition(
      run({ stage: "review_fanout", fixRound: 1 }), [...first, review(1, "spec-critic", []), lost], resume,
    ));
    expect(repeated.map((thread) => thread.stageKey)).toEqual(["review_fanout:r1:code-critic:retry1"]);
    expect(repeated[0]!.prompt).toContain("- F2 src/K1.ts:4 crashes on null");
    const fresh = threadsOf(planNextHandoffTransition(run({ stage: "stage0_verify" }), [], passed)).map((thread) => thread.prompt);
    // A run without a review so far gets the one reviewer, whatever an earlier version planned.
    expect(fresh).toHaveLength(1);
    expect(fresh.join()).not.toContain("repair round");
  });

  it("list every promised point for the reviewer of the goal", () => {
    const threads = threadsOf(planNextHandoffTransition(run({ stage: "stage0_verify" }), [], { type: "stage0.completed", ok: true, summary: "ok" }));
    expect(threads[0]!.prompt).toContain("Points that must be true (each one needs an answer):\n- K1.1 It works");
    expect(threads[0]!.prompt).toContain("Answer each number under Points that must be true in the field points");
  });

  it("do not include a missing verdict: that reviewer is asked again, twice at most", () => {
    const key = "review_fanout:r0:code-critic";
    const noVerdict = (stageKey: string) => record("review_fanout", stageKey, { modelRole: "code-critic", blockers: ["missing_structured_handoff_status"], ...silent });
    const spec = review(0, "spec-critic", []);
    const next = (records: HandoffStageThreadRecord[]) => threadsOf(planNextHandoffTransition(run({ stage: "review_fanout" }), records, resume));
    expect(next([spec, noVerdict(key)]).map((thread) => thread.stageKey)).toEqual([key + ":retry1"]);
    expect(next([spec, noVerdict(key), noVerdict(key + ":retry1")]).map((thread) => thread.stageKey)).toEqual([key + ":retry2"]);
    // Also while another reviewer is still at work, and never the same attempt twice.
    const running = { ...spec, status: "running" as const, verdict: null };
    expect(next([running, noVerdict(key)]).map((thread) => thread.stageKey)).toEqual([key + ":retry1"]);
    expect(next([spec, noVerdict(key), record("review_fanout", key + ":retry1", { modelRole: "code-critic", status: "running", verdict: null })])).toEqual([]);
    // Nobody reads the change in its place: the run waits for the owner and says so.
    const given = planNextHandoffTransition(run({ stage: "review_fanout" }), [spec, noVerdict(key), noVerdict(key + ":retry1"), noVerdict(key + ":retry2")], resume);
    expect(threadsOf(given)).toEqual([]);
    expect(given).toContainEqual(expect.objectContaining({ type: "mark_status", status: "awaiting_human", humanStopReason: "no_progress" }));
    expect(given.flatMap((action) => (action.type === "notify_parent" ? [action.body] : [])).join())
      .toContain("code-critic gave no verdict, so nobody has reviewed what it was to read");
    // A defect somebody else found is repaired first.
    const found = [review(0, "spec-critic", ["K1.1 is missing"]), noVerdict(key), noVerdict(key + ":retry1"), noVerdict(key + ":retry2")];
    const [fixer, ...others] = next(found);
    expect(others).toEqual([]);
    expect(fixer!.stageKey).toBe("fixer:r1");
    expect(fixer!.prompt).toContain("- F1 K1.1 is missing");
    expect(fixer!.prompt).not.toContain("- F2 ");
  });
});
