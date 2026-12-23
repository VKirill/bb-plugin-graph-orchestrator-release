import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  handoffPipelineRecordSchema, handoffStageSchema, type HandoffPipelineRecord, type HandoffStage, type HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { GREEN_APPROVAL_NEED } from "@/src/contracts/stage-keys";
import { endsInText, ENVIRONMENT_BLOCKER_PREFIX, planNextHandoffTransition } from "@/src/modules/execution-pool";
import { approvalRefusal, controlsOf, hasRefusalWords, MACHINE_BLOCKER_PREFIX, resultOfControl, stagesOfRun } from "@/src/modules/pm-room/ui";

const task = (nodeId: string, waveIndex = 0) => ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [] });

function run(stage: HandoffStage, extra: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env", workspaceRoot: "/copy", hostId: "host", parentThreadId: null,
    routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4,
    autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage, status: "awaiting_human",
    humanStopReason: "owner_input", ownerNeed: "Blue or green?", fixRound: 0, currentWaveIndex: 0, waveTasks: [task("K1"), task("K2")],
    error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] }, ...extra,
  });
}

let clock = 10;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp", stage, stageKey, threadId: "thr-" + String(clock), role: "critic", modelRole: stage,
    providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass", mergeLane: null, waveTasks: [], summary: "done",
    blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock, ...extra,
  };
}
const ASKS = { verdict: "blocked" as const, blockers: ["Blue or green?"] };
const coder = (nodeId: string, extra: Partial<HandoffStageThreadRecord> = {}) =>
  record("wave_exec", "wave_exec:w0:" + nodeId, { role: "code-worker", modelRole: "code-worker", nodeId, waveIndex: 0, ...extra });
const reviewer = (kind: string, extra: Partial<HandoffStageThreadRecord> = {}) => record("review_fanout", "review_fanout:r0:" + kind, { modelRole: kind, ...extra });
const checks = (extra: Partial<HandoffStageThreadRecord> = {}) => record("stage0_verify", "stage0_verify:r0", { role: "host", ...extra });
const read = [coder("K1"), coder("K2"), checks(), reviewer("spec-critic"), reviewer("code-critic")];
const judge = record("merge_judge", "merge_judge:r0", { mergeLane: "yellow", verdict: "blocked" });
const text = { workType: "content-post", waveTasks: [], routePlan: null, humanStopReason: "no_progress", ownerNeed: null };
const draft = record("content_draft", "content_draft:r0", { role: "docs-writer" });

/** What the planner does when the owner presses "go on", in the words of the buttons. */
function whatHappens(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[]): string {
  const actions = planNextHandoffTransition(pipeline, records, { type: "manual.advance" });
  if (actions.some((action) => action.type === "mark_status" && action.status === "completed")) return "finish";
  if (actions.some((action) => action.type === "run_host_stage0")) return "check";
  const spawned = actions.flatMap((action) => (action.type === "spawn_threads" ? [action.stage] : []));
  return spawned.length > 0 && spawned.every((stage) => stage === pipeline.stage) && pipeline.stage !== "wave_exec" ? "again" : "go_on";
}

