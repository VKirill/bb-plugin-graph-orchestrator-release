import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { STAGE_RESULT_TOOL_NAME, stageResultInputSchema, type StageResultInput } from "@/src/contracts/stage-result-schemas";
import { agentAccessPolicy } from "@/src/modules/core-bridge";
import { createBbRuntimeRepo } from "@/src/modules/core-bridge/server";
import {
  buildHierarchicalStagePrompt,
  computeFindingId,
  planNextHandoffTransition,
  stageResultAccepted,
  stageResultParameters,
  stageResultProblems,
  stageToolsFor,
  type HandoffPlannerEvent,
  CARD_MAX_FILES,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const LOGIN_BUG = "src/a.ts:3 shows \"CAPTCHA required\" to a user who has just signed in";
const DATA_BUG = "src/a.ts:9 has a data loss when two people save at once";

const form = (value: StageResultInput) => stageResultInputSchema.parse(value);
const pass = (extra: Partial<StageResultInput> = {}): StageResultInput => ({ status: "pass", summary: "done", ...extra });
const fail = (blockers: string[], extra: Partial<StageResultInput> = {}): StageResultInput =>
  ({ status: "fail", summary: "not done", blockers, ...extra });

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Task " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"],
    dependsOn: [], doneWhen: ["It works"], ...extra,
  };
}

/** One more than a card may own without a size exception. */
const TOO_MANY_FILES = Array.from({ length: CARD_MAX_FILES + 1 }, (_, index) => "src/" + String(index + 1) + ".ts");

function run(overrides: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-form", runId: "run-form", projectId: "proj-invented", environmentId: null, workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: null, routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 2,
    fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [task("K1")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] },
    ...overrides,
  });
}

let clock = 10;
function record(stage: HandoffStage, stageKey: string, extra: Partial<HandoffStageThreadRecord> = {}): HandoffStageThreadRecord {
  clock += 1;
  return {
    stageThreadId: "st-" + String(clock), pipelineId: "hp-form", stage, stageKey, threadId: "thr-" + String(clock), role: "critic",
    modelRole: stage, providerId: null, model: null, waveIndex: null, nodeId: null, status: "completed", verdict: "pass",
    mergeLane: null, waveTasks: [], summary: "done", blockers: [], error: null, createdAt: clock, updatedAt: clock, completedAt: clock,
    ...extra,
  };
}

function plan(pipeline: HandoffPipelineRecord, records: HandoffStageThreadRecord[], event: HandoffPlannerEvent = { type: "manual.resume" }) {
  const actions = planNextHandoffTransition(pipeline, records, event);
  return {
    stop: actions.flatMap((action) => (action.type === "mark_status" && action.status === "awaiting_human" ? [action] : []))[0],
    roles: actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : [])).map((thread) => thread.modelRole),
  };
}

