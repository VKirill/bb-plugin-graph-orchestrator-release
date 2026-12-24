import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import {
  evaluateHandoffAutoTriage,
  extractStructuredHandoffVerdict,
  handoffOwnsPathsOverlap,
  MAX_STAGE_PROMPT_CHARS,
  numberClosingItems,
  planNextHandoffTransition,
  readsPlanFile,
  renderPlanFile,
  selectNextWaveTasksToDispatch,
  splitFindingLabel,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const NO_VERDICT = "missing_structured_handoff_status";
const ZONES = ["migrations/**", "**/migrations/**", "billing/**", "**/billing/**", "auth/**", "**/auth/**", "AGENTS.md"];

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Task " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: ["It works"], ...extra,
  };
}

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}, reviewers = ["spec-critic", "code-critic"]): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-recheck", runId: "run-recheck", projectId: "proj-invented", environmentId: "env-copy",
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
    stageThreadId: "st-" + String(clock), pipelineId: "hp-recheck", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}
const review = (round: string, kind: string, blockers: string[] = []) => record("review_fanout", "review_fanout:" + round + ":" + kind, {
  modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass",
});
const silent = (round: string, kind: string) => ["", ":retry1", ":retry2"].map((suffix) =>
  record("review_fanout", "review_fanout:" + round + ":" + kind + suffix, { modelRole: kind, blockers: [NO_VERDICT], verdict: "blocked", summary: null }));
const checks = (round: string) => record("stage0_verify", "stage0_verify:" + round, { role: "host" });
const architect = (key: string, extra: Partial<HandoffStageThreadRecord>) =>
  record("spec_architect", key, { role: "pm-readonly", modelRole: "spec-architect", ...extra });

function plan(
  pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent = { type: "manual.resume" }, accepted?: ReadonlySet<string>,
) {
  const actions = planNextHandoffTransition(pipeline, records, event, accepted === undefined ? {} : { acceptedFindingIds: accepted });
  const threads = actions.flatMap((action: HandoffPlannerAction) => (action.type === "spawn_threads" ? action.threads : []));
  const marks = actions.flatMap((action) => (action.type === "mark_status" ? [action] : []));
  return { actions, threads, marks, roles: threads.map((thread) => thread.modelRole), prompt: threads[0]?.prompt ?? "" };
}
const answer = (pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], open: HandoffStageThreadRecord, text: string) =>
  plan(pipeline, [...records, { ...open, status: "running", verdict: null }], { type: "thread.idle", threadId: open.threadId, lastAssistantText: text });
const blockersIn = (prompt: string) => (/Known blockers:\n((?:- .*\n)+)/.exec(prompt)?.[1] ?? "").trim().split("\n");

