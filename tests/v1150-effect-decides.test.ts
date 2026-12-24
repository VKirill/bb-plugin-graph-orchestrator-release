import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { checksOf } from "@/tests/fixtures/project-checks";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { stageResultInputSchema, WHOLE_CHANGE, type FindingEffect, type StageResultInput } from "@/src/contracts/stage-result-schemas";
import {
  buildHierarchicalStagePrompt,
  effectiveReviewCriticKinds,
  planNextHandoffTransition,
  renderRunPassport,
  runStage0DeterministicChecks,
  selectNextWaveTasksToDispatch,
  MAX_STAGE_PROMPT_CHARS,
  stageResultProblems,
  tasksByFinding,
  verdictOfStageResult,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: [nodeId + ".1 It works"], ...extra,
  };
}

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-1150", runId: "run-1150", projectId: "proj-invented", environmentId: "env-copy", workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 1,
    fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] }, ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStageThreadRecord["stage"], stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-1150", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock,
    ...extra,
  };
}

const finding = (effect: FindingEffect, problem = "src/K1.ts:4 loses the last line", extra: object = {}) =>
  ({ problem, scenario: "somebody saves a file", effect, ...extra });
const form = (findings: object[], extra: Partial<StageResultInput> = {}) =>
  stageResultInputSchema.parse({ status: findings.length > 0 ? "fail" : "pass", summary: "read the change", findings, ...extra });

describe("what holds a run", () => {
  it.each<[FindingEffect, boolean]>([
    ["ordinary_use", true], ["breaks_existing", true], ["goal_point_missing", true], ["data_loss", true], ["secret_or_access", true],
    ["rare_case", false], ["outside_change", false],
  ])("is decided from the effect: %s", (effect, holds) => {
    for (const status of ["pass", "fail"] as const) {
      const verdict = verdictOfStageResult("review_fanout", form([finding(effect)], { status }));
      expect(verdict.status).toBe(holds ? "fail" : "pass");
      expect(verdict.blockers).toEqual(holds ? ["src/K1.ts:4 loses the last line — somebody saves a file"] : []);
    }
  });

  it("never lets a rare case stand among the findings that hold", () => {
    const { blockers } = verdictOfStageResult("review_fanout", form([
      finding("rare_case", "src/K1.ts:9 a tab before the list"), finding("data_loss", "src/K1.ts:4", { number: "F2" }),
    ]));
    expect(blockers).toEqual(["F2 src/K1.ts:4 — somebody saves a file"]);
  });

  it("stays blocked for a reviewer that could not work or needs the owner", () => {
    expect(verdictOfStageResult("review_fanout", form([finding("rare_case")], { status: "blocked" })))
      .toMatchObject({ status: "blocked", blockers: ["read the change"] });
    expect(verdictOfStageResult("review_fanout", form([], { status: "blocked", stopReason: "owner_input", ownerNeed: "Name the price" })))
      .toMatchObject({ status: "blocked", stopReason: "owner_input", ownerNeed: "Name the price" });
  });

  it("is still read from a form handed in before this version", () => {
    const old = stageResultInputSchema.parse({ status: "fail", summary: "x", blockers: ["src/K1.ts:4 crashes"], openTasks: ["K1"] });
    expect(verdictOfStageResult("review_fanout", old)).toMatchObject({ status: "fail", blockers: ["src/K1.ts:4 crashes"] });
    expect(stageResultProblems("review_fanout", old, run(), 0)).toEqual([]);
    expect([...tasksByFinding(old)]).toEqual([["src/K1.ts:4 crashes", ["K1"]]]);
  });
});