const STOPS: [string, HandoffPipelineRecord, HandoffStageThreadRecord[]][] = [
  ["a judged result", run("merge_judge"), [...read, judge]],
  ["a reviewed result with a question", run("review_fanout"), [...read.slice(0, 4), reviewer("code-critic", ASKS)]],
  ["a repair after the judge", run("merge_judge"), [...read, judge, record("fixer", "fixer:c1", ASKS)]],
  ["a judged repair that nobody checked", run("merge_judge", { closingRound: 1 }), [...read, record("fixer", "fixer:c1", ASKS), judge]],
  ["a judge without checks on its route", run("merge_judge", { routeKind: "docs", workType: "research-docs", waveTasks: [] }), [record("fixer", "fixer:c1", ASKS), judge]],
  ["a reviewer that still reads", run("review_fanout"), [...read.slice(0, 3), reviewer("code-critic", ASKS), reviewer("spec-critic", { status: "running", verdict: null })]],
  ["a reviewer that broke off", run("review_fanout"), [...read.slice(0, 3), reviewer("code-critic", ASKS), reviewer("spec-critic", { status: "failed", verdict: null })]],
  ["a reviewer that never started", run("review_fanout"), [...read.slice(0, 3), reviewer("code-critic", ASKS)]],
  ["a repair", run("fixer"), [...read, record("fixer", "fixer:r1", ASKS)]],
  ["the recovery architect", run("recovery_architect"), [...read, record("recovery_architect", "recovery_architect:r1", ASKS)]],
  ["everything, when only the yes is missing", run("merge_judge", { ownerNeed: GREEN_APPROVAL_NEED }), [...read, judge]],
  ["the checks", run("stage0_verify"), [coder("K1"), coder("K2"), checks({ verdict: "fail", blockers: ["x"] })]],
  ["the architect", run("spec_architect"), [record("spec_architect", "spec_architect:r0", ASKS)]],
  ["the reviewer of the plan", run("plan_critic"), [record("spec_architect", "spec_architect:r0"), record("plan_critic", "plan_critic:r0", ASKS)]],
  ["the last task", run("wave_exec", { waveTasks: [task("K1"), task("K2", 1)] }), [coder("K1", ASKS)]],
  ["the last research", run("wave_exec", { routeKind: "research", workType: "research-docs", waveTasks: [task("K1")], routePlan: null }), [coder("K1", ASKS)]],
  ["a text with remarks left", run("content_voice_review", text), [draft, record("content_voice_review", "content_voice_review:r0", { verdict: "fail", blockers: ["dull"] })]],
];

