import { afterEach, describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord, type HandoffStartPipelineCallInput,
} from "@/src/contracts/handoff-schemas";
import { MOST_POINTS_OF_A_TASK, MOST_TASKS } from "@/src/contracts/limits";
import { type PointAnswer, type StageResult, type StageResultInput, stageResultInputSchema } from "@/src/contracts/stage-result-schemas";
import { buildStagePrompt, numberedPoints, numbersOfPoints, pointsNotShown, stageResultProblems, unansweredPoints } from "@/src/modules/execution-pool";
import { driverWithAgents, GOAL_THAT_NEEDS_A_PLAN, RECEIPT } from "./fixtures/driver";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const card = (id: string, points: number) => ({
  id, result: "The part " + id, files: ["src/" + id + ".ts"],
  doneWhen: Array.from({ length: points }, (_, index) => ({ text: "Point " + String(index + 1) + " of " + id })),
});
const say = (answers: Record<string, PointAnswer["answer"]>, proof = "npx vitest run: exit 0"): PointAnswer[] =>
  Object.entries(answers).map(([number, answer]) => ({ number, answer, proof }));
const finding = (problem: string, effect: "goal_point_missing" | "rare_case" = "goal_point_missing") =>
  ({ problem, scenario: "The owner opens the page and does not see it.", effect });

async function run(input: Partial<HandoffStartPipelineCallInput>, deps: Parameters<typeof driverWithAgents>[0] = {}) {
  const env = driverWithAgents(deps);
  cleanups.push(env.close);
  expect(await env.start(input)).toMatchObject({ ok: true });
  return env;
}

describe("a coder of a card", () => {
  it("answers every point of its own card once", async () => {
    const env = await run({ routeKind: "feature", cards: [card("K1", 2), card("K2", 1)] });
    const answer = (points: PointAnswer[] | undefined, more: Partial<StageResultInput> = {}) =>
      env.submit("wave_exec:w0:K1", { ...(points === undefined ? {} : { points }), ...more });

    expect(answer(undefined).message).toContain("no answer for K1.1, K1.2");
    expect(answer(say({ "K1.1": "met" })).message).toContain("no answer for K1.2");
    expect(answer(say({ "K1.1": "met", "K1.2": "met", "K2.1": "met" })).message).toContain("points answers K2.1, but the numbers are K1.1, K1.2");
    expect(answer([...say({ "K1.1": "met", "K1.2": "met" }), ...say({ "K1.1": "met" })]).message).toContain("K1.1 more than once");
    expect(answer(say({ "K1.1": "met", "K1.2": "missing" })).message).toContain("K1.2 is missing: finish it, or choose fail");
    expect(answer(say({ "K1.2": "missing" }), { status: "fail", blockers: ["K1.2 needs another file"] })).toMatchObject({ ok: true });
    expect(answer(say({ "K1.1": "met", "K1.2": "not_shown" }))).toMatchObject({ ok: true });
  });

  it("has them read by whoever comes after it", async () => {
    const env = await run({ cards: [card("K1", 1)] });
    await env.handIn("wave_exec:w0:K1", { points: say({ "K1.1": "met" }, "src/K1.ts:7") });
    expect(env.threads()[0]!.summary).toContain("K1.1 met: src/K1.ts:7");
    expect(env.prompt("review_fanout:r0:code-critic")).toContain("K1.1 met: src/K1.ts:7");
  });

  it("is not asked for a field its form does not have, when it was at work during the update", async () => {
    const env = await run({ cards: [card("K1", 1)] });
    env.db.prepare("UPDATE handoff_stage_threads SET form_version = NULL").run();
    expect(env.submit("wave_exec:w0:K1", {})).toMatchObject({ ok: true });
  });
});