describe("the form of a reviewer", () => {
  const several = run({ waveTasks: [task("K1"), task("K2")] });
  it.each<[string, HandoffPipelineRecord, ReturnType<typeof form>, RegExp | null]>([
    ["a finding with its task", several, form([finding("ordinary_use", "a", { task: "K2" }), finding("rare_case", "b", { task: WHOLE_CHANGE })]), null],
    ["a finding in a plan of one task", run(), form([finding("ordinary_use")]), null],
    ["a pass beside findings, because the effect decides", run(), form([finding("ordinary_use")], { status: "pass" }), null],
    ["a finding without a task", several, form([finding("ordinary_use")]), /findings\.0\.task is missing.*K1, K2/],
    ["a task nobody planned", several, form([finding("ordinary_use", "a", { task: "K9" })]), /findings\.0\.task is K9/],
    ["a refusal without a finding", run(), form([], { status: "fail" }), /findings is empty/],
    ["problems in the wrong field", run(), form([], { blockers: ["src/K1.ts:4 crashes"] }), /blockers is not a field of a review/],
  ])("answers to %s", (_name, pipeline, value, problem) => {
    const problems = stageResultProblems("review_fanout", value, pipeline, 0).join("\n");
    if (problem === null) expect(problems).toBe("");
    else expect(problems).toMatch(problem);
  });

  it("asks for the task only in a plan of several", () => {
    const prompt = (pipeline: HandoffPipelineRecord) => buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic" });
    expect(prompt(several)).toContain("Name in the field task of every finding");
    expect(prompt(run())).not.toContain("Name in the field task of every finding");
    expect(prompt(run())).toContain("The program decides from the effect what holds the run");
  });
});

describe("the end of a run without open findings", () => {
  const checked = (extra: Partial<HandoffStageThreadRecord> = {}) =>
    record("stage0_verify", "stage0_verify:r0", { role: "host", summary: "STAGE0 check=npm test exit=0", ...extra });
  const review = () => record("review_fanout", "review_fanout:r0:code-critic", { modelRole: "code-critic" });
  const handedIn = (records: HandoffStageThreadRecord[]) => new Map(records.filter(({ stage }) => stage === "review_fanout")
    .map(({ threadId }) => [threadId, { tasksByFinding: new Map<string, string[]>(), noted: [] }] as const));
  const next = (pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], reviews = handedIn(records)) =>
    planNextHandoffTransition(pipeline, records, { type: "manual.resume" }, { reviews });
  const roles = (actions: ReturnType<typeof next>) =>
    actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads.map(({ modelRole }) => modelRole) : []));

  it("comes at once when the checks and the reviewers passed", () => {
    const actions = next(run(), [checked(), review()]);
    expect(roles(actions)).toEqual([]);
    expect(actions.find((action) => action.type === "mark_status")).toMatchObject({ status: "completed" });
  });

  const completed = (actions: ReturnType<typeof next>) =>
    actions.flatMap((action) => (action.type === "mark_status" && action.status === "completed" ? [action] : []));

  it("comes without a judge also when payments, access or data are touched, or a reviewer answered in text", () => {
    for (const [pipeline, reviews] of [[run({ riskTier: "high" }), undefined], [run(), new Map()]] as const) {
      const actions = next(pipeline, [checked(), review()], reviews);
      expect(roles(actions)).toEqual([]);
      expect(completed(actions)).toHaveLength(1);
    }
  });

  it("says what could not be checked when the owner let the run go on without checks", () => {
    const actions = next(run(), [checked({ summary: "STAGE0 not-checked=accepted-by-owner reason=no vitest" }), review()]);
    expect(completed(actions)).toHaveLength(1);
    expect(actions.flatMap((action) => (action.type === "notify_parent" ? [action.body] : [])).join()).toContain("could not be checked");
  });

  it("runs the checks first when a review passed and no check ran", () => {
    const actions = next(run(), [review()]);
    expect(completed(actions)).toEqual([]);
    expect(actions.map(({ type }) => type)).toContain("run_host_stage0");
  });

  it("has the one reviewer look for attacks when a run without a route plan turns out to change access", () => {
    const pipeline = run({
      workType: "marketing-ads", routePlan: null, waveTasks: [task("K1", { ownsPaths: ["src/auth/login.ts"] })],
      reviewChange: {
        tree: "a".repeat(40), round: "r0", headCommit: "b".repeat(40), baseCommit: "b".repeat(40), patchPath: "/copies/run/r0.patch",
        fileCount: 1, added: 9, deleted: 0, files: [{ path: "src/auth/login.ts", added: 9, deleted: 0 }], otherPaths: [], otherPathCount: 0,
      },
    });
    expect(effectiveReviewCriticKinds(pipeline)).toEqual(["code-critic"]);
    expect(buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic" })).toContain("auth bypass, path traversal");
    const asked = next({ ...pipeline, stage: "stage0_verify" }, [checked()]);
    expect(roles(asked)).toEqual(["code-critic"]);
  });

  it("needs a reviewer but no judge when the project declares no checks: the owner heard that at the setup", async () => {
    const summaryOf = async (packageJson: string | null) => (await runStage0DeterministicChecks({
      workspaceRoot: "/copies/run", hostId: "host-invented", routeKind: "feature", workspaceSource: "pipeline",
      findChecks: async () => checksOf(packageJson),
      scanSecrets: async () => ({ ok: true, findings: [], scanErrors: [], scannedFiles: 1 }) as never,
      runCommand: async ({ argv }: { argv: readonly string[] }) => ({
        exitCode: 0, timedOut: false, stderrSnippet: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 1,
        stdoutSnippet: argv.includes("--numstat") ? "3\t1\tapp/main.py\n" : argv.includes("--abbrev-ref") ? "main\n" : argv.includes("rev-parse") ? "abcdef1\n" : "",
      }),
    } as unknown as Parameters<typeof runStage0DeterministicChecks>[0])).summary;
    for (const packageJson of [null, '{"name":"x"}']) {
      const summary = await summaryOf(packageJson);
      expect(summary).toContain("STAGE0 project-checks=none");
      expect(roles(next(run(), [checked({ summary }), review()]))).toEqual([]);
    }
    expect(await summaryOf('{"scripts":{"test":"vitest run"}}')).not.toContain("not-checked");
  });

  it("waits for the owner where the owner wants to approve, and one word finishes it", () => {
    const pipeline = run({ allowGreenAutoAdvance: false });
    const stop = next(pipeline, [checked(), review()]).find((action) => action.type === "mark_status");
    expect(stop).toMatchObject({ status: "awaiting_human", humanStopReason: "owner_input" });
    const approved = planNextHandoffTransition(
      { ...pipeline, status: "awaiting_human", humanStopReason: "owner_input" }, [checked(), review()], { type: "manual.advance" }, {},
    );
    expect(approved.find((action) => action.type === "mark_status")).toMatchObject({ status: "completed" });
  });
});