describe("the form of a stage", () => {
  it("shows each stage only its own fields", () => {
    const fields = (stage: HandoffStage) => Object.keys(stageResultParameters(stage)["properties"] as object);
    expect(fields("wave_exec")).toEqual(["status", "summary", "blockers", "stopReason", "ownerNeed", "friction", "why", "points", "reproduction", "prevention"]);
    expect(fields("spec_architect")).toContain("waveTasks");
    expect(fields("spec_architect")).not.toContain("lane");
    expect(fields("merge_judge")).toContain("lane");
    expect(fields("review_fanout")).toEqual(["status", "summary", "findings", "stopReason", "ownerNeed", "friction", "points", "decisionRecord"]);
    expect(stageResultParameters("merge_judge")["required"]).toEqual(["status", "summary", "lane"]);
  });

  it("goes only to chats of a run, by the stored stage before the chat's own notes", () => {
    expect(stageToolsFor(null, {})).toBeNull();
    expect(stageToolsFor(null, { stage: "invented" })).toBeNull();
    expect(stageToolsFor(null, { stage: "fixer" })?.map((tool) => tool.name)).toEqual([STAGE_RESULT_TOOL_NAME]);
    expect(stageToolsFor("wave_exec", { stage: "merge_judge" })?.[0]?.parameters).toEqual(stageResultParameters("wave_exec"));
  });

  it.each<[string, HandoffStage, StageResultInput, RegExp | null]>([
    ["a clean pass", "review_fanout", pass(), null],
    ["findings", "review_fanout", fail(["src/a.ts:3 crashes"]), null],
    ["a pass with findings", "review_fanout", pass({ blockers: ["src/a.ts:3 crashes"] }), /status is pass, but blockers are listed/],
    ["a refusal without a reason", "review_fanout", fail([]), /findings is empty/],
    ["an owner stop without the need", "fixer", fail(["no access"], { stopReason: "owner_input" }), /ownerNeed is missing/],
    ["an owner stop that passes", "fixer", pass({ stopReason: "no_go", ownerNeed: "Decide it" }), /but status is pass/],
    ["a green lane that fails", "merge_judge", fail(["open"], { lane: "green" }), /lane green does not fit status fail/],
    ["a judge without a lane", "merge_judge", pass(), /lane is missing/],
    ["a plan without tasks", "spec_architect", pass(), /waveTasks is empty/],
    ["a plan with a loop", "spec_architect", pass({ waveTasks: [task("a", { dependsOn: ["b"] }), task("b", { dependsOn: ["a"] })] }), /cycle/i],
  ])("answers to %s", (_name, stage, value, problem) => {
    const problems = stageResultProblems(stage, form(value), run(), 0).join("\n");
    if (problem === null) expect(problems).toBe("");
    else expect(problems).toMatch(problem);
  });

  it("lets a plan that is only too large through after two refusals", () => {
    const large = form(pass({ waveTasks: [task("a", { ownsPaths: TOO_MANY_FILES })] }));
    expect(stageResultProblems("spec_architect", large, run(), 1).join()).toMatch(/owns 21 files/);
    expect(stageResultProblems("spec_architect", large, run(), 2)).toEqual([]);
  });

  it("is named once in the instructions, with the lines only where the agent has no such tool", () => {
    const prompt = buildHierarchicalStagePrompt("review_fanout", run(), { criticKind: "code-critic" });
    expect(prompt.split(STAGE_RESULT_TOOL_NAME)).toHaveLength(2);
    expect(prompt).not.toContain("HANDOFF_STATUS");
    expect(prompt).not.toContain("Only when you have no such tool");
    const withoutTool = buildHierarchicalStagePrompt("review_fanout", run(), { criticKind: "code-critic", supportsStageResultTool: false });
    expect(withoutTool.split("HANDOFF_STATUS")).toHaveLength(2);
    expect(withoutTool.split(STAGE_RESULT_TOOL_NAME)).toHaveLength(2);
    expect(withoutTool).toContain("Only when you have no such tool");
  });
});

describe("a stop for the owner", () => {
  const critics = (blockers: string[], ownerStop?: HandoffStageThreadRecord["ownerStop"]) => [
    record("stage0_verify", "stage0_verify:r0", { role: "host" }),
    record("review_fanout", "review_fanout:r0:spec-critic", { modelRole: "spec-critic", ownerStop: { reason: "none", need: null } }),
    record("review_fanout", "review_fanout:r0:code-critic", { modelRole: "code-critic", verdict: "fail", blockers, ownerStop }),
  ];

  it("does not come from words in a finding", () => {
    for (const bug of [LOGIN_BUG, DATA_BUG]) {
      const next = plan(run(), critics([bug], { reason: "none", need: null }));
      expect(next.stop).toBeUndefined();
      expect(next.roles).toHaveLength(1);
    }
  });

  it("comes from the field, with the sentence the agent wrote", () => {
    const next = plan(run(), critics(["the page cannot be opened"], { reason: "owner_input", need: "Sign in to the invented shop" }));
    expect(next).toMatchObject({ roles: [], stop: { humanStopReason: "owner_input", ownerNeed: "Sign in to the invented shop" } });
  });

  it("still looks at the words of an agent that left the field out", () => {
    expect(plan(run(), critics([LOGIN_BUG])).stop).toMatchObject({ humanStopReason: "owner_input" });
  });

  it("is not taken from an answer whose finding the owner has already accepted", () => {
    const accepted = "src/a.ts:3 the price rule is open", crash = "src/a.ts:9 crashes on an empty list";
    const actions = planNextHandoffTransition(
      run(), critics([accepted, crash], { reason: "owner_input", need: "Choose the price rule" }), { type: "manual.resume" },
      { acceptedFindingIds: new Set([computeFindingId(accepted)]) },
    );
    expect(actions.some((action) => action.type === "mark_status" && action.status === "awaiting_human")).toBe(false);
    expect(actions.flatMap((action) => (action.type === "spawn_threads" ? action.threads : [])).map((thread) => thread.stageKey).join()).toContain("fixer");
  });

  it("is not guessed for a judge or an architect either", () => {
    const judge = record("merge_judge", "merge_judge", {
      modelRole: "merge-judge", verdict: "fail", mergeLane: "yellow", blockers: [LOGIN_BUG], ownerStop: { reason: "none", need: null },
    });
    expect(plan(run({ stage: "merge_judge" }), [record("stage0_verify", "stage0_verify:r0", { role: "host" }), judge]).stop).toBeUndefined();
    const architect = record("spec_architect", "spec_architect", {
      modelRole: "spec-architect", verdict: "blocked", blockers: [DATA_BUG], ownerStop: { reason: "none", need: null },
    });
    expect(plan(run({ stage: "spec_architect", waveTasks: [] }), [architect]).stop).toBeUndefined();
  });
});

