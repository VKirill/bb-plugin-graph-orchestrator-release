import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffSetAside,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { stageResultInputSchema, WHOLE_CHANGE, type StageResultInput } from "@/src/contracts/stage-result-schemas";
import {
  buildHierarchicalStagePrompt,
  buildPrBody,
  computeFindingId,
  pathRootsOf,
  planNextHandoffTransition,
  renderRunPassport,
  splitPlan,
  stageResultParameters,
  stageResultProblems,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import {
  createRunWorkspaceOnHost,
  removeRunWorkspaceOnHost,
  takeOutTaskFilesOnHost,
} from "@/src/modules/execution-pool/server/host";
import { formatWaveExecutionDetail } from "@/src/modules/pm-room/ui";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const OWN = {
  mode: "own", sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/copies/run", branchName: "feat/run",
  baseCommit: "a".repeat(40),
};

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: [nodeId + ".1 It works"], ...extra,
  };
}

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-aside", runId: "run-aside", projectId: "proj-invented", environmentId: "env-copy", workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: "thr-owner", routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 1,
    fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 2, currentWaveIndex: 0,
    waveTasks: [task("K1"), task("K2"), task("K3")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] },
    runWorkspace: OWN, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-aside", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}
const coder = (nodeId: string, extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("wave_exec", "wave_exec:w0:" + nodeId, { nodeId, waveIndex: 0, modelRole: "code-worker", ...extra });
const fixer = (round: number, extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("fixer", "fixer:r" + String(round), { modelRole: "code-worker", ...extra });
const review = (round: number, kind: string, blockers: string[] = []) =>
  record("review_fanout", "review_fanout:r" + String(round) + ":" + kind, {
    modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass",
  });

/** The third task still has a finding when the second repair was reviewed. */
function reviewed(blockers = ["src/K3.ts:4 loses the last line"]) {
  const code = review(2, "code-critic", blockers);
  return { code, records: [coder("K1"), coder("K2"), coder("K3"), fixer(1), fixer(2), review(2, "spec-critic"), code] };
}

function plan(
  pipeline: HandoffPipelineRecord,
  records: HandoffStageThreadRecord[],
  openTasks: Record<string, string[]> = {},
  event: HandoffPlannerEvent = { type: "manual.resume" },
) {
  const actions = planNextHandoffTransition(pipeline, records, event, { openTasksOf: new Map(Object.entries(openTasks)) });
  return {
    actions,
    aside: actions.flatMap(action => (action.type === "mark_status" && action.setAside !== undefined ? [action] : []))[0],
    checks: actions.filter(action => action.type === "run_host_stage0").length,
    notices: actions.flatMap(action => (action.type === "notify_parent" ? [action.title + ": " + action.body] : [])),
    threads: actions.flatMap(action => (action.type === "spawn_threads" ? action.threads : [])),
  };
}

describe("which tasks can leave a plan", () => {
  const ids = (tasks: readonly HandoffWaveTask[]) => tasks.map(({ nodeId }) => nodeId);

  it("takes along what needs a stuck task or shares a file with it", () => {
    const tasks = [
      task("K1"), task("K2", { dependsOn: ["K1"] }), task("K3", { ownsPaths: ["src/K2.ts", "src/more/**"] }),
      task("K4", { ownsPaths: ["src/moreover.ts"] }),
    ];
    const split = splitPlan(tasks, ["K1"])!;
    expect(ids(split.leaving)).toEqual(["K1", "K2", "K3"]);
    expect(ids(split.staying)).toEqual(["K4"]);
  });

  it.each([
    ["nothing would stay", [task("K1"), task("K2", { dependsOn: ["K1"] })], ["K1"]],
    ["no task is stuck", [task("K1"), task("K2")], []],
    ["the name is unknown", [task("K1"), task("K2")], ["K9"]],
    ["a task does not say which files are its own", [task("K1"), task("K2", { ownsPaths: [] })], ["K1"]],
    ["a task may touch everything", [task("K1"), task("K2", { ownsPaths: ["**/*.ts"] })], ["K1"]],
  ])("keeps the plan whole when %s", (_name, tasks, stuck) => {
    expect(splitPlan(tasks, stuck)).toBeNull();
  });
});

describe("a task with open findings after two repairs", () => {
  it("leaves, and the others are checked and reviewed without it", () => {
    const { code, records } = reviewed();
    const next = plan(run(), records, { [code.threadId]: ["K3"] });
    expect(next.aside).toMatchObject({ stage: "stage0_verify", closingRound: 1 });
    expect(next.aside?.waveTasks?.map(({ nodeId }) => nodeId)).toEqual(["K1", "K2"]);
    expect(next.aside?.setAside).toMatchObject([
      { stuck: ["K3"], branchName: null, findings: [expect.stringContaining("src/K3.ts:4 loses the last line")] },
    ]);
    expect(next.checks).toBe(1);
    expect(next.threads).toEqual([]);
    expect(next.notices).toEqual([expect.stringContaining("The run goes on without K3")]);
    // The reviewers of that round look at how the rest does alone.
    const after = plan(
      run({ stage: "stage0_verify", waveTasks: next.aside!.waveTasks, setAside: next.aside!.setAside, closingRound: 1,
        closingHistory: next.aside!.closingHistory }),
      records, {}, { type: "stage0.completed", ok: true, summary: "ok" },
    );
    expect(after.threads.map(({ modelRole }) => modelRole)).toEqual(["spec-critic", "code-critic"]);
    for (const { prompt } of after.threads) {
      expect(prompt).toContain("Left this run with open findings: K3 (Result K3)");
      expect(prompt).toContain("Check that the rest of the change works without them");
    }
  });

  it.each([
    ["only one repair was made", run({ fixRound: 1 }), "K3"],
    ["the finding belongs to the whole change", run(), WHOLE_CHANGE],
    ["the reviewer did not say to which task it belongs", run(), null],
    ["the run works in the owner's folder", run({ runWorkspace: { mode: "shared", sourcePath: "/work/project" } }), "K3"],
    ["it is the only task", run({ waveTasks: [task("K3")] }), "K3"],
  ])("stays when %s", (_name, pipeline, named) => {
    const round = pipeline.fixRound;
    const code = review(round, "code-critic", ["src/K3.ts:4 loses the last line"]);
    const records = [coder("K1"), coder("K2"), coder("K3"), ...[1, 2].slice(0, round).map(n => fixer(n)), review(round, "spec-critic"), code];
    const next = plan(pipeline, records, named === null ? {} : { [code.threadId]: [named] });
    expect(next.aside).toBeUndefined();
    expect(next.actions.length).toBeGreaterThan(0);
  });

  it("does not count the repair of one coder's work as a repair of the whole", () => {
    const code = review(2, "code-critic", ["src/K3.ts:4 loses the last line"]);
    const records = [coder("K1"), coder("K2"), coder("K3"), fixer(1, { nodeId: "K2", waveIndex: 0 }), fixer(2), review(2, "spec-critic"), code];
    const roomLeft = run({ coderFixAttempts: 2, fixerEscalationAttempts: 2 });
    expect(plan(roomLeft, records, { [code.threadId]: ["K3"] }).aside).toBeUndefined();
  });
});

describe("what is counted before a task leaves after a review", () => {
  const finding = ["src/K3.ts:4 loses the last line"];
  const closingFixer = (round: number) => record("fixer", "fixer:c" + String(round), { modelRole: "fixer-strong" });
  const closingReview = (round: number, kind: string, blockers: string[] = []) => record(
    "review_fanout", "review_fanout:c" + String(round) + ":" + kind, { modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass" },
  );

  it("is two repairs of the whole, also when a coder's repair used up the regular ones", () => {
    const first = review(2, "code-critic", finding);
    const records = [coder("K1"), coder("K2"), coder("K3"), fixer(1, { nodeId: "K1", waveIndex: 0 }), fixer(2), review(2, "spec-critic"), first];
    const once = plan(run(), records, { [first.threadId]: ["K3"] });
    expect(once.aside).toBeUndefined();
    expect(once.threads.map(({ stageKey }) => stageKey)).toEqual(["merge_judge:r2"]);

    const second = closingReview(1, "code-critic", finding);
    const twice = plan(
      run({ closingRound: 1, closingHistory: [{ round: 1, openItems: finding }] }),
      [...records, closingFixer(1), closingReview(1, "spec-critic"), second], { [second.threadId]: ["K3"] },
    );
    expect(twice.aside).toMatchObject({ closingRound: 2, setAside: [{ stuck: ["K3"] }] });
  });

  it("starts anew once a task left, and a second one can leave too", () => {
    const { records } = reviewed();
    const left: HandoffSetAside = { tasks: [task("K3")], stuck: ["K3"], findings: finding, branchName: "feat/run-open-K3", files: [] };
    const ended = (round: number) => {
      const code = closingReview(round, "code-critic", ["src/K2.ts:1 still calls K3"]);
      const rounds = Array.from({ length: round }, (_, index) => index + 1);
      return plan(
        run({
          waveTasks: [task("K1"), task("K2")], setAside: [left], closingRound: round,
          closingHistory: rounds.map(number => ({ round: number, openItems: ["item"], ...(number === 1 && { originStage: "review_fanout" as const }) })),
        }),
        [...records, ...rounds.slice(1).map(closingFixer), closingReview(round, "spec-critic"), code], { [code.threadId]: ["K2"] },
      );
    };
    expect(ended(1).aside).toBeUndefined();
    expect(ended(2).aside).toBeUndefined();
    expect(ended(3).aside?.setAside?.map(({ stuck }) => stuck)).toEqual([["K3"], ["K2"]]);
    expect(ended(3).aside?.setAside?.[1]?.findings).toEqual(["src/K2.ts:1 still calls K3"]);
  });

  it("is not blocked by a reviewer whose findings the owner accepted", () => {
    const accepted = "src/K1.ts:1 has no comment";
    const code = review(2, "code-critic", finding);
    const { records } = reviewed();
    const actions = planNextHandoffTransition(
      run(), [...records.slice(0, 5), review(2, "spec-critic", [accepted]), code], { type: "manual.resume" },
      { openTasksOf: new Map([[code.threadId, ["K3"]]]), acceptedFindingIds: new Set([computeFindingId(accepted)]) },
    );
    expect(actions.some(action => action.type === "mark_status" && action.setAside?.[0]?.stuck[0] === "K3")).toBe(true);
  });

  it("never lets the rest be delivered unread", () => {
    const left: HandoffSetAside = { tasks: [task("K3")], stuck: ["K3"], findings: finding, branchName: "feat/run-open-K3", files: [] };
    const actions = planNextHandoffTransition(
      run({ routeKind: "fix", stage: "stage0_verify", fixRound: 0, waveTasks: [task("K1")], setAside: [left], quickLoopEligible: true, routePlan: null }),
      [coder("K1")], { type: "stage0.completed", ok: true, summary: "ok" }, { directQuickLoopDelivery: true },
    );
    expect(actions.some(action => action.type === "spawn_threads")).toBe(true);
  });

  it("tells the reviewers of the rest that the goal is not the measure", () => {
    const left: HandoffSetAside = { tasks: [task("K3")], stuck: ["K3"], findings: finding, branchName: "feat/run-open-K3", files: [] };
    const prompt = (closing: Partial<HandoffPipelineRecord>) => buildHierarchicalStagePrompt(
      "review_fanout", run({ waveTasks: [task("K1"), task("K2")], setAside: [left], ...closing }), { criticKind: "spec-critic" },
    );
    const alone = prompt({ closingRound: 1, closingHistory: [{ round: 1, openItems: ["item"], originStage: "review_fanout" }] });
    expect(alone).toContain("is right and no finding");
    expect(alone).toContain("openTasks");
    expect(alone).not.toContain("every promised behavior");
    const later = prompt({ closingRound: 2, closingHistory: [{ round: 2, openItems: ["item"] }] });
    expect(later).toContain("every promised behavior");
    expect(later).toContain("Take what the tasks named under Left this run would have delivered out of the goal first");
    // A coder's task left before any review: the first full one has to look at what still refers to it.
    expect(prompt({ closingRound: 0 })).toContain("anything that still refers to their results is a blocker");
  });
});

describe("a task that no coder could finish", () => {
  const stuck = [
    coder("K1"), coder("K2", { verdict: "fail", blockers: ["the test hangs"] }),
    fixer(1, { nodeId: "K2", waveIndex: 0, verdict: "fail", blockers: ["the test hangs"] }),
    fixer(2, { nodeId: "K2", waveIndex: 0, verdict: "fail", blockers: ["the test still hangs"] }),
  ];

  const recovery = record("recovery_architect", "recovery_architect:r3", {
    nodeId: "K2", waveIndex: 0, verdict: "fail", blockers: ["the test still hangs"],
  });
  const tasks = [task("K1"), task("K2"), task("K3", { waveIndex: 1, dependsOn: ["K1"] }), task("K4", { waveIndex: 1, dependsOn: ["K2"] })];

  it("gets one fresh attempt first, because others may need it", () => {
    const next = plan(run({ stage: "fixer", waveTasks: tasks }), stuck);
    expect(next.aside).toBeUndefined();
    expect(next.threads.map(({ stageKey }) => stageKey)).toEqual(["recovery_architect:r3"]);
  });

  it("lets the next coder start without it and is not asked about again", () => {
    const next = plan(run({ stage: "recovery_architect", fixRound: 3, waveTasks: tasks }), [...stuck, recovery]);
    expect(next.aside?.waveTasks?.map(({ nodeId }) => nodeId)).toEqual(["K1", "K3"]);
    expect(next.aside?.setAside?.[0]?.tasks.map(({ nodeId }) => nodeId)).toEqual(["K2", "K4"]);
    expect(next.threads.map(({ nodeId }) => nodeId)).toEqual(["K3"]);
    expect(next.threads[0]!.prompt).toContain("Left this run with open findings: K2 (Result K2), K4 (Result K4)");
    // Later the failed work must not hold the run again.
    const later = run({
      stage: "wave_exec", fixRound: 3, currentWaveIndex: 1, waveTasks: next.aside!.waveTasks, setAside: next.aside!.setAside,
    });
    const done = plan(later, [...stuck, recovery, record("wave_exec", "wave_exec:w1:K3", { nodeId: "K3", waveIndex: 1 })]);
    expect(done.checks).toBe(1);
    expect(done.threads).toEqual([]);
  });

  it("leaves from the last wave, and the checks of the finished waves follow", () => {
    const waves = [task("K1"), task("K2", { waveIndex: 1 }), task("K3", { waveIndex: 2 })];
    const failed = (round: number, text: string) => fixer(round, { nodeId: "K3", waveIndex: 2, verdict: "fail", blockers: [text] });
    const records = [
      coder("K1"), record("wave_exec", "wave_exec:w1:K2", { nodeId: "K2", waveIndex: 1 }),
      record("wave_exec", "wave_exec:w2:K3", { nodeId: "K3", waveIndex: 2, verdict: "fail", blockers: ["one"] }), failed(1, "two"), failed(2, "three"),
    ];
    const next = plan(run({ stage: "fixer", currentWaveIndex: 2, waveTasks: waves }), records);
    expect(next.aside).toMatchObject({ currentWaveIndex: 1, setAside: [{ stuck: ["K3"] }] });
    expect(next.checks).toBe(1);
    expect(next.threads).toEqual([]);
    // Trying again later starts nothing for the task that left.
    const again = plan(
      run({ stage: "failed", status: "failed", currentWaveIndex: 1, waveTasks: next.aside!.waveTasks, setAside: next.aside!.setAside }),
      records, {}, { type: "manual.retry" },
    );
    expect(again.checks).toBe(1);
    expect(again.threads).toEqual([]);
  });

  it("leaves after two repairs, also when more were allowed", () => {
    const records = [
      coder("K1"), coder("K2", { verdict: "fail", blockers: ["one"] }),
      fixer(1, { nodeId: "K2", waveIndex: 0, verdict: "fail", blockers: ["two"] }),
      fixer(2, { nodeId: "K2", waveIndex: 0, verdict: "fail", blockers: ["three"] }),
    ];
    const next = plan(run({ stage: "fixer", waveTasks: [task("K1"), task("K2")], coderFixAttempts: 2, fixerEscalationAttempts: 2 }), records);
    expect(next.aside?.setAside?.[0]?.stuck).toEqual(["K2"]);
    // The same problem twice still gets the fresh attempt first, however many tries the coder had.
    const repeated = plan(run({ stage: "fixer", waveTasks: tasks, coderFixAttempts: 2 }), stuck);
    expect(repeated.aside).toBeUndefined();
    expect(repeated.threads.map(({ stageKey }) => stageKey)).toEqual(["recovery_architect:r3"]);
  });

  it("is repaired further when it is the whole plan", () => {
    const next = plan(run({ stage: "recovery_architect", fixRound: 3, waveTasks: [task("K2")] }), [...stuck.slice(1), recovery]);
    expect(next.aside).toBeUndefined();
    expect(next.threads.map(({ stageKey }) => stageKey)).toEqual([expect.stringContaining("fixer")]);
  });
});

describe("the form of a reviewer", () => {
  const problems = (pipeline: HandoffPipelineRecord, value: StageResultInput) =>
    stageResultProblems("review_fanout", stageResultInputSchema.parse(value), pipeline, 0);
  const found = { status: "fail" as const, summary: "one problem", blockers: ["src/K3.ts:4 loses the last line"] };

  it("asks to which task a problem belongs, and only a reviewer", () => {
    const fields = (stage: HandoffStage) => Object.keys(stageResultParameters(stage)["properties"] as object);
    expect(fields("review_fanout")).toContain("openTasks");
    expect(fields("fixer")).not.toContain("openTasks");
    expect(fields("merge_judge")).not.toContain("openTasks");
  });

  it.each([
    ["no task", undefined, "openTasks is missing"],
    ["an unknown task", ["K3", "K9"], "openTasks names K9"],
  ])("comes back when it names %s", (_name, openTasks, problem) => {
    expect(problems(run(), { ...found, ...(openTasks && { openTasks }) }).join("\n")).toContain(problem);
  });

  it("is taken with the tasks named, with a pass, and in a plan of one task", () => {
    expect(problems(run(), { ...found, openTasks: ["K3", WHOLE_CHANGE] })).toEqual([]);
    expect(problems(run(), { status: "pass", summary: "fine", blockers: [] })).toEqual([]);
    expect(problems(run({ waveTasks: [task("K3")] }), found)).toEqual([]);
  });

  it("is explained to the reviewer only in a plan of several tasks", () => {
    const prompt = (pipeline: HandoffPipelineRecord) =>
      buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic" });
    expect(prompt(run())).toContain("openTasks");
    expect(prompt(run({ waveTasks: [task("K3")] }))).not.toContain("openTasks");
  });
});

describe("what people read about it", () => {
  const entry: HandoffSetAside = {
    tasks: [task("K3"), task("K4", { dependsOn: ["K3"] })], stuck: ["K3"], findings: ["F2 src/K3.ts:4 loses the last line"],
    branchName: "feat/run-open-K3", files: ["src/K3.ts"],
  };
  const pipeline = run({ waveTasks: [task("K1")], setAside: [entry] });

  it("names the tasks in the passport, the merge request and the card of the run", () => {
    const text = renderRunPassport({ pipeline, stageThreads: [coder("K1")], forms: new Map(), nowMs: 5 });
    expect(text).toContain("## Not delivered");
    expect(text).toContain("- **K3** Result K3\n- **K4** Result K4 (went along with K3)");
    expect(text).toContain("local branch `feat/run-open-K3`");
    expect(text).toContain("Open: F2 src/K3.ts:4 loses the last line");
    expect(formatWaveExecutionDetail(pipeline, [coder("K1"), coder("K3")])).toBe("1/1 задач · отложено: K3, K4");
    expect(formatWaveExecutionDetail(run(), [coder("K1")])).not.toContain("отложено");
    const request = buildPrBody({ pipeline, stageThreads: [] } as never);
    expect(request).toContain("**Not in this change:** K3 (Result K3), K4 (Result K4)");
    expect(request).toContain("on the local branch `feat/run-open-K3`");
  });
});

const gitIn = (root: string) => (...args: string[]): string => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString().trim();

function put(root: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

function tempFolder(name: string): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "go-v1140-" + name + "-")));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

async function makeCopy(options: { folder?: string; uncommitted?: Record<string, string> } = {}) {
  const root = tempFolder("owner");
  const git = gitIn(root);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "invented@example.invalid");
  git("config", "user.name", "Invented");
  git("config", "core.autocrlf", "false");
  const project = options.folder === undefined ? root : join(root, options.folder);
  put(project, { "src/one.ts": "one\n", "src/three.ts": "three\n", "src/old.ts": "old\n", "src/Three/keep.ts": "keep\n" });
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  put(project, options.uncommitted ?? {});
  const copy = await createRunWorkspaceOnHost(
    { sourcePath: project, slug: "run-one", branchName: "feat/run-one", uncommittedChanges: options.uncommitted === undefined ? "leave" : "include" },
    { worktreesRoot: tempFolder("trees") },
  );
  if (!copy.ok) throw new Error("no copy: " + JSON.stringify(copy));
  const workspace = copy.workspacePath!;
  const takeOut = (ownsPaths: string[], runId = "run-one") => takeOutTaskFilesOnHost({
    workspacePath: workspace, baseCommit: copy.baseCommit!, roots: pathRootsOf([task("K3", { ownsPaths })]),
    branchName: "feat/run-one-open-K3", runId,
  });
  return { root, git, workspace, copy, takeOut, inCopy: gitIn(workspace), read: (file: string) => readFileSync(join(workspace, file), "utf8") };
}