describe("a task starts when what it needs is done", () => {
  const tasks = [
    task("K1"), task("K2"), task("K3"), task("K4", { waveIndex: 1, dependsOn: ["K1"] }), task("K5", { waveIndex: 1 }),
    task("K6", { waveIndex: 1, dependsOn: ["K1"], ownsPaths: ["src/K2.ts"] }), task("K7", { waveIndex: 2, dependsOn: ["K4"] }),
  ];
  const select = (completedNodeIds: string[], runningNodeIds: string[], maxParallelWorkers = 3) => selectNextWaveTasksToDispatch({
    tasks, waveIndex: 0, completedNodeIds, runningNodeIds, maxParallelWorkers, pilotFirstRequired: false,
  }).map(({ nodeId }) => nodeId);

  it("and not when the slowest of the wave before it is", () => {
    expect(select(["K1", "K3"], ["K2"])).toEqual(["K4"]);
    expect(select(["K1", "K3", "K4"], ["K2"])).toEqual(["K7"]);
  });

  it("but keeps the order of the plan, shared files and the limit of coders", () => {
    // K5 names no need, so the plan alone says when it starts; K6 writes a file K2 still works on.
    expect(select(["K1", "K3"], ["K2"], 5)).not.toContain("K5");
    expect(select(["K1", "K3"], ["K2"], 5)).not.toContain("K6");
    expect(select(["K1"], ["K2", "K3"], 2)).toEqual([]);
  });

  it("but not before the pilot of its own wave, where pilots go first", () => {
    const wave = [task("A"), task("B"), task("P", { waveIndex: 1, dependsOn: ["B"], isPilot: true }), task("D", { waveIndex: 1, dependsOn: ["A"] })];
    const ready = (pilotFirstRequired: boolean) => selectNextWaveTasksToDispatch({
      tasks: wave, waveIndex: 0, completedNodeIds: ["A"], runningNodeIds: ["B"], maxParallelWorkers: 3, pilotFirstRequired,
    }).map(({ nodeId }) => nodeId);
    expect(ready(true)).toEqual([]);
    expect(ready(false)).toEqual(["D"]);
  });

  it("while the run counts every wave as open until all of it is done", () => {
    const coder = (nodeId: string, waveIndex: number, extra: Partial<HandoffStageThreadRecord> = {}) =>
      record("wave_exec", "wave_exec:w" + String(waveIndex) + ":" + nodeId, { role: "code-worker", modelRole: "code-worker", nodeId, waveIndex, ...extra });
    const open = { status: "running" as const, verdict: null, completedAt: null };
    const pipeline = run({ stage: "wave_exec", waveTasks: [task("K1"), task("K2"), task("K4", { waveIndex: 1, dependsOn: ["K1"] })] });
    const step = (records: HandoffStageThreadRecord[], state = pipeline) =>
      planNextHandoffTransition(state, records, { type: "manual.resume" }, {});
    const started = (actions: ReturnType<typeof step>) =>
      actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads.map(({ stageKey }) => stageKey) : []));

    expect(started(step([coder("K1", 0), coder("K2", 0, open)]))).toEqual(["wave_exec:w1:K4"]);
    // K4 is done first: the run still waits for K2 and starts nothing twice.
    expect(step([coder("K1", 0), coder("K2", 0, open), coder("K4", 1)]).some(({ type }) => type !== "mark_status")).toBe(false);
    expect(step([coder("K1", 0), coder("K2", 0), coder("K4", 1, open)])).toContainEqual(expect.objectContaining({ currentWaveIndex: 1 }));
    expect(step([coder("K1", 0), coder("K2", 0), coder("K4", 1)]).some(({ type }) => type === "run_host_stage0")).toBe(true);
    // A task that failed is repaired once nobody writes beside the fixer.
    const failed = coder("K2", 0, { verdict: "fail", blockers: ["the test hangs"] });
    expect(started(step([coder("K1", 0), failed, coder("K4", 1, open)]))).toEqual([]);
    expect(started(step([coder("K1", 0), failed, coder("K4", 1)]))).toEqual(["fixer:r1"]);
  });
});