function setup() {
  const db = new Database(":memory:");
  const repo = createHandoffSqliteRepo({
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => { for (const sql of statements) target.exec(sql); },
    },
  } as unknown as BbPluginApi);
  repo.migrate();
  let count = 0;
  const spawned: Array<{ modelRole: string; stage?: string; prompt: string; key: string; node?: string }> = [];
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: vi.fn().mockImplementation(async (args: { role: string; modelRole?: string; stage?: string; prompt: string; threadKey: string; nodeId?: string }) => {
        spawned.push({ modelRole: args.modelRole ?? args.role, stage: args.stage, prompt: args.prompt, key: args.threadKey, node: args.nodeId });
        return { ok: true, role: args.role, threadId: "thr-" + String(++count), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      }),
    },
    coreBridgeService: { notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })), publishRealtime: vi.fn() },
    runStage0Check: vi.fn(async () => ({ ok: true, summary: "checked", blockers: [] })),
    getSettings: () => ({ slopFreeZones: [], coderFixAttempts: 1, fixerEscalationAttempts: 1, parallelResearchEnabled: true }),
  });
  const idle = (thread: number, text: string) => driver.handleThreadIdle({ threadId: "thr-" + String(thread), lastAssistantText: text });
  const submit = (thread: number, value: unknown) => driver.submitStageResult("thr-" + String(thread), complete(repo, "thr-" + String(thread), value as StageResultInput));
  const stored = (thread: number) => repo.findStageThreadByThreadId("thr-" + String(thread));
  return { db, repo, driver, spawned, idle, submit, stored };
}
const start = { runId: "run-form", projectId: "proj-invented", routeKind: "fix" as const, title: "Fix", goal: "Fix src/a.ts." };