describe("the reviewer who answers for the goal", () => {
  async function reviewed(reviewer = "code-critic", input: Partial<HandoffStartPipelineCallInput> = { cards: [card("K1", 2)] }) {
    const env = await run(input);
    for (const key of env.keys().filter((name) => name.startsWith("wave_exec"))) await env.handIn(key);
    return { env, review: (form: Partial<StageResultInput>) => env.submit("review_fanout:r0:" + reviewer, { findings: [], ...form }) };
  }

  it("has to answer every point, and to report what is missing", async () => {
    const { env, review } = await reviewed();
    expect(env.prompt("review_fanout:r0:code-critic")).toContain("in the field points, with its proof");
    expect(review({}).message).toContain("no answer for K1.1, K1.2");
    const oneMissing = { points: say({ "K1.1": "met", "K1.2": "missing" }) };
    // What no finding names becomes a finding by itself; a remark that holds nothing does not stand for it.
    for (const findings of [[], [finding("src/K1.ts:3 shows nothing")], [finding("K1.20 is not there")], [finding("K1.2 is not there", "rare_case")]]) {
      expect(review({ ...oneMissing, status: "fail", findings: [...findings, finding("src/K1.ts:9 is slow", "rare_case")] })).toMatchObject({ ok: true });
    }
    // A review that found only rare cases counts as a pass, so it owes the answers too.
    expect(review({ status: "fail", findings: [finding("src/K1.ts:9 is slow", "rare_case")] })).toMatchObject({ ok: false });
    // One that refuses the change is taken without them: the run is repaired and read again.
    expect(review({ status: "fail", findings: [finding("src/K1.ts:9 loses the sum")] })).toMatchObject({ ok: true });
    expect(review({ points: say({ "K1.1": "met", "K1.2": "not_shown" }) })).toMatchObject({ ok: true });
  });

  it("is only one of several reviewers in a run that an earlier version started", async () => {
    const { env } = await reviewed("code-critic", { cards: [card("K1", 1), card("K2", 1)] });
    const mine = env.threads().find(({ stage }) => stage === "review_fanout")!;
    const spec = { ...mine, modelRole: "spec-critic", stageKey: "review_fanout:r0:spec-critic", threadId: "thr-spec" };
    const several = [...env.threads(), spec];
    const asks = (criticKind: string) =>
      buildStagePrompt("review_fanout", env.pipeline(), { criticKind, upstreamStageThreads: several }).includes("in the field points");
    expect([asks("spec-critic"), asks("code-critic")]).toEqual([true, false]);
    const problems = (record: HandoffStageThreadRecord) => stageResultProblems(
      "review_fanout", stageResultInputSchema.parse({ status: "pass", summary: "Read.", findings: [] }), env.pipeline(), 0, new Set(),
      { record, stageThreads: several },
    ).join();
    expect(problems(spec)).toContain("no answer for K1.1, K2.1");
    expect(problems(mine)).toBe("");
  });

  it("owes none in a closing round, or once a task has left with its points", async () => {
    const { env } = await reviewed();
    const asks = (change: object) =>
      buildStagePrompt("review_fanout", { ...env.pipeline(), ...change }, { criticKind: "code-critic" }).includes("in the field points");
    expect(asks({})).toBe(true);
    for (const change of [
      { closingRound: 1, closingHistory: [{ round: 1, openItems: ["C1 run the tests"] }] },
      { setAside: [{ tasks: env.pipeline().waveTasks, stuck: ["K1"], findings: [], branchName: null, files: [] }] },
    ]) {
      expect(asks(change)).toBe(false);
      env.db.prepare("UPDATE handoff_pipelines SET closing_round = ?, set_aside_json = ?")
        .run("closingRound" in change ? 1 : 0, JSON.stringify("setAside" in change ? change.setAside : []));
      expect(env.submit("review_fanout:r0:code-critic", { findings: [] })).toMatchObject({ ok: true });
    }
  });
});

describe("a point nobody could show", () => {
  it("holds nothing and is told with the delivery", async () => {
    const env = await run({ cards: [card("K1", 2)] });
    await env.handIn("wave_exec:w0:K1", { points: say({ "K1.1": "not_shown", "K1.2": "met" }, "no device here") });
    await env.handIn("review_fanout:r0:code-critic", { findings: [], points: [...say({ "K1.1": "met" }), ...say({ "K1.2": "not_shown" }, "needs a real payment")] });
    expect(env.pipeline().status).toBe("completed");
    const body = env.notices.at(-1)!.body;
    // What the coder could not show, the reviewer did.
    expect(body).toContain("nobody could show these points, tell the owner: K1.2 not shown: needs a real payment");
    expect(body).not.toContain("K1.1");
  });
});