describe("the buttons of a stopped run", () => {
  it.each(STOPS)("say what the planner does after %s", (_name, pipeline, records) => {
    const goOn = controlsOf(pipeline, records).controls.find(({ action }) => action === "advance");
    expect(goOn?.effect).toBe(whatHappens(pipeline, records));
  });

  it.each(STOPS)("ask once more before they end a run whose work is delivered then, and only there: %s", (_name, pipeline, records) => {
    const goOn = controlsOf(pipeline, records).controls.find(({ action }) => action === "advance")!;
    const isDelivered = whatHappens(pipeline, records) === "finish" && !endsInText(pipeline.routeKind, pipeline.workType);
    expect(goOn.asks !== undefined).toBe(isDelivered);
  });

  const delivery = (deliveryTarget: string, more: Record<string, unknown> = {}) => ({ settings: { deliveryTarget }, defaultBranch: "main", ...more });
  const MERGE = "merge-to-main-and-push";
  describe.each([["when only the yes is missing", GREEN_APPROVAL_NEED], ["at a question of the judge", "Blue or green?"]])("that end a run %s", (_when, ownerNeed) => {
    it.each([
      ["a merge", { mode: "own", delivery: delivery(MERGE) }, "Выложить", /войдёт в основную версию.*сразу увидят люди/],
      ["a pull request", { mode: "own", delivery: delivery("open-pr") }, "Принять работу", /ничего не попадёт/],
      ["a part of a big plan", { mode: "own", delivery: delivery(MERGE, { ofPlan: "part" }) }, "Принять эту часть", /войдёт в большой план.*В основную версию проекта сейчас ничего не попадёт/],
      ["the end of a big plan", { mode: "own", delivery: delivery(MERGE, { ofPlan: "whole" }) }, "Выложить", /сразу увидят люди/],
      ["a merge out of the shared folder", { mode: "shared", delivery: delivery(MERGE) }, "Выложить", /сразу увидят люди/],
      ["a folder without a main version", { mode: "shared", delivery: delivery(MERGE, { defaultBranch: null }) }, "Принять и завершить", /было выбрано в настройках/],
      ["another target in the shared folder", { mode: "shared", delivery: delivery("commit-only") }, "Принять и завершить", /было выбрано в настройках, когда она началась/],
      ["a run from before the target was written down", null, "Принять и завершить", /как выбрано в настройках/],
    ])("say where the work goes and ask twice: %s", (_name, workspace, label, follows) => {
      const runWorkspace = workspace === null ? null : { sourcePath: "/p", ...workspace };
      const { decision, controls } = controlsOf(run("merge_judge", { ownerNeed, runWorkspace }), [...read, judge]);
      expect(controls[0]).toMatchObject({ label, action: "advance", says: expect.stringMatching(follows), asks: { yes: expect.stringMatching(/^Да, /) } });
      expect(controls.map(({ effect }) => effect)).toEqual(["finish", "improve", "close"]);
      const isQuestion = ownerNeed !== GREEN_APPROVAL_NEED;
      expect(controls[0]!.says.includes("Замечания, которые вам показали, останутся")).toBe(isQuestion);
      if (!isQuestion) expect([decision!.heading, decision!.question].join(" ")).not.toMatch(/[A-Za-z]{2,}/);
    });
  });

  it("offer one way only where the work has to be repeated anyway", () => {
    for (const stage of ["research_fanout", "content_draft", "content_revise"] as const) {
      const pipeline = run(stage, { workType: stage === "research_fanout" ? "backend" : "content-post" });
      const records = [record(stage, stage + ":r0", ASKS)];
      expect(controlsOf(pipeline, records).controls.map(({ action, effect }) => [action, effect])).toEqual([["continue", "again"], ["close", "close"]]);
      expect(whatHappens(pipeline, records)).toBe("again");
    }
  });

  it("name the checks that would be left out, and offer that only when nothing else failed", () => {
    const stopped = run("stage0_verify", { humanStopReason: "infrastructure_offline", ownerNeed: "Install the browser" });
    const machine = checks({ verdict: "fail", blockers: [ENVIRONMENT_BLOCKER_PREFIX + "no browser"] });
    expect(controlsOf(stopped, [machine]).controls.map(({ effect }) => effect)).toEqual(["again", "skip_checks", "close"]);
    expect(controlsOf(stopped, [checks({ verdict: "fail", blockers: ["a test fails"] })]).controls.map(({ effect }) => effect)).toEqual(["again", "close"]);
    expect(MACHINE_BLOCKER_PREFIX).toBe(ENVIRONMENT_BLOCKER_PREFIX);
  });

  it("exist for every stage, and no two of one stop read alike", () => {
    for (const stage of handoffStageSchema.options) {
      for (const humanStopReason of ["owner_input", "no_go", "no_progress", "infrastructure_offline", null]) {
        const { controls, decision } = controlsOf(run(stage, { humanStopReason }), []);
        expect(controls.length, stage).toBeGreaterThan(0);
        expect(new Set(controls.map(({ label }) => label)).size).toBe(controls.length);
        expect(decision?.question).toBe("Blue or green?");
      }
    }
  });

  it("come with the whole question and with the remarks a button would accept", () => {
    const question = "Which one? ".repeat(600).trim();
    const { decision } = controlsOf(run("merge_judge", { ownerNeed: question }), [...read, { ...judge, blockers: ["K1 loses a line"] }]);
    expect(decision).toMatchObject({ question, remarks: ["K1 loses a line"] });
  });

  it("advise to repair what somebody who does not program cannot weigh, unless repairing no longer helps", () => {
    const remarks = [...read, { ...judge, blockers: ["K1 loses a line"] }];
    const effectsOf = (extra: Partial<HandoffPipelineRecord>, records = remarks) => controlsOf(run("merge_judge", extra), records).controls.map(({ effect }) => effect);
    expect(effectsOf({ humanStopReason: null, ownerNeed: null })).toEqual(["improve", "finish", "close"]);
    expect(controlsOf(run("merge_judge", { humanStopReason: null }), remarks).controls[0]!.says).toContain("Советуем это.");
    expect(effectsOf({ humanStopReason: "no_progress" })).toEqual(["finish", "improve", "close"]);
    expect(effectsOf({}, [...read, judge])).toEqual(["finish", "improve", "close"]);
  });

  it("can close every run that has not ended, asked first, and none that has", () => {
    for (const status of ["running", "paused", "awaiting_human"] as const) {
      const last = controlsOf(run("merge_judge", { status }), [...read, judge]).controls.at(-1)!;
      expect([last.action, last.asks === undefined]).toEqual(["close", false]);
    }
    for (const status of ["completed", "failed", "closed"] as const) {
      expect(controlsOf(run("merge_judge", { status }), []).controls.some(({ action }) => action === "close"), status).toBe(false);
    }
  });

  it("do not call it done when the run stops again at once", () => {
    const [control] = controlsOf(run("merge_judge"), [...read, judge]).controls;
    expect(resultOfControl(control!, { ok: true, reasonCode: "advanced", pipeline: run("merge_judge") }).ok).toBe(false);
    expect(resultOfControl(control!, { ok: true, reasonCode: "advanced", pipeline: run("done", { status: "completed" }) })).toEqual({ ok: true, notice: "Работа завершена." });
  });
});