describe("the number of a finding", () => {
  it("is not the number of a card's point", () => {
    expect(splitFindingLabel("F10.1 missing export")).toEqual({ label: null, text: "F10.1 missing export" });
    for (const text of ["F2 still open", "[F2] still open", "F2: still open", "F2 — still open", "- F2. still open"]) {
      expect(splitFindingLabel(text)).toEqual({ label: "F2", text: "still open" });
    }
  });

  it("belongs to the reviewer that was given it", () => {
    const { prompt } = plan(run({ fixRound: 1 }), [
      checks("r0"), review("r0", "spec-critic", ["K1.1 is missing"]), review("r0", "code-critic", ["crash in src/K1.ts:3"]),
      record("fixer", "fixer:r1"), checks("r1"),
      review("r1", "spec-critic", ["F1 K1.1 is still missing"]), review("r1", "code-critic", ["F1 another leak in src/K1.ts:9"]),
    ]);
    expect(blockersIn(prompt)).toEqual(["- F1 K1.1 is still missing", "- F3 another leak in src/K1.ts:9"]);
  });

  it("stays the same from a closing round to the next, and a new finding never takes a used one", () => {
    const first = run({ closingRound: 1, closingHistory: [{ round: 1, openItems: ["C1 src/K1.ts:9 loses the last row", "F2 a leak"] }], stage: "merge_judge" });
    const records = [checks("c1"), review("c1", "code-critic", ["F2 the leak is still there", "a fresh crash"])];
    const judge = plan(first, records);
    expect(blockersIn(judge.prompt)).toEqual([
      "- C1 src/K1.ts:9 loses the last row", "- F2 a leak | still open: the leak is still there", "- F3 a fresh crash",
    ]);
    expect(numberClosingItems(first, records, ["C1 src/K1.ts:9 still loses it", "F3 a fresh crash", "src/K1.ts:20 regression"], () => true))
      .toEqual(["C1 src/K1.ts:9 still loses it", "F3 a fresh crash", "F4 src/K1.ts:20 regression"]);
  });

  it("does not move when a reviewer answers after the repair has started", () => {
    const db = new Database(":memory:");
    let now = 1000;
    const repo = createHandoffSqliteRepo({
      storage: { database: () => db, migrate: (target: Database.Database, sql: readonly string[]) => { for (const one of sql) target.exec(one); } },
    } as unknown as BbPluginApi, { nowFn: () => now });
    repo.migrate();
    const { pipelineId } = repo.createPipeline({
      runId: "run-late", projectId: "proj-invented", environmentId: null, workspaceRoot: null, hostId: null, parentThreadId: null,
      routeKind: "fix", title: "Late", goal: "Fix it.", qualityLoopMode: "blockers-only", maxFixRounds: 2, autoEscalateFailures: 2,
      maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "review_fanout", waveTasks: [],
    } as unknown as Parameters<typeof repo.createPipeline>[0]);
    const add = (stage: "review_fanout" | "fixer", stageKey: string, threadId: string) => {
      now += 1000;
      repo.insertStageThreadSync({ pipelineId, stage, stageKey, threadId, role: "critic", modelRole: "spec-critic", providerId: null, model: null, waveIndex: null, nodeId: null });
    };
    const late = { status: "completed" as const, verdict: "fail" as const, blockers: ["late finding"] };
    add("review_fanout", "review_fanout:r0:spec-critic", "thr-early");
    repo.completeStageThread({ threadId: "thr-early", status: "failed", error: "stalled" });
    expect(repo.completeStageThread({ threadId: "thr-early", ...late })?.status).toBe("completed");
    add("review_fanout", "review_fanout:r1:spec-critic", "thr-late");
    repo.completeStageThread({ threadId: "thr-late", status: "failed", error: "stalled" });
    add("fixer", "fixer:r2", "thr-fixer");
    expect(repo.completeStageThread({ threadId: "thr-late", ...late })).toMatchObject({ status: "failed", blockers: [] });
    db.close();
  });
});