describe("the points in the message of the delivery", () => {
  it("are those of the one reviewer of the run", async () => {
    const env = await run({ routeKind: "feature", cards: [card("K1", 1), card("K2", 1)] });
    for (const id of ["K1", "K2"]) await env.handIn("wave_exec:w0:" + id);
    expect(env.keys().filter((key) => key.startsWith("review_fanout"))).toEqual(["review_fanout:r0:code-critic"]);
    expect(env.prompt("review_fanout:r0:code-critic")).toContain("Points that must be true (each one needs an answer):\n- K1.1");
    await env.handIn("review_fanout:r0:code-critic", { findings: [], points: [...say({ "K1.1": "not_shown" }, "needs a real payment"), ...say({ "K2.1": "met" })] });
    expect(env.notices.at(-1)!.body).toContain("K1.1 not shown: needs a real payment");
    expect(env.notices.at(-1)!.body).not.toContain("K2.1");
  });

  it("stay those of the reviewer who was asked, also when the last repair brought another one", () => {
    const record = (stage: "wave_exec" | "review_fanout", modelRole: string) => ({ stage, modelRole, nodeId: "main", threadId: "thr-" + modelRole }) as HandoffStageThreadRecord;
    const forms = new Map<string, StageResult>([
      ["thr-frontend-worker", { status: "pass", summary: "", blockers: [], points: say({ "main.1": "met" }) }],
      ["thr-visual-critic", { status: "pass", summary: "", blockers: [], points: say({ "main.1": "not_shown" }, "no phone here") }],
      ["thr-code-critic", { status: "pass", summary: "", blockers: [] }],
    ]);
    const change = { patchPath: "p", baseCommit: "a".repeat(40), tree: "b".repeat(40), round: "c1", fileCount: 1, added: 1, deleted: 0, files: [{ path: "src/a.ts", added: 1, deleted: 0, omitted: false }] };
    const pipeline = {
      routeKind: "fix", workType: "frontend-design", goal: "Do it.", title: "T", waveTasks: [], reviewChange: change,
      routePlan: { version: 1, size: "tiny", researchRays: [], reviewers: ["visual-critic"], riskZones: [] },
    } as unknown as HandoffPipelineRecord;
    const threads = [record("wave_exec", "frontend-worker"), record("review_fanout", "visual-critic"), record("review_fanout", "visual-critic"), record("review_fanout", "code-critic")];
    expect(pointsNotShown(pipeline, threads, forms).map(({ proof }) => proof)).toEqual(["no phone here"]);
  });

  it("are told as well when git had nothing to deliver", async () => {
    const env = await run({ cards: [card("K1", 1)] }, { deliverAndCleanup: () => Promise.resolve({ ...RECEIPT, skipped: true, summary: "Git delivery skipped." }) });
    await env.handIn("wave_exec:w0:K1");
    await env.handIn("review_fanout:r0:code-critic", { findings: [], points: say({ "K1.1": "not_shown" }, "no device here") });
    expect(env.pipeline().status).toBe("completed");
    expect(env.notices.at(-1)!.body).toContain("| nobody could show these points, tell the owner: K1.1 not shown: no device here");
    expect(env.notices.at(-1)!.body).not.toContain("skipped");
  });
});

it("the numbers of a stored task whose id has a space around it are those a form can hold", () => {
  const task = { nodeId: " K1 ", doneWhen: ["It works", "K1.2 It is fast"] };
  expect([numbersOfPoints(task), numberedPoints(task)]).toEqual([["K1.1", "K1.2"], ["K1.1 It works", "K1.2 It is fast"]]);
  expect(unansweredPoints(numbersOfPoints(task), say({ "K1.1": "met", "K1.2": "met" }))).toEqual([]);
});

it("a form holds an answer for every point the largest plan can have", () => {
  const points = Array.from({ length: MOST_TASKS * MOST_POINTS_OF_A_TASK }, (_, index) => ({ number: "K" + String(index), answer: "met" as const, proof: "seen" }));
  expect(points).toHaveLength(12_000);
  expect(stageResultInputSchema.safeParse({ status: "pass", summary: "Done.", points }).success).toBe(true);
});