it("every refusal of a run and of its start has Russian words", () => {
  const dir = "src/modules/execution-pool/";
  const codes = ["server/services/handoff-driver/closing.ts", "server/services/handoff-driver/delivery.ts", "server/services/handoff-driver/run-start.ts", "server/services/run-workspace-service.ts", "models/task-cards.ts"]
    .flatMap((file) => [...readFileSync(dir + file, "utf8").matchAll(/ok: false,\s*reasonCode: "(\w+)"|(?:refused\(\s*)"(\w+)"/g)].map((match) => match[1] ?? match[2]!));
  const releases = ["models/release.ts", "server/services/release-service.ts", "server/services/handoff-driver/release.ts"]
    .flatMap((file) => [...readFileSync(dir + file, "utf8").matchAll(/refused\("(\w+)"|reasonCode: "(\w+)"/g)].map((match) => match[1] ?? match[2]!));
  expect([codes.length > 15, new Set(releases).size > 12]).toEqual([true, true]);
  expect(releases.filter((code) => code !== "released" && code !== "already_released" && !hasRefusalWords(code))).toEqual([]);
  // The caller of a start treats an existing run as started.
  expect(codes.filter((code) => code !== "pipeline_already_exists" && !hasRefusalWords(code))).toEqual([]);
});

it("every reason not to approve a proposal, and not to keep a decision, has Russian words", () => {
  const codesOf = (file: string, pattern: RegExp) => [...readFileSync("src/modules/" + file, "utf8").matchAll(pattern)].map((match) => match[1]!);
  const gate = ["discovery-gate-g1.ts", "brainstorm-abc.ts"].flatMap((file) => codesOf("pm-room/models/" + file, /add(?:Blocking)?Reason\("(\w+)"/g));
  const refusals = [
    ...codesOf("pm-room/server/services/pm-room-service.ts", /(?:approvalFailure\(\s*|\?\? )"([a-z0-9]+(?:_[a-z0-9]+)+)"/g),
    ...codesOf("pm-room/server/repositories/pm-sqlite-repo.ts", /reasonCode: "(\w+)"/g),
  ].filter((code) => code !== "g1_gate_blocked" && code !== "idempotent_replay");
  expect([gate.length > 10, refusals.length > 5, refusals.includes("handoff_persistence_failed")]).toEqual([true, true, true]);
  const said = [
    ...gate.map((code) => approvalRefusal({ reasonCode: "g1_gate_blocked", blockingReasons: [code] })),
    ...refusals.map((code) => approvalRefusal({ reasonCode: code, blockingReasons: [code] })),
  ];
  expect(said.filter((text) => /[a-z]_[a-z]/.test(text))).toEqual([]);
  const decisions = [
    ...codesOf("memory-hub/server/services/playbook-dreamer-service.ts", /reasonCode: "(\w+)"/g), ...codesOf("memory-hub/server/handlers/playbook-dreamer-rpc.ts", /reasonCode: "(\w+)"/g),
  ];
  expect(decisions.length).toBeGreaterThan(2);
  expect(decisions.filter((code) => !hasRefusalWords(code))).toEqual([]);
});

describe("the stages of a run", () => {
  const labels = (pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[]) => stagesOfRun(pipeline, records).map(({ label, state }) => label + " " + state);
  const going = { status: "running", humanStopReason: null, ownerNeed: null };

  it("leave out what was skipped instead of calling it done", () => {
    const routePlan = { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [], fromCards: true };
    expect(labels(run("wave_exec", { ...going, routePlan }), [])).toEqual(["Выполнение active", "Проверка сборки pending", "Ревью pending"]);
    expect(labels(run("done", { ...going, status: "completed" }), read)).toEqual(["Выполнение done", "Проверка сборки done", "Ревью done"]);
  });

  it("count the directions of a research that really run", () => {
    const ray = (name: string) => record("research_fanout", "research_fanout:" + name, { modelRole: name, status: "running", verdict: null });
    expect(labels(run("research_fanout", { ...going, routePlan: null }), [ray("a")])[0]).toBe("Исследование active");
    expect(labels(run("research_fanout", { ...going, routePlan: null }), [ray("a"), ray("b"), ray("c")])[0]).toBe("Исследование: 3 направления active");
  });

  it("show where a failed run broke", () => {
    expect(labels(run("failed", { ...going, status: "failed", failedStage: "stage0_verify" }), read.slice(0, 2)))
      .toEqual(["Выполнение done", "Проверка сборки blocked", "Ревью pending"]);
  });
});