describe("half an answer", () => {
  it("is none when it decides about the work of others", () => {
    const cut = "HANDOFF_STATUS: pass";
    expect(extractStructuredHandoffVerdict(cut, "wave_exec").status).toBe("pass");
    for (const stage of ["review_fanout", "plan_critic", "merge_judge"] as const) {
      expect(extractStructuredHandoffVerdict(cut, stage)).toMatchObject({ status: "blocked", blockers: [NO_VERDICT] });
    }
    const whole = cut + "\nHANDOFF_SUMMARY: fine\nHANDOFF_BLOCKERS: []";
    expect(extractStructuredHandoffVerdict(whole, "review_fanout").status).toBe("pass");
    expect(extractStructuredHandoffVerdict(whole, "merge_judge").blockers).toEqual([NO_VERDICT]);
    expect(extractStructuredHandoffVerdict("**HANDOFF_LANE:** green\n" + whole, "merge_judge")).toMatchObject({ status: "pass", mergeLane: "green" });
    expect(extractStructuredHandoffVerdict("HANDOFF_STATUS: blocked\nHANDOFF_STOP_REASON: owner_input", "merge_judge").blockers).toEqual([]);
  });

  it("keeps the findings it lists, and nobody has to repair the missing line", () => {
    expect(extractStructuredHandoffVerdict('HANDOFF_BLOCKERS: ["a crash"]', "review_fanout")).toMatchObject({ status: "blocked", blockers: ["a crash"] });
    expect(extractStructuredHandoffVerdict("HANDOFF_STATUS: fail\nHANDOFF_SUMMARY: The export is missing", "review_fanout").blockers).toEqual(["The export is missing"]);
    const { roles, prompt } = plan(run(), [checks("r0"), review("r0", "spec-critic"), review("r0", "code-critic", ["a crash", NO_VERDICT])]);
    expect(roles).toHaveLength(1);
    expect(blockersIn(prompt)).toEqual(["- F1 a crash"]);
  });

  it("from the judge is asked for again and never finishes the run", () => {
    const records = [checks("r0"), review("r0", "spec-critic"), review("r0", "code-critic")];
    const pipeline = run({ stage: "merge_judge" });
    const judge = record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge" });
    const again = answer(pipeline, records, judge, "HANDOFF_STATUS: pass");
    expect(again.roles).toEqual(["merge-judge"]);
    expect(again.threads[0]!.stageKey).toBe("merge_judge:r0:retry1");
    const third = [0, 1].map((index) => ({ ...judge, stageKey: "merge_judge:r0" + (index === 0 ? "" : ":retry1"), blockers: [NO_VERDICT], verdict: "blocked" as const }));
    const last = answer(pipeline, [...records, ...third], { ...judge, stageKey: "merge_judge:r0:retry2", threadId: "thr-last" }, "HANDOFF_STATUS: pass");
    expect(last.marks[0]).toMatchObject({ status: "failed" });
  });
});

describe("a silent reviewer", () => {
  it("is nobody: the run waits for the owner and names who did not read it", () => {
    const { roles, marks, actions } = plan(run({ fixRound: 1 }), [
      checks("r0"), review("r0", "spec-critic", ["K1.1 loses the last row"]), review("r0", "code-critic"),
      record("fixer", "fixer:r1"), checks("r1"), ...silent("r1", "spec-critic"), review("r1", "code-critic"),
    ]);
    expect(roles).toEqual([]);
    expect(marks).toEqual([expect.objectContaining({ status: "awaiting_human", humanStopReason: "no_progress" })]);
    expect(actions.flatMap((action) => (action.type === "notify_parent" ? [action.body] : [])).join())
      .toContain("spec-critic gave no verdict, so nobody has reviewed what it was to read");
  });

  it("knows its closing items and the missing review also for documents and when it is replaced", () => {
    const pipeline = run({
      routeKind: "docs", workType: "research-docs", routePlan: null, stage: "merge_judge", closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["F1 the table loses the last row"] }],
    });
    const judge = record("merge_judge", "merge_judge:c1", { modelRole: "merge-judge", status: "running", verdict: null });
    const { prompt } = plan(pipeline, [...silent("c1", "spec-critic"), judge], { type: "thread.failed", threadId: judge.threadId, error: "invented crash" });
    expect(prompt).toContain("F1 the table loses the last row");
    expect(prompt).toContain("spec-critic review unavailable");
  });
});