it("a coder sees the numbers also when its task text repeats the points", () => {
  const task = { nodeId: "API", title: "API", prompt: "Build it. The API answers 200.", waveIndex: 0, ownsPaths: ["src/api.ts"], dependsOn: [], doneWhen: ["The API answers 200."] };
  const record = { pipelineId: "hp", runId: "run", projectId: "proj", environmentId: null, workspaceRoot: "/copy", hostId: "host", parentThreadId: null, routeKind: "feature", title: "T", goal: "Do it.",
    qualityLoopMode: "blockers-only", maxFixRounds: 1, autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", status: "running",
    fixRound: 0, currentWaveIndex: 0, waveTasks: [task], error: null, createdAt: 1, updatedAt: 1, completedAt: null };
  expect(buildStagePrompt("wave_exec", handoffPipelineRecordSchema.parse(record), { task })).toContain("API.1 The API answers 200.");
});

describe("a small request without cards", () => {
  const doneWhen = [{ text: "The sum is right", check: "npx vitest run tests/sum.test.ts" }, { text: "The page shows it" }];

  it("has the points the chat named, for the coder and the reviewer", async () => {
    const env = await run({ doneWhen });
    expect(env.pipeline()).toMatchObject({ goal: "Repair the sum in src/sum.ts.", waveTasks: [{ nodeId: "main" }] });
    const text = env.prompt("wave_exec:w0:main");
    expect(text).toContain("main.1 The sum is right [check: npx vitest run tests/sum.test.ts]\n  - main.2 The page shows it [a reviewer checks it]");
    expect(text.split("Repair the sum in src/sum.ts.")).toHaveLength(2);
    expect(env.submit("wave_exec:w0:main", {}).message).toContain("no answer for main.1, main.2");
    await env.handIn("wave_exec:w0:main");
    expect(env.prompt("review_fanout:r0:code-critic")).toContain("- main.2 The page shows it");
  });

  it("has one point when the chat named none, so that somebody answers for the goal", async () => {
    const env = await run({});
    expect(env.submit("wave_exec:w0:main", {}).message).toContain("no answer for main.1");
    await env.handIn("wave_exec:w0:main");
    expect(env.submit("review_fanout:r0:code-critic", { findings: [] }).message).toContain("no answer for main.1");
  });

  it("has them read by whoever repairs it, because a finding names a point by its number", async () => {
    const env = await run({ doneWhen });
    await env.handIn("wave_exec:w0:main");
    await env.handIn("review_fanout:r0:code-critic", { status: "fail", findings: [finding("main.2 is not there")], points: say({ "main.1": "met", "main.2": "missing" }) });
    expect(env.prompt("fixer:r1")).toContain("Points that must be true:\n- main.1 The sum is right [check: npx vitest run tests/sum.test.ts]\n- main.2 The page shows it");
    const several = await run({ cards: [card("K1", 1), card("K2", 1)] });
    await several.handIn("wave_exec:w0:K1", { status: "fail", blockers: ["K1.1 is not there"] });
    await several.handIn("wave_exec:w0:K2");
    expect(several.keys().at(-1)).toBe("fixer:r1");
    expect(/Points that must be true:\n(?:- .*\n)+/.exec(several.prompt("fixer:r1"))?.[0].match(/K\d\.\d/g)).toEqual(["K1.1"]);
  });

  it("has them answered one by one for a document too", async () => {
    const env = await run({ routeKind: "docs", workType: "research-docs", goal: "Describe the sum.", doneWhen });
    expect(env.submit("wave_exec:w0:main", {}).message).toContain("no answer for main.1, main.2");
    await env.handIn("wave_exec:w0:main");
    expect(env.submit("review_fanout:r0:spec-critic", { findings: [] }).message).toContain("no answer for main.1, main.2");
  });

  it("gives them to the architect when it needs a plan", async () => {
    const env = await run({ routeKind: "feature", goal: GOAL_THAT_NEEDS_A_PLAN, parallelResearchEnabled: false, doneWhen });
    expect(env.pipeline().waveTasks).toEqual([]);
    expect(env.prompt("spec_architect")).toContain("Done when:\n1. The sum is right [check: npx vitest run tests/sum.test.ts]\n2. The page shows it");
  });
});
