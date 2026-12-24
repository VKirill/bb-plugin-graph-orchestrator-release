import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema,
  handoffWaveTaskSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import type { ReviewFinding } from "@/src/contracts/stage-result-schemas";
import {
  buildRoutePlan,
  planNextHandoffTransition,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
} from "@/src/modules/execution-pool";
import { createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { driverWithAgents, RUN_ID } from "./fixtures/driver";
import { repositoryWith } from "./support/projects";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const task = (nodeId: string, ownsPaths = ["src/" + nodeId + ".ts"]) => handoffWaveTaskSchema.parse({
  nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths, dependsOn: [], doneWhen: ["It works"],
});

/** Files that used to call several reviewers: payments, access and styles of a large change. */
const RISKY_FILES = [
  "src/auth/login.ts", "src/payments/charge.ts", "src/ui/card.css", "src/ui/card.tsx", "migrations/001.sql", "src/a.ts", "src/b.ts",
];

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-lean", runId: "run-lean", projectId: "proj-invented", environmentId: "env-copy", workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 2, autoEscalateFailures: 2,
    maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "stage0_verify", status: "running",
    fixRound: 0, currentWaveIndex: 0, waveTasks: [task("K1")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    ...overrides,
  });
}

let clock = 10;
function record(
  stage: HandoffStageThreadRecord["stage"],
  stageKey: string,
  extra: Partial<HandoffStageThreadRecord> = {},
): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-lean", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock,
    completedAt: clock, ...extra,
  };
}

const checks = () => record("stage0_verify", "stage0_verify:r0", { role: "host" });
const critic = (blockers: string[] = [], kind = "code-critic") => record("review_fanout", "review_fanout:r0:" + kind, {
  modelRole: kind, blockers, verdict: blockers.length > 0 ? "fail" : "pass",
});

const spawned = (actions: readonly HandoffPlannerAction[]) =>
  actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : []));
const marks = (actions: readonly HandoffPlannerAction[]) =>
  actions.flatMap((action) => (action.type === "mark_status" ? [action] : []));

/** Nothing of the old loops: no judge, no closing round, no task leaving the plan. */
function expectNoOldLoop(actions: readonly HandoffPlannerAction[]): void {
  expect(spawned(actions).filter(({ stageKey }) => /^merge_judge|:c\d/.test(stageKey))).toEqual([]);
  for (const mark of marks(actions)) {
    expect(mark.stage).not.toBe("merge_judge");
    expect(mark.closingRound ?? 0).toBe(0);
    expect(mark.setAside).toBeUndefined();
  }
}

describe("one independent critic", () => {
  it.each([
    ["feature", "backend", "large"],
    ["feature", "frontend-design", "unclear"],
    ["fix", "backend", "normal"],
    ["fix", "frontend-design", "tiny"],
  ] as const)("is all a route plans for a %s of %s, %s", (routeKind, workType, size) => {
    const plan = buildRoutePlan({
      routeKind, workType, size, knownPaths: RISKY_FILES, riskTags: ["access", "payments"], riskZones: ["src/payments"], researchRays: [],
    });
    expect(plan?.reviewers).toEqual(["code-critic"]);
  });

  const largeChange = {
    patchPath: ".graph-orchestrator/change-r0.patch", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "r0",
    fileCount: RISKY_FILES.length, added: 900, deleted: 100, files: RISKY_FILES.map((file) => ({ path: file, added: 120, deleted: 14 })),
  };

  it.each<[string, Partial<Record<keyof HandoffPipelineRecord, unknown>>]>([
    ["without a route plan", {}],
    ["with a plan made by an earlier version that listed four", {
      routePlan: {
        version: 1, size: "large", researchRays: [], riskZones: [],
        reviewers: ["spec-critic", "code-critic", "security-critic", "visual-critic"],
      },
    }],
    ["for a screen", { workType: "frontend-design" }],
  ])("is the one who starts after the checks of a large risky change, %s", (_name, extra) => {
    const actions = planNextHandoffTransition(run({ reviewChange: largeChange, ...extra }), [], {
      type: "stage0.completed", ok: true, summary: "ok",
    });
    expect(spawned(actions).map(({ modelRole }) => modelRole)).toEqual(["code-critic"]);
  });
});