describe("a stored run", () => {
  it("walks from the coder to the end on forms alone", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    expect(env.spawned[0]).toMatchObject({ modelRole: "code-worker", stage: "wave_exec" });
    expect(env.submit(1, pass())).toMatchObject({ ok: true, stage: "wave_exec" });
    await env.idle(1, "K1.1 is met: src/a.ts:3");
    expect(env.stored(1)).toMatchObject({ status: "completed", verdict: "pass", ownerStop: { reason: "none", need: null } });
    expect(env.stored(1)?.summary).toContain("K1.1 is met");
    expect(env.spawned.map((chat) => chat.modelRole)).toEqual(["code-worker", "code-critic"]);
    expect(env.submit(2, { ...pass(), findings: [] })).toMatchObject({ ok: true, stage: "review_fanout" });
    await env.idle(2, "Nothing found.");
    expect(env.repo.getPipelineByRunId("run-form")?.status).toBe("completed");
    env.db.close();
  });

  it("believes the form and not the text beside it", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    env.submit(1, fail(["src/a.ts:3 is not repaired"]));
    await env.idle(1, "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: done\nHANDOFF_BLOCKERS: []");
    expect(env.stored(1)).toMatchObject({ verdict: "fail", blockers: ["src/a.ts:3 is not repaired"] });
    env.db.close();
  });

  it("takes the last form, and a refused one never counts", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    expect(env.submit(1, pass()).ok).toBe(true);
    const refused = env.submit(1, fail([]));
    expect(refused).toMatchObject({ ok: false, stage: "wave_exec" });
    expect(refused.message).toContain("blockers is empty");
    await env.idle(1, "I stopped here.");
    expect(env.stored(1)).toMatchObject({ verdict: "blocked", blockers: ["missing_structured_handoff_status"] });
    env.db.close();
  });

  it("reads the text of an agent that has no such tool", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    await env.idle(1, "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: done\nHANDOFF_BLOCKERS: []\nHANDOFF_STOP_REASON: none\nHANDOFF_OWNER_NEED: none");
    expect(env.stored(1)).toMatchObject({ verdict: "pass", ownerStop: { reason: "none", need: null } });
    env.db.close();
  });

  it("answers a stranger and a chat that is already closed", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    expect(env.submit(99, pass())).toMatchObject({ ok: false, message: expect.stringContaining("not known") as string });
    env.submit(1, pass());
    await env.idle(1, "Done.");
    expect(env.submit(1, fail(["too late"]))).toMatchObject({ ok: false, message: expect.stringContaining("already closed") as string });
    expect(env.stored(1)?.verdict).toBe("pass");
    env.db.close();
  });

  it("drops an earlier form when the agent corrects it with a misshapen one", async () => {
    const env = setup();
    await env.driver.startPipeline(start);
    expect(env.submit(1, pass()).ok).toBe(true);
    const refused = env.submit(1, { status: "fail", summary: "", blockers: ["src/a.ts:3 crashes"] });
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("summary: ") as string });
    expect(env.repo.readStageResult("thr-1")).toEqual({ result: null, refusals: 0 });
    await env.idle(1, "I stopped here.");
    expect(env.stored(1)?.verdict).toBe("blocked");
    env.db.close();
  });

  it("tells a chat that was replaced that its answer comes too late", async () => {
    const env = setup();
    await env.driver.startPipeline({ ...start, routeKind: "feature", goal: "Change src/a.ts and src/b.ts to work together." });
    const first = env.spawned.length;
    const stage = env.stored(first)!.stageKey;
    await env.driver.handleThreadFailed({ threadId: "thr-" + String(first), error: "timeout" });
    expect(env.stored(env.spawned.length)?.stageKey).toBe(stage + ":retry1");
    expect(env.submit(first, fail(["no access"], { stopReason: "owner_input", ownerNeed: "Sign in" })))
      .toMatchObject({ ok: false, message: expect.stringContaining("another agent") as string });
    env.db.close();
  });

  it("does not send back a large plan that its form let through", async () => {
    const env = setup();
    // Three modules and access rules: too much for one coder, so an architect plans it.
    await env.driver.startPipeline({ ...start, routeKind: "feature", goal: "Change src/auth/login.ts, api/session.ts and web/form.ts to work together." });
    for (let step = 0; env.stored(env.spawned.length)?.stage !== "spec_architect"; step += 1) {
      expect(step).toBeLessThan(10);
      const open = env.repo.listStageThreads(env.repo.getPipelineByRunId("run-form")!.pipelineId).filter((row) => row.status === "running");
      for (const row of open) await env.driver.handleThreadIdle({ threadId: row.threadId, lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: read\nHANDOFF_BLOCKERS: []" });
    }
    const architect = env.spawned.length;
    const plan = pass({ waveTasks: [task("a", { ownsPaths: TOO_MANY_FILES })] });
    expect([1, 2, 3].map(() => env.submit(architect, plan).ok)).toEqual([false, false, true]);
    await env.idle(architect, "The plan is handed in.");
    expect(env.spawned.slice(architect).map((chat) => chat.modelRole)).not.toContain("spec-architect");
    env.db.close();
  });

  it("asks the writer of a post for the post and nothing else", () => {
    for (const stage of ["content_draft", "content_revise"] as const) {
      expect(stageResultAccepted(stage)).toContain("complete text of the post and nothing else");
    }
    expect(stageResultAccepted("content_voice_review")).not.toContain("full report");
    expect(stageResultAccepted("wave_exec")).toContain("full report");
  });
});