describe("a plan", () => {
  const planning = (extra: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}) => run({ stage: "spec_architect", waveTasks: [], ...extra });

  it("is asked for again when the answer held none, and the sent back one is not used instead", () => {
    const empty = plan(planning(), [architect("spec_architect", {})]);
    expect(empty.threads.map((thread) => thread.stageKey)).toEqual(["spec_architect:r1"]);
    expect(empty.prompt).toContain("held no plan that can be read");
    const tooLarge = task("K1", { prompt: "x".repeat(3000) });
    const revision = plan(planning({ waveTasks: [tooLarge] }), [architect("spec_architect", { waveTasks: [tooLarge] }), architect("spec_architect:r1", {})]);
    expect(revision.threads.map((thread) => thread.stageKey)).toEqual(["spec_architect:r2"]);
    expect(revision.prompt).toContain("K1 is 3000 characters long");
    // The caller's own tasks are a plan already, and a harmless one needs no reviewer.
    const given = plan(planning({ waveTasks: [task("K1"), task("K2")] }), [architect("spec_architect", {})]);
    expect(given.roles).toEqual(["code-worker", "code-worker"]);
  });

  it("with one unreadable task is no plan, because its part of the goal would be lost", () => {
    const text = "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: ok\nHANDOFF_BLOCKERS: []\nHANDOFF_WAVE_TASKS: " + JSON.stringify([task("K1"), { ...task("K2"), ownsPaths: "src/b.ts" }]);
    expect(extractStructuredHandoffVerdict(text, "spec_architect").waveTasks).toEqual([]);
  });

  it("gets a full first review even after a program had sent it back", () => {
    const good = [task("K1"), task("K2")];
    const records = [architect("spec_architect", { waveTasks: [task("K1", { dependsOn: ["K9"] })] }), architect("spec_architect:r1", { waveTasks: good })];
    // Only a risky plan still has a reviewer.
    const { roles, prompt } = plan(planning({ riskTier: "high" }), records);
    expect(roles).toEqual(["plan-critic"]);
    expect(prompt).not.toContain("verify ONLY");
    const critic = record("plan_critic", "plan_critic:r1", { modelRole: "plan-critic", verdict: "fail", blockers: ["K2 misses the export"] });
    const second = plan(planning({ waveTasks: good, riskTier: "high" }), [...records, critic, architect("spec_architect:r2", { verdict: "blocked", blockers: [NO_VERDICT] }), architect("spec_architect:r3", { waveTasks: good })]);
    expect(second.prompt).toContain("verify ONLY");
    expect(blockersIn(second.prompt)).toEqual(["- K2 misses the export"]);
  });

  it("is not sent to the architect because its reviewer stayed silent", () => {
    const critic = record("plan_critic", "plan_critic", { modelRole: "plan-critic", verdict: "blocked", blockers: [NO_VERDICT] });
    const { roles, threads } = plan(run({ stage: "plan_critic" }), [architect("spec_architect", { waveTasks: [task("K1")] }), critic]);
    expect(roles).toEqual(["plan-critic"]);
    expect(threads[0]!.stageKey).toBe("plan_critic:retry1");
  });

  it("lies in the copy in full for everyone who judges it", () => {
    const tasks = Array.from({ length: 12 }, (_, index) => task("K" + String(index + 1), { prompt: "p".repeat(2200) + " end-of-K" + String(index + 1) }));
    const own = { mode: "own" as const, sourcePath: "/work/project" };
    const pipeline = run({ stage: "plan_critic", waveTasks: tasks, runWorkspace: own });
    const { prompt } = plan(pipeline, []);
    expect(prompt).toContain("/copies/run/.graph-orchestrator/plan.txt");
    expect(readsPlanFile("plan_critic", pipeline)).toBe(true);
    expect(readsPlanFile("wave_exec", pipeline)).toBe(false);
    expect(readsPlanFile("plan_critic", run({ waveTasks: tasks }))).toBe(false);
    const file = renderPlanFile(tasks);
    for (const { nodeId } of tasks) expect(file).toMatch(new RegExp("- " + nodeId + "\\.1 It works[^]*end-of-" + nodeId + "\n"));
  });
});