describe("a green review", () => {
  it.each(["backend", "frontend-design"] as const)("goes straight to delivery for %s work, also when it is risky", (workType) => {
    const actions = planNextHandoffTransition(
      run({ stage: "review_fanout", riskTier: "high", workType, waveTasks: [task("K1", ["src/auth/login.ts"])] }),
      [checks(), critic()], { type: "manual.resume" },
    );
    expect(marks(actions)[0]).toMatchObject({ stage: "done", status: "completed" });
    expect(spawned(actions)).toEqual([]);
    expectNoOldLoop(actions);
  });

  it("runs the checks first when they are missing, instead of asking a judge", () => {
    const actions = planNextHandoffTransition(run({ stage: "review_fanout" }), [critic()], { type: "manual.resume" });
    expect(actions.map(({ type }) => type)).toContain("run_host_stage0");
    expect(marks(actions).some(({ status }) => status === "completed")).toBe(false);
    expectNoOldLoop(actions);
  });
});

const CRASH: ReviewFinding = {
  problem: "src/K1.ts:4 crashes on an empty list", scenario: "opening an empty project ends the program", effect: "ordinary_use", task: "K1",
};

/** A started run whose coder is done, and the chats it has from then on answered by the given reviewer. */
async function reviewedRun(findings: ReviewFinding[]) {
  const env = driverWithAgents();
  cleanups.push(env.close);
  await env.start({ waveTasks: [task("K1")], maxFixRounds: 2 });
  await env.handIn("wave_exec:w0:K1");
  const atWork = () => env.threads().filter(({ status }) => status === "running");
  /** Ends chats until nobody works any more; the bound fails a run that goes round for ever. */
  const answerAll = async (review: ReviewFinding[] = findings): Promise<void> => {
    for (let turn = 0; atWork().length > 0; turn += 1) {
      expect(turn, "the run does not stop: " + env.keys().join(", ")).toBeLessThan(12);
      const { stage, stageKey } = atWork()[0]!;
      await env.handIn(stageKey, stage === "review_fanout"
        ? { status: review.length > 0 ? "fail" : "pass", findings: review }
        : { prevention: { stage: "structure", how: "The empty list is one case of the loop." } });
    }
  };
  const reviews = () => env.keys().filter((key) => key.startsWith("review_fanout"));
  const repairs = () => env.keys().filter((key) => key.startsWith("fixer") || key.startsWith("recovery_architect"));
  return { ...env, answerAll, reviews, repairs };
}