describe("the files of a task that left, in a real copy", () => {
  it("are as at the start, and a branch keeps all the work", async () => {
    const run = await makeCopy();
    put(run.workspace, { "src/one.ts": "one and more\n", "src/three.ts": "three and more\n", "src/new/deep/four.ts": "four\n" });
    rmSync(join(run.workspace, "src/old.ts"));

    const result = await run.takeOut(["src/three.ts", "src/new/**", "src/old.ts"]);

    expect(result).toMatchObject({ ok: true, error: null, branchName: "feat/run-one-open-K3" });
    expect([...result.files].sort()).toEqual(["src/new/deep/four.ts", "src/old.ts", "src/three.ts"]);
    expect(run.inCopy("status", "--porcelain")).toBe("M src/one.ts");
    expect(run.read("src/one.ts")).toBe("one and more\n");
    expect(existsSync(join(run.workspace, "src/new"))).toBe(false);
    expect(run.git("show", "feat/run-one-open-K3:src/three.ts")).toBe("three and more");
    expect(run.git("show", "feat/run-one-open-K3:src/new/deep/four.ts")).toBe("four");
    expect(run.git("ls-tree", "-r", "--name-only", "feat/run-one-open-K3")).not.toContain("src/old.ts");
  });

  it("are not taken out twice, and the answer that was lost comes again", async () => {
    const run = await makeCopy();
    put(run.workspace, { "src/three.ts": "three and more\n" });
    const first = await run.takeOut(["src/three.ts"]);
    const again = await run.takeOut(["src/three.ts"]);
    expect(again).toEqual(first);
    expect(run.git("branch", "--list", "feat/run-one-open-*").split("\n")).toHaveLength(1);
  });

  it("keep the owner's uncommitted edits the run started from", async () => {
    const run = await makeCopy({ uncommitted: { "src/three.ts": "three by the owner\n" } });
    put(run.workspace, { "src/three.ts": "three by the run\n" });
    expect(await run.takeOut(["src/three.ts"])).toMatchObject({ ok: true, files: ["src/three.ts"] });
    expect(run.read("src/three.ts")).toBe("three by the owner\n");
  });

  it("are found in a project that is a folder of the repository", async () => {
    const run = await makeCopy({ folder: "app" });
    put(run.workspace, { "src/three.ts": "three and more\n", "../src/three.ts": "of another project\n" });
    expect(await run.takeOut(["src/three.ts"])).toMatchObject({ ok: true, files: ["app/src/three.ts"] });
    expect(run.read("src/three.ts")).toBe("three\n");
    expect(run.read("../src/three.ts")).toBe("of another project\n");
  });

  it("come out also when an agent committed them, and the copy can go away after a commit of the rest", async () => {
    const run = await makeCopy();
    put(run.workspace, { "src/one.ts": "one and more\n", "src/three.ts": "three and more\n" });
    run.inCopy("commit", "-q", "-a", "-m", "saved by the agent");
    expect(await run.takeOut(["src/three.ts"])).toMatchObject({ ok: true, files: ["src/three.ts"] });
    expect(run.read("src/three.ts")).toBe("three\n");
    run.inCopy("commit", "-q", "-a", "-m", "the rest");
    expect(run.git("diff", "--name-only", "main", "feat/run-one")).toBe("src/one.ts");
    expect(await removeRunWorkspaceOnHost({ repoRoot: run.root, worktreePath: run.copy.worktreePath! })).toMatchObject({ removed: true });
    expect(run.git("show", "feat/run-one-open-K3:src/three.ts")).toBe("three and more");
  });

  it("are kept on a branch of their own, although another task of the run has a similar name", async () => {
    const run = await makeCopy();
    const takeOut = (id: string, file: string) => takeOutTaskFilesOnHost({
      workspacePath: run.workspace, baseCommit: run.copy.baseCommit!, roots: pathRootsOf([task(id, { ownsPaths: [file] })]),
      branchName: "feat/run-one-open-" + id, runId: "run-one",
    });
    put(run.workspace, { "src/one.ts": "api, first try\n", "src/three.ts": "tests\n" });
    expect(await takeOut("api-tests", "src/three.ts")).toMatchObject({ ok: true, branchName: "feat/run-one-open-api-tests" });
    put(run.workspace, { "src/one.ts": "api, repaired\n" });
    expect(await takeOut("api", "src/one.ts")).toMatchObject({ ok: true, branchName: "feat/run-one-open-api", files: ["src/one.ts"] });
    expect(run.git("show", "feat/run-one-open-api:src/one.ts")).toBe("api, repaired");
  });

  it("are all on the branch when an earlier call stopped half way", async () => {
    const run = await makeCopy();
    put(run.workspace, { "src/three.ts": "three and more\n", "src/new/four.ts": "four\n" });
    await run.takeOut(["src/three.ts", "src/new"]);
    put(run.workspace, { "src/new/five.ts": "five\n" });
    const again = await run.takeOut(["src/three.ts", "src/new"]);
    expect(again).toMatchObject({ ok: true, branchName: "feat/run-one-open-K3" });
    expect([...again.files].sort()).toEqual(["src/new/five.ts", "src/new/four.ts", "src/three.ts"]);
    expect(run.git("show", "feat/run-one-open-K3:src/new/five.ts")).toBe("five");
    expect(run.git("show", "feat/run-one-open-K3:src/three.ts")).toBe("three and more");
    expect(existsSync(join(run.workspace, "src/new"))).toBe(false);
  });

  it("do not leave behind what their .gitignore had hidden", async () => {
    const run = await makeCopy();
    put(run.workspace, {
      ".gitignore": "cache/\ncoverage/\n", "src/new/four.ts": "four\n", "src/new/cache/work.json": "work\n",
      "coverage/report.html": "report\n", "src/one.ts": "one and more\n",
    });
    expect(await run.takeOut([".gitignore", "src/new"])).toMatchObject({ ok: true, files: [".gitignore", "src/new/four.ts"] });
    expect(run.inCopy("status", "--porcelain")).toBe("M src/one.ts");
    const [saved] = readdirSync(run.copy.worktreePath! + ".leftovers");
    const kept = join(run.copy.worktreePath! + ".leftovers", saved!, "files");
    expect(readFileSync(join(kept, "src/new/cache/work.json"), "utf8")).toBe("work\n");
    expect(readFileSync(join(kept, "coverage/report.html"), "utf8")).toBe("report\n");
  });

  it("do not leave it behind either when the first call stopped half way", async () => {
    const run = await makeCopy();
    put(run.workspace, { ".gitignore": "coverage/\n.env\n", "src/new/four.ts": "four\n", "coverage/report.html": "report\n", ".env": "INVENTED=1\n" });
    const lock = join(run.inCopy("rev-parse", "--absolute-git-dir"), "index.lock");
    writeFileSync(lock, "");
    expect(await run.takeOut([".gitignore", "src/new"])).toMatchObject({ ok: false });
    expect(existsSync(join(run.workspace, ".gitignore"))).toBe(false);
    rmSync(lock);
    expect(await run.takeOut([".gitignore", "src/new"])).toMatchObject({ ok: true, files: [".gitignore", "src/new/four.ts"] });
    expect(run.inCopy("status", "--porcelain", "-uall")).toBe("");
    const [saved] = readdirSync(run.copy.worktreePath! + ".leftovers");
    expect(readFileSync(join(run.copy.worktreePath! + ".leftovers", saved!, "files/.env"), "utf8")).toBe("INVENTED=1\n");
  });

  it("do not write over work that git ignores", async () => {
    const run = await makeCopy();
    put(run.root, { ".git/info/exclude": "data/\nsrc/three.ts\n" });
    run.inCopy("rm", "-q", "--cached", "src/three.ts");
    rmSync(join(run.workspace, "src/old.ts"));
    put(run.workspace, { "src/three.ts": "settings of the task\n", "src/old.ts/index.ts": "index\n", "src/old.ts/data/seed.json": "seed\n" });
    expect(await run.takeOut(["src/three.ts", "src/old.ts"])).toMatchObject({ ok: true, error: null });
    expect(run.read("src/three.ts")).toBe("three\n");
    expect(run.read("src/old.ts")).toBe("old\n");
    const [saved] = readdirSync(run.copy.worktreePath! + ".leftovers");
    const kept = join(run.copy.worktreePath! + ".leftovers", saved!, "files");
    expect(readFileSync(join(kept, "src/three.ts"), "utf8")).toBe("settings of the task\n");
    expect(readFileSync(join(kept, "src/old.ts/data/seed.json"), "utf8")).toBe("seed\n");
  });

  it("come out when only the case of a name was changed", async () => {
    const run = await makeCopy();
    run.inCopy("mv", "src/three.ts", "src/Three.ts");
    expect(await run.takeOut(["src/three.ts"])).toMatchObject({ ok: true, error: null });
    expect(run.inCopy("status", "--porcelain")).toBe("");
    expect(readdirSync(join(run.workspace, "src"))).toContain("three.ts");
    expect(run.read("src/three.ts")).toBe("three\n");
  });

  it("come out with a repository that lies among them, and its files stay next to the copy", async () => {
    const run = await makeCopy();
    put(run.workspace, { "src/new/fix/a.txt": "fixture\n" });
    const inside = gitIn(join(run.workspace, "src/new/fix"));
    inside("init", "-q");
    inside("add", "-A");
    inside("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "fixture");
    expect(await run.takeOut(["src/new"])).toMatchObject({ ok: true, error: null });
    expect(existsSync(join(run.workspace, "src/new"))).toBe(false);
    const [saved] = readdirSync(run.copy.worktreePath! + ".leftovers");
    expect(existsSync(join(run.copy.worktreePath! + ".leftovers", saved!, "files/src/new/fix/a.txt"))).toBe(true);
  });

  it("are never touched in a folder the orchestrator did not create", async () => {
    const run = await makeCopy();
    put(run.root, { "src/three.ts": "the owner's own edit\n" });
    const refused = await takeOutTaskFilesOnHost({
      workspacePath: run.root, baseCommit: run.copy.baseCommit!, roots: ["src/three.ts"], branchName: "feat/x", runId: "run-one",
    });
    expect(refused).toMatchObject({ ok: false, branchName: null });
    expect(readFileSync(join(run.root, "src/three.ts"), "utf8")).toBe("the owner's own edit\n");
  });
});

describe("the driver", () => {
  function harness(takeOut: () => { branchName: string; files: string[] }, coderBlockers: Record<string, string[]> = {}) {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    let now = 1_700_000_000_000;
    const repo = createHandoffSqliteRepo({
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => {
          for (const statement of statements) target.exec(statement);
        },
      },
    } as unknown as BbPluginApi, { nowFn: () => now });
    repo.migrate();
    const order: string[] = [];
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: async ({ role, modelRole }) => {
          order.push("start " + String(modelRole));
          return { ok: true, role, threadId: "thr-new-" + String(order.length), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
        },
      },
      coreBridgeService: {
        notifyThread: async ({ title }: { title: string }) => {
          order.push("tell " + title);
          return { delivered: true, via: "vk-system-notice" };
        },
        publishRealtime: () => undefined,
      } as never,
      runStage0Check: async () => {
        order.push("check");
        return { ok: true, summary: "ok" };
      },
      takeOutTaskFiles: async (_pipeline, entry) => {
        order.push("take out " + entry.stuck.join(","));
        return takeOut();
      },
      nowFn: () => now,
    });
    const { reviewChange: _change, setAside: _aside, ...input } = run();
    const { pipelineId } = repo.createPipeline(input);
    repo.updatePipelineState({ pipelineId, fixRound: 2 });
    const add = (stage: HandoffStage, stageKey: string, extra: { nodeId?: string; blockers?: string[]; running?: boolean; asks?: string } = {}) => {
      now += 1;
      const threadId = "thr-" + stageKey;
      repo.insertStageThreadSync({
        pipelineId, stage, stageKey, threadId, role: "critic", modelRole: stageKey.split(":").at(-1)!, providerId: null, model: null,
        waveIndex: extra.nodeId === undefined ? null : 0, nodeId: extra.nodeId ?? null,
      });
      if (extra.running !== true) {
        repo.completeStageThread({
          threadId, status: "completed", verdict: (extra.blockers ?? []).length > 0 ? "blocked" : "pass", summary: "done",
          blockers: extra.blockers ?? [], error: null,
          ...(extra.asks !== undefined && { ownerStop: { reason: "owner_input" as const, need: extra.asks } }),
        });
      }
      return threadId;
    };
    for (const nodeId of ["K1", "K2", "K3"]) add("wave_exec", "wave_exec:w0:" + nodeId, { nodeId, blockers: coderBlockers[nodeId] });
    for (const key of ["fixer:r1", "fixer:r2"]) add("fixer", key);
    add("review_fanout", "review_fanout:r2:spec-critic");
    const reviewer = add("review_fanout", "review_fanout:r2:code-critic", { running: true });
    return {
      order, driver, add, change: (state: object) => repo.updatePipelineState({ pipelineId, ...state }),
      pipeline: () => repo.getPipelineById(pipelineId)!, advance: (ms: number) => { now += ms; },
      async finishReview() {
        const answer = driver.submitStageResult(reviewer, {
          status: "fail", summary: "one problem", blockers: ["src/K3.ts:4 loses the last line"], openTasks: ["K3"],
        });
        expect(answer).toMatchObject({ ok: true });
        await driver.handleThreadIdle({ threadId: reviewer, lastAssistantText: "Handed in." });
      },
    };
  }

  it("takes the files out before anything is checked and stores where the work is", async () => {
    const run = harness(() => ({ branchName: "feat/run-open-K3", files: ["src/K3.ts"] }));
    await run.finishReview();
    expect(run.order.indexOf("take out K3")).toBeGreaterThanOrEqual(0);
    expect(run.order.indexOf("take out K3")).toBeLessThan(run.order.indexOf("check"));
    expect(run.order.filter(step => step.startsWith("start"))).toEqual(["start spec-critic", "start code-critic"]);
    expect(run.order.filter(step => step.startsWith("take out"))).toHaveLength(1);
    expect(run.order).toContain("tell The run goes on without K3");
    expect(run.pipeline()).toMatchObject({
      stage: "review_fanout", status: "running", setAside: [{ stuck: ["K3"], branchName: "feat/run-open-K3", files: ["src/K3.ts"] }],
    });
    expect(run.pipeline().waveTasks.map(({ nodeId }) => nodeId)).toEqual(["K1", "K2"]);
  });

  it("checks nothing while the machine cannot take them out, and goes on by itself later", async () => {
    let works = false;
    const run = harness(() => {
      if (!works) throw new Error("machine went away");
      return { branchName: "feat/run-open-K3", files: [] };
    });
    await run.finishReview();
    expect(run.order).not.toContain("check");
    expect(run.order.some(step => step.startsWith("start"))).toBe(false);
    expect(run.pipeline()).toMatchObject({ status: "running", stage: "stage0_verify", setAside: [{ branchName: null }] });
    works = true;
    run.advance(20 * 60_000);
    await run.driver.reconcileRunningPipelines();
    expect(run.order).toContain("check");
    expect(run.pipeline()).toMatchObject({ stage: "review_fanout", setAside: [{ branchName: "feat/run-open-K3" }] });
  });

  it("goes on with the task that asked the owner, not with one that left", async () => {
    const run = harness(() => ({ branchName: "", files: [] }), { K1: ["the colour is open"], K3: ["the export is unavailable"] });
    run.add("fixer", "fixer:r3", { nodeId: "K1", blockers: ["which colour?"] });
    run.change({
      status: "awaiting_human", stage: "wave_exec", humanStopReason: "owner_input", ownerNeed: "Blue or green?", fixRound: 3,
      waveTasks: [task("K1"), task("K2")],
      setAside: [{ tasks: [task("K3")], stuck: ["K3"], findings: ["the export is unavailable"], branchName: "feat/run-open-K3", files: [] }],
      closingHistory: [{ round: 1, openItems: ["the export is unavailable"], originStage: "wave_exec", originNodeId: "K3" }],
    });
    expect(await run.driver.continuePipeline({ runId: run.pipeline().runId })).toMatchObject({ ok: true });
    const round = run.pipeline().closingHistory!.at(-1)!;
    expect(round).toMatchObject({ round: 2, originStage: "wave_exec", originNodeId: "K1" });
    expect(round.openItems.join("\n")).toContain("which colour?");
    expect(round.openItems.join("\n")).not.toContain("export");
  });

  it("goes on with the one who asked, although another task failed later", async () => {
    const run = harness(() => ({ branchName: "", files: [] }), { K2: ["the export failed"] });
    run.add("wave_exec", "wave_exec:w0:K1:retry1", { nodeId: "K1", blockers: ["blue or green?"], asks: "Blue or green?" });
    run.add("wave_exec", "wave_exec:w0:K2:retry1", { nodeId: "K2", blockers: ["the export failed again"] });
    run.change({ status: "awaiting_human", stage: "wave_exec", humanStopReason: "owner_input", ownerNeed: "Blue or green?", fixRound: 0 });
    await run.driver.continuePipeline({ runId: run.pipeline().runId });
    const round = run.pipeline().closingHistory!.at(-1)!;
    expect(round).toMatchObject({ round: 1, originStage: "wave_exec", originNodeId: "K1" });
    expect(round.openItems.join("\n")).not.toContain("export");
  });

  it("gives the next repair the latest report on the task, and nothing of repairs that are over", async () => {
    const run = harness(() => ({ branchName: "", files: [] }), { K1: ["K1 fails"], K2: ["K2 fails"] });
    run.add("fixer", "fixer:r3", { nodeId: "K1", blockers: ["the old repair of K1 failed"] });
    run.add("fixer", "fixer:r4", { nodeId: "K1" });
    run.add("fixer", "fixer:c1", { blockers: ["the parser drops a line"] });
    run.change({
      status: "awaiting_human", stage: "wave_exec", humanStopReason: "owner_input", ownerNeed: "Which parser?", fixRound: 4, closingRound: 1,
      closingHistory: [{ round: 1, openItems: ["C1 K2 fails"], originStage: "wave_exec", originNodeId: "K2" }],
    });
    await run.driver.continuePipeline({ runId: run.pipeline().runId });
    const round = run.pipeline().closingHistory!.at(-1)!;
    expect(round).toMatchObject({ round: 2, originStage: "wave_exec", originNodeId: "K2" });
    expect(round.openItems.join("\n")).toContain("the parser drops a line");
    expect(round.openItems.join("\n")).not.toContain("old repair");
  });

  it("does not bring back the work of a task that left once the reviews are clean", async () => {
    const run = harness(() => ({ branchName: "", files: [] }), { K3: ["K3 fails"] });
    run.add("fixer", "fixer:c1", { blockers: ["rebuild the export of K3"] });
    run.change({
      status: "awaiting_human", stage: "merge_judge", humanStopReason: "owner_input", ownerNeed: "Approve the delivery", closingRound: 0,
      waveTasks: [task("K1"), task("K2")],
      setAside: [{ tasks: [task("K3")], stuck: ["K3"], findings: ["K3 fails"], branchName: "feat/run-open-K3", files: [] }],
      closingHistory: [{ round: 1, openItems: ["C1 K3 fails"], originStage: "wave_exec", originNodeId: "K3" }],
    });
    await run.driver.continuePipeline({ runId: run.pipeline().runId });
    expect(run.pipeline().closingHistory!.at(-1)!.openItems.join("\n")).not.toContain("K3");
  });
});