describe("the points of sixty cards", () => {
  const sixty = (prefix: string) => Array.from({ length: 60 }, (_, index) => {
    const nodeId = prefix + String(index + 100);
    return task(nodeId, { doneWhen: Array.from({ length: 5 }, () => "words ".repeat(30).trim()) });
  });
  const reviewPrompt = (tasks: HandoffWaveTask[]) => plan(run({ waveTasks: tasks }), [checks("r0")]).prompt;

  it("keep every number whole while only their texts are shortened", () => {
    const tasks = sixty("card-");
    const prompt = reviewPrompt(tasks);
    const lost = tasks.flatMap(({ nodeId }) => [1, 2, 3, 4, 5].map((point) => "- " + nodeId + "." + String(point) + " words")).filter((line) => !prompt.includes(line));
    expect(lost).toEqual([]);
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
  });

  it("are named as a range per card when even the numbers do not fit", () => {
    const tasks = sixty("a-card-with-a-name-that-is-as-long-as-anyone-would-ever-write-it-down-");
    const prompt = reviewPrompt(tasks);
    const lost = tasks.map(({ nodeId }) => "- " + nodeId + ".1 to " + nodeId + ".5: ").filter((line) => !prompt.includes(line));
    expect(lost).toEqual([]);
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
  });
});

describe("who answers for the goal", () => {
  const change = {
    patchPath: ".graph-orchestrator/change.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0", fileCount: 1, added: 1, deleted: 0,
    files: [{ path: "src/login.css", added: 1, deleted: 0, omitted: false }],
  };
  const answering = (threads: ReturnType<typeof plan>["threads"]) =>
    threads.filter((thread) => thread.prompt.includes("Answer each number under Points that must be true in the field points")).map((thread) => thread.modelRole);
  const styled = { routeKind: "fix", workType: "frontend-design", reviewChange: change };

  it("is the one reviewer of a new run", () => {
    const { roles, threads } = plan(run(styled), [checks("r0")]);
    expect(roles).toEqual(["code-critic"]);
    expect(answering(threads)).toEqual(["code-critic"]);
  });

  it("is the visual reviewer when only a security reviewer stands beside it in an older run", () => {
    const { roles, threads } = plan(run({ ...styled, fixRound: 1 }, ["security-critic", "visual-critic"]), [
      checks("r0"), review("r0", "security-critic"), review("r0", "visual-critic", ["src/login.css:1 hides the button"]),
      record("fixer", "fixer:r1"), checks("r1"),
    ]);
    expect(roles).toEqual(["security-critic", "visual-critic"]);
    expect(answering(threads)).toEqual(["visual-critic"]);
  });
});

describe("tasks of one wave", () => {
  const select = (tasks: HandoffWaveTask[], completedNodeIds: string[] = [], runningNodeIds: string[] = []) => selectNextWaveTasksToDispatch({
    tasks, waveIndex: 0, completedNodeIds, runningNodeIds, maxParallelWorkers: 3, pilotFirstRequired: true,
  }).map((entry) => entry.nodeId);

  it("start with what the pilot waits for, then the pilot, then the rest", () => {
    const tasks = [task("A", { dependsOn: ["B"], isPilot: true }), task("B"), task("C")];
    expect(select(tasks)).toEqual(["B"]);
    expect(select(tasks, [], ["B"])).toEqual([]);
    expect(select(tasks, ["B"])).toEqual(["A"]);
    expect(select(tasks, ["A", "B"])).toEqual(["C"]);
  });

  it("collide when a pattern with a slash in braces covers the file of another", () => {
    expect(handoffOwnsPathsOverlap(["src/{api/x,ui/y}.ts"], ["src/api/x.ts"])).toBe(true);
    expect(handoffOwnsPathsOverlap(["src/app/[id]/page.tsx"], ["src/app/[slug]/page.tsx"])).toBe(false);
  });
});