describe("a run that waited for the owner", () => {
  const need = { stopReason: "owner_input" as const, ownerNeed: "Put the invented shop key into the catalog" };
  const cards = [
    { nodeId: "K1", waveIndex: 0 }, { nodeId: "K2", waveIndex: 0 }, { nodeId: "K3", waveIndex: 1 }, { nodeId: "K4", waveIndex: 1 },
  ].map(({ nodeId, waveIndex }) => task(nodeId, { waveIndex }));
  const begin = async (tasks: HandoffWaveTask[]) => {
    const env = setup();
    await env.driver.startPipeline({ ...start, waveTasks: tasks });
    const status = () => env.repo.getPipelineByRunId("run-form")!;
    const chatOf = (node: string) => env.spawned.map((chat) => chat.node).lastIndexOf(node) + 1;
    const end = async (chat: number, value: StageResultInput) => { expect(env.submit(chat, value).ok).toBe(true); await env.idle(chat, "Report."); };
    return { ...env, status, chatOf, end };
  };

  it("repairs both tasks after one continue when two agents missed the same thing", async () => {
    const env = await begin(cards.slice(0, 2));
    await env.end(env.chatOf("K1"), { ...fail(["the shop key is absent"], need), status: "blocked" });
    await env.end(env.chatOf("K2"), { ...fail(["the shop key is absent"], need), status: "blocked" });
    expect(env.status()).toMatchObject({ status: "awaiting_human", humanStopReason: "owner_input" });
    await env.driver.pauseOrResume({ runId: "run-form", action: "continue" });
    for (let step = 0; step < 6 && env.status().stage !== "review_fanout"; step += 1) {
      expect(env.status().status).toBe("running");
      await env.end(env.spawned.length, pass({ prevention: { stage: "structure", how: "The key comes from the catalog." } }));
    }
    expect(env.status()).toMatchObject({ stage: "review_fanout", status: "running" });
    env.db.close();
  });

  it("does not ask again for what the owner has advanced past", async () => {
    const env = await begin([cards[0]!, cards[2]!, cards[3]!]);
    await env.end(env.chatOf("K1"), { ...fail(["the shop key is absent"], need), status: "blocked" });
    expect(env.status().status).toBe("awaiting_human");
    await env.driver.pauseOrResume({ runId: "run-form", action: "advance" });
    await env.end(env.chatOf("K3"), pass());
    expect(env.status()).toMatchObject({ status: "running", stage: "wave_exec" });
    env.db.close();
  });

  it("goes on with the agents still at work when it is advanced beside them", async () => {
    const env = await begin(cards.slice(0, 2));
    await env.end(env.chatOf("K1"), { ...fail(["the shop key is absent"], need), status: "blocked" });
    const started = env.spawned.length;
    expect(env.status().status).toBe("awaiting_human");
    expect(await env.driver.pauseOrResume({ runId: "run-form", action: "advance" })).toMatchObject({ ok: true });
    expect(env.spawned).toHaveLength(started);
    expect(env.status()).toMatchObject({ status: "running", stage: "wave_exec" });
    env.db.close();
  });

  it("starts a new chat for a task that failed and waited, not the ended one with its old answer", async () => {
    const env = await begin(cards.slice(0, 1));
    await env.end(1, fail(["the shop key is absent"], need));
    await env.driver.pauseOrResume({ runId: "run-form", action: "advance" });
    expect(env.spawned).toHaveLength(2);
    // Its edits are in the files already, so it is repaired and does not begin again.
    expect(env.spawned[1]).toMatchObject({ node: "K1", stage: "fixer" });
    expect(env.spawned[1]!.key).not.toBe(env.spawned[0]!.key);
    env.db.close();
  });

  it("forgets the form of an earlier attempt in the same chat", async () => {
    const env = await begin(cards.slice(0, 1));
    env.submit(1, fail(["src/a.ts:3 crashes"]));
    await env.idle(1, "Report.");
    const row = env.stored(1)!;
    env.repo.restartStageThreadAttempt({
      pipelineId: row.pipelineId, stage: row.stage, stageKey: row.stageKey, threadId: "thr-1", role: "code-worker",
      modelRole: row.modelRole, providerId: null, model: null, waveIndex: 0, nodeId: "K1",
    });
    expect(env.repo.readStageResult("thr-1")).toEqual({ result: null, refusals: 0 });
    env.db.close();
  });
});

describe("the tools BB shows", () => {
  it("gives a stage chat only the form, even when its role is unknown", () => {
    let configure: ((ctx: unknown) => { tools: unknown[] }) | undefined;
    const bb = { agents: { configure: (fn: typeof configure) => { configure = fn; } }, storage: {}, sdk: {} } as unknown as BbPluginApi;
    createBbRuntimeRepo(bb).registerSessionPolicies([], {
      pluginToolNames: ["graph_orchestrator_handoff_start"],
      stageToolsFor: ({ threadId, metadata }) => stageToolsFor(threadId === "thr-stage" ? "fixer" : null, metadata),
    });
    expect(configure!({ thread: { id: "thr-stage" } }).tools).toEqual([{ name: STAGE_RESULT_TOOL_NAME, parameters: stageResultParameters("fixer") }]);
    expect(configure!({ thread: { id: "thr-owner" } }).tools).toEqual(["graph_orchestrator_handoff_start"]);
  });
});

describe("the limits of an agent", () => {
  it("let only an agent of a run reach the orchestrator, for its form", () => {
    for (const access of ["review", "change", "explore"] as const) {
      expect(agentAccessPolicy(access, true).bbPlugins.names).toContain("graph-orchestrator");
      expect(agentAccessPolicy(access, false).bbPlugins.names).not.toContain("graph-orchestrator");
    }
  });
});