describe("a run from the coder to its end", () => {
  it("is read once by one critic and delivered", async () => {
    const env = await reviewedRun([]);
    await env.answerAll();
    expect(env.pipeline()).toMatchObject({ status: "completed", stage: "done", fixRound: 0, closingRound: 0, setAside: [] });
    expect(env.reviews()).toEqual(["review_fanout:r0:code-critic"]);
    expect(env.repairs()).toEqual([]);
    expect(env.threads().some(({ stage }) => stage === "merge_judge")).toBe(false);
  });

  it("is repaired a bounded number of times, then waits for the owner, and continue adds one ordinary round", async () => {
    const env = await reviewedRun([CRASH]);
    await env.answerAll();

    const stopped = env.pipeline();
    expect(stopped).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress", closingRound: 0, closingHistory: [], setAside: [] });
    expect(stopped.fixRound).toBeGreaterThan(0);
    expect(stopped.fixRound).toBeLessThanOrEqual(stopped.maxFixRounds);
    const repairsBefore = env.repairs();
    expect(repairsBefore.length).toBeGreaterThan(0);
    expect(repairsBefore.length).toBeLessThanOrEqual(stopped.maxFixRounds);
    expect(env.reviews().every((key) => key.endsWith(":code-critic"))).toBe(true);
    expect(env.reviews()).toHaveLength(stopped.fixRound + 1);
    expect(env.notices.at(-1)?.body).toContain("src/K1.ts:4");

    expect(await env.driver.continuePipeline({ runId: RUN_ID })).toMatchObject({ ok: true, reasonCode: "continued" });
    const round = stopped.fixRound + 1;
    expect(env.pipeline()).toMatchObject({ stage: "fixer", status: "running", fixRound: round, closingRound: 0, closingHistory: [] });
    expect(env.repairs().slice(repairsBefore.length)).toEqual(["fixer:r" + String(round)]);
    expect(env.prompt("fixer:r" + String(round))).toContain("src/K1.ts:4");

    // That is one round and no more: what is still open comes back to the owner.
    await env.answerAll();
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", fixRound: round, closingRound: 0 });
    expect(env.repairs()).toHaveLength(repairsBefore.length + 1);
    expect(env.keys().filter((key) => /^merge_judge|:c\d/.test(key))).toEqual([]);
  });

  it("delivers when the one repair closes what the critic found", async () => {
    const env = await reviewedRun([CRASH]);
    await env.handIn("review_fanout:r0:code-critic", { status: "fail", findings: [CRASH] });
    await env.answerAll([]);
    expect(env.pipeline()).toMatchObject({ status: "completed", fixRound: 1, closingRound: 0 });
    expect(env.reviews()).toEqual(["review_fanout:r0:code-critic", "review_fanout:r1:code-critic"]);
    expect(env.repairs()).toHaveLength(1);
  });

  it("is not held by rare cases and faults outside the change", async () => {
    const env = await reviewedRun([
      { ...CRASH, problem: "src/K1.ts:9 fails for a name of 4000 letters", effect: "rare_case" },
      { ...CRASH, problem: "src/old.ts:2 was slow before", effect: "outside_change" },
    ]);
    await env.answerAll();
    expect(env.pipeline()).toMatchObject({ status: "completed", fixRound: 0 });
    expect(env.repairs()).toEqual([]);
  });
});

describe("what a finding costs", () => {
  const review = (blockers: string[]) => planNextHandoffTransition(
    run({ stage: "review_fanout" }), [checks(), critic(blockers)], { type: "manual.resume" },
  );
  const given = (blockers: string[]) => /Known blockers:\n((?:- .*\n)+)/.exec(spawned(review(blockers))[0]?.prompt ?? "")?.[1];

  it("is nothing when its text is tagged as a rare case or as outside the change", () => {
    const actions = review(["[rare_case] src/a.ts:4 loses a line of 9 MB", "outside_change: src/b.ts:9 was wrong before"]);
    expect(marks(actions)[0]).toMatchObject({ stage: "done", status: "completed" });
    expect(spawned(actions)).toEqual([]);
  });

  it("is one repair of the real defect only, when both kinds stand together", () => {
    expect(given(["[rare_case] src/a.ts:4 loses a line of 9 MB", "src/a.ts:12 crashes on an empty list"]))
      .toBe("- F1 src/a.ts:12 crashes on an empty list\n");
  });

  it("is counted once when the same place and problem are told twice", () => {
    expect(given([
      "src/a.ts:12 crashes on an empty list — opening an empty project ends the program",
      "src/a.ts:12  crashes on an empty list — told again in other words",
      "src/a.ts:30 crashes on an empty list — another line is another finding",
    ])).toBe(
      "- F1 src/a.ts:12 crashes on an empty list — opening an empty project ends the program\n" +
      "- F2 src/a.ts:30 crashes on an empty list — another line is another finding\n",
    );
  });
});