describe("files named in a request", () => {
  const triage = (goal: string, extra: Partial<Parameters<typeof evaluateHandoffAutoTriage>[0]> = {}) => evaluateHandoffAutoTriage({
    requestedRouteKind: "fix", requestedWorkType: "backend", title: "Work", goal, slopFreeZones: ZONES, ...extra,
  });

  it("are found in every usual spelling", () => {
    const spellings: [string, string][] = [
      ["Fix src/app/(auth)/login/page.tsx", "src/app/(auth)/login/page.tsx"], ["Fix (src/app/[id]/auth.ts)", "src/app/[id]/auth.ts"],
      ["Fix /Users/me/app/src/auth/gate.ts:40", "Users/me/app/src/auth/gate.ts"], ["Fix C:\\app\\src\\auth.ts", "app/src/auth.ts"],
      ["Fix **src/auth.ts**, please", "src/auth.ts"], ["Исправь «src/auth.ts».", "src/auth.ts"], ["Fix src/auth.ts#L40-L50", "src/auth.ts"],
      ["Почини docker-compose.yml", "docker-compose.yml"], ["Fix the Dockerfile.", "Dockerfile"], ["Fix httpAuth/client.ts", "httpAuth/client.ts"],
    ];
    for (const [goal, path] of spellings) {
      expect({ goal, paths: triage(goal).knownPaths }).toEqual({ goal, paths: [path] });
      expect({ goal, risks: triage(goal).signals.highRiskHits.length > 0 }).toEqual({ goal, risks: true });
    }
  });

  it("are not versions, addresses, products or sentences", () => {
    const goal = "Built with Nest.js and Auth.js. Upgrade from v1.10/v1.11 on Node 20/22.1, see http://localhost:3000/login/index.html, " +
      "localhost:3000/login/index.html, example.com/login/index.html, github.com/org/repo.git and and/or.Then write to login@example.com.";
    expect(triage(goal).knownPaths).toEqual([]);
    expect(triage("Fix `Auth.js` and App.js").knownPaths).toEqual(["Auth.js", "App.js"]);
  });

  it("stay when only a test of the same name has a folder", () => {
    const decision = triage("Fix billing.py, its test is tests/billing.py");
    expect(decision.knownPaths).toEqual(["billing.py", "tests/billing.py"]);
    expect(decision.signals.highRiskHits).toContain("payments/billing");
  });

  it("are read quickly in the longest request", () => {
    for (const piece of ["a.", "a/", "(a", "[a]/", "\\", "a-b_c.", "(a)/", "auth.ts", "x@y.", "aaaaaaaaaa", "a.com", "-a", "a:1", "a+"]) {
      const started = performance.now();
      triage(piece.repeat(Math.floor(12000 / piece.length)));
      expect({ piece, slow: performance.now() - started > 1500 }).toEqual({ piece, slow: false });
    }
  });

  it("make it code work, whatever the type of the request", () => {
    expect(triage("Fix src/auth.ts", { requestedWorkType: "research-docs" })).toMatchObject({ effectiveWorkType: "backend" });
    expect(triage("Write about src/auth.ts", { requestedRouteKind: "docs", requestedWorkType: "research-docs" })).toMatchObject({ effectiveWorkType: "research-docs" });
    expect(triage("Change the page", { requestedWorkType: "marketing-ads", waveTasks: [task("K1", { ownsPaths: ["src/page.tsx"] })], fromCards: true }))
      .toMatchObject({ effectiveWorkType: "frontend-design" });
    expect(triage("New texts, tone as in src/page.tsx", { requestedRouteKind: "feature", requestedWorkType: "marketing-ads" })).toMatchObject({ effectiveWorkType: "marketing-ads" });
  });

  it("bring checks and a code reviewer when only the plan names them", () => {
    const pipeline = run({ workType: "marketing-ads", routePlan: null, stage: "wave_exec", waveTasks: [task("K1")] });
    const worker = record("wave_exec", "wave_exec:w0:K1", { nodeId: "K1", waveIndex: 0 });
    expect(plan(pipeline, [worker]).actions.some((action) => action.type === "run_host_stage0")).toBe(true);
    expect(plan({ ...pipeline, stage: "stage0_verify" }, [worker, checks("r0")]).roles).toContain("code-critic");
    const texts = run({ workType: "marketing-ads", routePlan: null, stage: "wave_exec", waveTasks: [task("K1", { ownsPaths: ["posts/a.md"] })] });
    expect(plan(texts, [worker]).roles).toEqual(["content-editor"]);
  });
});