describe("what a stage reads when there is too much", () => {
  const goal = "The whole invented request. " + "It has many words. ".repeat(110) + "THE END OF THE GOAL";
  const pipeline = run({
    goal, reviewChange: {
      tree: "a".repeat(40), round: "r1", headCommit: "b".repeat(40), baseCommit: "b".repeat(40), patchPath: "/copies/run/change-r1.patch",
      fileCount: 1, added: 9, deleted: 0, files: [{ path: "src/K1.ts", added: 9, deleted: 0 }], otherPaths: [], otherPathCount: 0,
    },
  });
  const notedFindings = Array.from({ length: 12 }, (_, index) => "note " + String(index) + " " + "n".repeat(500));

  it("is the goal and all findings first, the notes only where room is left", () => {
    const fixer = (blockers: string[]) => buildHierarchicalStagePrompt("fixer", pipeline, { blockers, notedFindings });
    const crowded = fixer(Array.from({ length: 12 }, (_, index) => "F" + String(index + 1) + " " + "b".repeat(2500)));
    expect(crowded.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    expect(crowded).toContain("THE END OF THE GOAL");
    expect(crowded).toContain("F12 ");
    expect(fixer(["F1 one line is lost"])).toContain("note 11 ");
  });

  it("is the goal, the change and every number for a reviewer with long findings of its own", () => {
    const previousFindings = Array.from({ length: 12 }, (_, index) => ({ id: "F" + String(index + 1), text: "x".repeat(3300) }));
    const prompt = buildHierarchicalStagePrompt("review_fanout", pipeline, { criticKind: "code-critic", previousFindings, notedFindings });
    expect(prompt.length).toBeLessThanOrEqual(MAX_STAGE_PROMPT_CHARS);
    expect(prompt).toContain("THE END OF THE GOAL");
    expect(prompt).toContain("change-r1.patch");
    for (const { id } of previousFindings) expect(prompt).toContain("- " + id + " x");
  });
});

describe("a run with the driver", () => {
  function start() {
    const db = new Database(":memory:");
    cleanups.push(() => db.close());
    const repo = createHandoffSqliteRepo({
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); },
      },
    } as unknown as BbPluginApi);
    repo.migrate();
    const chats: Array<{ role: string; prompt: string }> = [];
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      executionPoolService: {
        spawnRoleThread: async ({ role, modelRole, prompt }) => {
          chats.push({ role: modelRole ?? role, prompt });
          return { ok: true, role, threadId: "thr-" + String(chats.length), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
        },
      },
      coreBridgeService: {
        notifyThread: async () => ({ delivered: true, via: "vk-system-notice" }), publishRealtime: () => undefined,
      } as never,
      runStage0Check: async () => ({ ok: true, summary: "STAGE0 check=npm test exit=0", blockers: [] }),
      getSettings: () => ({ slopFreeZones: [], coderFixAttempts: 1, fixerEscalationAttempts: 1, parallelResearchEnabled: true }),
    });
    const pipeline = () => repo.getPipelineByRunId("run-1150")!;
    return {
      driver, chats, pipeline,
      async handIn(value: StageResultInput) {
        const threadId = "thr-" + String(chats.length);
        expect(driver.submitStageResult(threadId, complete(repo, threadId, value))).toMatchObject({ ok: true });
        await driver.handleThreadIdle({ threadId, lastAssistantText: "Handed in." });
      },
      passport() {
        const stageThreads = repo.listStageThreads(pipeline().pipelineId);
        const forms = new Map(stageThreads.flatMap(({ threadId }) => {
          const { result } = repo.readStageResult(threadId);
          return result === null ? [] : [[threadId, result] as const];
        }));
        return renderRunPassport({ pipeline: pipeline(), stageThreads, forms, nowMs: 1_700_000_000_000 });
      },
    };
  }
  const begin = { runId: "run-1150", projectId: "proj-invented", routeKind: "fix" as const, title: "Fix", goal: "Fix src/a.ts." };
  const done: StageResultInput = { status: "pass", summary: "done", blockers: [] };

  it("ends after one review when only rare cases were found, and keeps them", async () => {
    const env = start();
    await env.driver.startPipeline(begin);
    await env.handIn(done);
    await env.handIn({ status: "fail", summary: "one rare case", findings: [finding("rare_case", "src/a.ts:9 a tab before the list")] });
    expect(env.pipeline()).toMatchObject({ status: "completed", fixRound: 0 });
    expect(env.chats.map(({ role }) => role)).toEqual(["code-worker", "code-critic"]);
    expect(env.passport()).toMatch(/## Noted, did not hold the run\n+- src\/a\.ts:9 a tab before the list — somebody saves a file/);
  });

  it("gives the fixer what holds, and the rare case beside it only as a note", async () => {
    const env = start();
    await env.driver.startPipeline(begin);
    await env.handIn(done);
    await env.handIn({
      status: "fail", summary: "two problems",
      findings: [finding("ordinary_use", "src/a.ts:4 loses the last line"), finding("rare_case", "src/a.ts:9 a tab before the list")],
    });
    const fixer = env.chats.at(-1)!;
    expect(fixer.prompt).toContain("Known blockers:\n- F1 src/a.ts:4 loses the last line — somebody saves a file\n");
    expect(fixer.prompt).toMatch(/Noted by the reviewers, holds nothing\.[^\n]*\n- src\/a\.ts:9 a tab before the list/);
    await env.handIn({ ...done, prevention: { stage: "structure", how: "The file is written whole." } });
    const again = env.chats.at(-1)!;
    expect(again.role).toBe("code-critic");
    expect(again.prompt).toContain("Findings of the previous round:\n- F1 src/a.ts:4 loses the last line");
    expect(again.prompt).toMatch(/Noted by you in an earlier round, holds nothing\.[^\n]*\n- src\/a\.ts:9 a tab before the list/);
    await env.handIn({ status: "pass", summary: "F1 is closed", findings: [] });
    expect(env.pipeline()).toMatchObject({ status: "completed", fixRound: 1 });
  });
});