describe("the patch of a second round", () => {
  function project() {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "go-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    repositoryWith(root, { "first.txt": "base first\n", "second.txt": "base second\n" });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: "pipe" }).toString().trim();
    const write = async (round: string, previousTree?: string) => {
      const { ok, error, change } = await writeReviewChangeOnHost({
        workspacePath: root, baseCommit, round, ...(previousTree === undefined ? {} : { previousTree }),
      });
      expect(error).toBeNull();
      expect(ok).toBe(true);
      return { change: change!, patch: readFileSync(path.join(root, change!.patchPath), "utf8") };
    };
    const put = (file: string, text: string) => writeFileSync(path.join(root, file), text);
    return { write, put };
  }

  it("holds only what changed since the files reviewed before", async () => {
    const { write, put } = project();
    put("first.txt", "work of the first round\n");
    const first = await write("r0");
    expect(first.change.incrementalFromTree).toBeUndefined();
    put("second.txt", "repair of the second round\n");

    const second = await write("r1", first.change.tree);

    expect(second.change.incrementalFromTree).toBe(first.change.tree);
    expect(second.patch).toContain("+repair of the second round");
    expect(second.patch).not.toContain("+work of the first round");
    // The counts and names still cover the whole run, and the reader is told where the rest is.
    expect(second.change.fileCount).toBe(2);
    expect(second.change.files.map((file) => file.path).sort()).toEqual(["first.txt", "second.txt"]);
    expect(second.patch).toContain("first.txt");
  });

  it.each<[string, (tree: string) => string | undefined]>([
    ["none is given", () => undefined],
    ["git does not have it", () => "f".repeat(40)],
    ["it is no id of files", () => "--output=stolen.patch"],
    ["nothing changed since", (tree) => tree],
  ])("holds the whole run when %s", async (_name, previous) => {
    const { write, put } = project();
    put("first.txt", "work of the first round\n");
    put("second.txt", "work on the other file\n");
    const first = await write("r0");

    const second = await write("r1", previous(first.change.tree));

    expect(second.change.incrementalFromTree).toBeUndefined();
    expect(second.patch).toContain("+work of the first round");
    expect(second.patch).toContain("+work on the other file");
  });
});

describe("a run stored by an earlier version", () => {
  it("is read with its judge, its closing rounds and the tasks it set aside, and can go on", async () => {
    const env = driverWithAgents();
    cleanups.push(env.close);
    await env.start({ waveTasks: [task("K1")] });
    const { pipelineId } = env.pipeline();
    const history = [{ round: 1, openItems: ["C1 first"] }, { round: 2, openItems: ["C2 the export is empty"] }];
    const aside = [{ tasks: [task("K2")], stuck: ["K2"], findings: ["F1 lost"], branchName: "feat/open-K2", files: ["src/K2.ts"] }];
    env.db.prepare(
      "UPDATE handoff_pipelines SET stage = 'merge_judge', status = 'awaiting_human', human_stop_reason = 'no_progress', " +
        "closing_round = 2, closing_history_json = ?, set_aside_json = ? WHERE pipeline_id = ?",
    ).run(JSON.stringify(history), JSON.stringify(aside), pipelineId);
    env.db.prepare("UPDATE handoff_stage_threads SET stage = 'merge_judge', stage_key = 'merge_judge:c2', status = 'completed', " +
      "verdict = 'blocked', merge_lane = 'yellow' WHERE pipeline_id = ?").run(pipelineId);

    const reloaded = createHandoffSqliteRepo({} as unknown as BbPluginApi, { db: env.db as Database.Database }).getPipelineByRunId(RUN_ID)!;
    expect(handoffPipelineRecordSchema.parse(reloaded)).toMatchObject({
      stage: "merge_judge", closingRound: 2, closingHistory: history, setAside: aside,
    });
    expect(env.threads().map(({ stage, stageKey }) => [stage, stageKey])).toEqual([["merge_judge", "merge_judge:c2"]]);

    expect(await env.driver.continuePipeline({ runId: RUN_ID })).toMatchObject({ ok: true, reasonCode: "continued" });
    expect(env.pipeline()).toMatchObject({ stage: "fixer", status: "running", closingRound: 0, closingHistory: history, setAside: aside });
    expect(env.keys().at(-1)).toBe("fixer:r1");
    expect(env.prompt("fixer:r1")).toContain("the export is empty");
  });

  it("keeps a judge's answer usable: the planner still reads a stored merge_judge row", () => {
    const judge = record("merge_judge", "merge_judge:r0", { modelRole: "merge-judge", mergeLane: "green" });
    const event: HandoffPlannerEvent = { type: "manual.resume" };
    const actions = planNextHandoffTransition(run({ stage: "merge_judge" }), [checks(), judge], event);
    expect(marks(actions)[0]).toMatchObject({ stage: "done", status: "completed" });
  });
});
