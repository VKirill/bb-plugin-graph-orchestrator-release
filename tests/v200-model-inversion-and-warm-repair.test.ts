/**
 * A fast coder, a strong reader of another company, repairs in the warm chat of the author, a stronger repair by the
 * second company when that did not help, and one reminder for an agent that ended without its form.
 */
import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import { MISSING_STATUS_BLOCKER } from "@/src/contracts/stage-keys";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { effortsWanted, modelOfRole, modelsForOpenRoles, ROLE_GROUPS, type UsableModel } from "@/src/modules/pm-room";
import { createModelChoiceService, DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { independentReader, JUDGING_ROLES, type RoleModel } from "@/src/shared/model-maker";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) cleanups.pop()?.();
});

const efforts = ["low", "medium", "high", "xhigh"];
const usableModel = (providerId: string, model: string, extra: Partial<UsableModel> = {}): UsableModel =>
  ({ providerId, model, efforts, defaultEffort: "low", ...extra });
const claude = usableModel("claude-code", "claude-opus-5-6");
const codex = usableModel("codex", "gpt-6.3-astra");
const hydrogen = usableModel("antigravity-pool", "gemini-4-hydrogen");
const open = DEFAULT_ORCHESTRATOR_SETTINGS.roleModels;
const CODER_AND_READERS = ["code-worker", "frontend-worker", "fixer", "code-critic", "spec-critic", "security-critic", "visual-critic"] as const;
const PLANNING_AND_TEXTS = [...ROLE_GROUPS.talk, ...ROLE_GROUPS.texts, "plan-critic"] as const;

describe("models for the open roles", () => {
  it("gives whoever writes and reads code a usual amount of thought, and whoever plans, talks or writes texts a high one", () => {
    const filled = modelsForOpenRoles(open, [claude, codex]);
    for (const role of CODER_AND_READERS) {
      expect([role, effortsWanted(role), filled[role]?.reasoningLevel]).toEqual([role, ["medium"], "medium"]);
    }
    for (const role of PLANNING_AND_TEXTS) {
      expect([role, effortsWanted(role), filled[role]?.reasoningLevel]).toEqual([role, ["high"], "high"]);
    }
    expect(effortsWanted("fixer-strong")).toEqual(["xhigh", "high"]);
  });

  it("takes the default of a model that knows no medium effort", () => {
    const filled = modelsForOpenRoles(open, [{ ...claude, efforts: ["low", "high"] }, { ...codex, efforts: [] }]);
    expect([filled["code-worker"]?.reasoningLevel, filled.fixer?.reasoningLevel, filled["code-critic"]?.reasoningLevel]).toEqual(["low", "low", "low"]);
  });

  it("leaves what the owner chose as it is", () => {
    const mine = { providerId: "codex", model: "gpt-6-sol", reasoningLevel: "xhigh" };
    const filled = modelsForOpenRoles({ ...open, "code-worker": mine, "code-critic": mine, "fixer-strong": mine }, [claude, codex]);
    for (const role of ["code-worker", "code-critic", "fixer-strong"]) expect(filled).not.toHaveProperty(role);
  });

  it.each(["gemini-4-flash", "gpt-6-mini", "claude-haiku-5-5", "gemini-4-hydrogen", "gemini-4-carbon", "grok-code-fast"])(
    "lets the quick model %s write, though another one is listed before it", (model) => {
      const quick = usableModel("pi", model);
      const filled = modelsForOpenRoles(open, [usableModel("devin", "swe-2-high"), quick]);
      expect([filled["code-worker"]?.model, filled["frontend-worker"]?.model, filled.fixer?.model]).toEqual([model, model, model]);
    },
  );

  it("sends the stronger repair and the reading to the strong model of the second company, not to another quick one", () => {
    const filled = modelsForOpenRoles(open, [hydrogen, usableModel("claude-code", "claude-haiku-5-5"), codex]);
    expect(filled["code-worker"]).toMatchObject({ model: hydrogen.model, reasoningLevel: "medium" });
    expect(filled["fixer-strong"]).toEqual({ providerId: "codex", model: codex.model, reasoningLevel: "xhigh" });
    expect(filled["code-critic"]).toEqual({ providerId: "codex", model: codex.model, reasoningLevel: "medium" });
  });

  it.each([
    ["knows xhigh", efforts, "xhigh"],
    ["knows high at most", ["medium", "high"], "high"],
  ])("with one company keeps the stronger repair on the writing model, which %s", (_name, known, effort) => {
    const filled = modelsForOpenRoles(open, [{ ...claude, efforts: known }]);
    expect(filled["fixer-strong"]).toEqual({ ...filled["code-worker"]!, reasoningLevel: effort });
  });

  it.each([
    ["two companies", ["claude-code", "codex"], { providerId: "codex", model: codex.model, reasoningLevel: "xhigh" }],
    ["one company", ["claude-code"], { providerId: "claude-code", model: claude.model, reasoningLevel: "xhigh" }],
  ])("asks BB and binds the stronger repair with %s signed in", async (_name, ready, strong) => {
    const listed: Record<string, UsableModel> = { "claude-code": claude, codex };
    const choice = createModelChoiceService({
      catalog: { listReadyProviders: async () => ready, readRecommendedModel: async (providerId) => listed[providerId] ?? null },
    });
    const filled = await choice.fillOpenRoles(open, null);
    expect(filled["code-worker"]).toEqual({ providerId: "claude-code", model: claude.model, reasoningLevel: "medium" });
    expect(filled["fixer-strong"]).toEqual(strong);
  });

  it("lets the writer's company read what the second company repaired", () => {
    const filled = { ...open, ...modelsForOpenRoles(open, [claude, codex]) };
    const critic = modelOfRole("code-critic", filled) as RoleModel;
    const judges = JUDGING_ROLES.flatMap((role) => modelOfRole(role, filled) ?? []);
    expect(independentReader(critic, judges, ["anthropic"])).toBe(critic);
    expect(independentReader(critic, judges, ["openai"])).toMatchObject({ providerId: "claude-code", model: claude.model });
  });
});

const task = (nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask =>
  ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [], ...extra });
const MODELS = { ...open, ...modelsForOpenRoles(open, [claude, codex]) };
const WRITER = { providerId: "claude-code", model: claude.model };

interface Start { modelRole: string; threadId: string; prompt: string; model: string; providerId: string }

interface Options {
  tasks?: HandoffWaveTask[];
  pipeline?: Partial<HandoffPipelineRecord>;
  /** What the checks say, one after the other; green once these are used up. */
  checks?: boolean[];
  /** What BB answers when a chat is given another message. */
  takes?: boolean;
  chatState?: "running" | "idle";
  graceMs?: number;
}

/** A run whose coders are at work, each in a chat of its own. */
function setUp(options: Options = {}) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  let now = 1_700_000_000_000;
  const repo = createHandoffSqliteRepo({
    storage: { database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); } },
  } as unknown as BbPluginApi, { nowFn: () => (now += 1) });
  repo.migrate();
  const starts: Start[] = [];
  const checks = [...(options.checks ?? [])];
  const continueThread = vi.fn(async (_task: { threadId: string; text: string }) => options.takes ?? true);
  const debug = vi.fn();
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    logger: { scope: "Test", level: "debug", debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    executionPoolService: {
      spawnRoleThread: async ({ role, modelRole, prompt, providerId, model }) => {
        const bound = modelOfRole(String(modelRole), MODELS)!;
        const start = {
          modelRole: String(modelRole), threadId: "thr-new-" + String(starts.length + 1), prompt,
          providerId: providerId ?? bound.providerId, model: model ?? bound.model,
        };
        starts.push(start);
        return { ok: true, role, threadId: start.threadId, providerId: start.providerId, model: start.model, reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      },
    },
    coreBridgeService: {
      notifyThread: async () => ({ delivered: true }), publishRealtime: () => undefined, continueThread,
      inspectThreadCompletion: async ({ threadId }: { threadId: string }) =>
        ({ threadId, state: options.chatState ?? "idle", output: null, error: null, lastActivityAt: null }),
    } as never,
    resolveRoleModel: async (role) => modelOfRole(role, MODELS),
    runStage0Check: async () => ({ ok: checks.shift() ?? true, summary: "the checks of the run" }),
    nowFn: () => (now += 1),
    ...(options.graceMs === undefined ? {} : { missingStatusGraceMs: options.graceMs }),
  });
  const tasks = options.tasks ?? [task("K1"), task("K2")];
  const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj-invented", environmentId: "env", workspaceRoot: "/copy", hostId: "host-invented",
    parentThreadId: "thr-owner", routeKind: "feature", workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only",
    maxFixRounds: 4, coderFixAttempts: 1, fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: tasks, error: null,
    createdAt: 1, updatedAt: 1, completedAt: null, routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] },
    ...options.pipeline,
  });
  const { pipelineId } = repo.createPipeline(input);
  for (const { nodeId } of tasks) {
    repo.insertStageThreadSync({
      pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:" + nodeId, threadId: "thr-" + nodeId, role: "code-worker", modelRole: "code-worker",
      ...WRITER, waveIndex: 0, nodeId,
    });
  }

  const records = () => repo.listStageThreads(pipelineId);
  const submit = (threadId: string, form: object = {}) => {
    expect(driver.submitStageResult(threadId, complete(repo, threadId, { status: "pass", summary: "Done.", ...form }))).toMatchObject({ ok: true });
  };
  const idle = (threadId: string, lastAssistantText = "Done.") => driver.handleThreadIdle({ threadId, lastAssistantText });
  const handIn = async (threadId: string, form: object = {}) => {
    submit(threadId, form);
    await idle(threadId);
  };
  const running = (stage: string) => records().filter((record) => record.stage === stage && record.status === "running");
  return {
    starts, continueThread, debug, submit, idle, handIn, records, running, driver,
    pipeline: () => repo.getPipelineById(pipelineId)!,
    row: (stageKey: string) => records().find((record) => record.stageKey === stageKey),
    /** All coders report that they are done. */
    async written() {
      for (const { nodeId } of tasks) await handIn("thr-" + nodeId);
    },
    /** The reviewer at work finds these; nothing when the list is empty. */
    async reviewed(found: Array<[task: string, problem: string]>) {
      const { threadId } = running("review_fanout")[0]!;
      await handIn(threadId, {
        status: found.length === 0 ? "pass" : "fail",
        findings: found.map(([about, problem]) => ({ problem, scenario: "a file is saved", effect: "ordinary_use", task: about })),
      });
    },
    rolesStarted: () => starts.map(({ modelRole }) => modelRole),
  };
}

/** The one repair went to this chat as its next message, and nobody new was started for it. */
function expectWarmRepair(env: ReturnType<typeof setUp>, stageKey: string, threadId: string): void {
  expect(env.continueThread).toHaveBeenCalledOnce();
  expect(env.continueThread.mock.calls[0]![0]).toMatchObject({ threadId, text: expect.stringContaining("You wrote this earlier in this chat") as string });
  expect(env.row(stageKey)).toMatchObject({ stage: "fixer", threadId, status: "running", modelRole: "code-worker", ...WRITER });
  expect(env.rolesStarted()).not.toContain("code-worker");
}

describe("the first repair goes to the warm chat of the author", () => {
  it("of a run with one card", async () => {
    const env = setUp({ tasks: [task("K1")] });
    await env.written();
    await env.reviewed([["K1", "src/K1.ts:4 loses a line"]]);
    expectWarmRepair(env, "fixer:r1", "thr-K1");
    expect(env.row("fixer:r1")!.nodeId).toBeNull();
  });

  it("of a run that is one task for the whole request", async () => {
    const env = setUp({ tasks: [task("main", { ownsPaths: [] })], pipeline: { routeKind: "fix" } });
    await env.written();
    await env.reviewed([[WHOLE_CHANGE, "src/a.ts:4 loses a line"]]);
    expectWarmRepair(env, "fixer:r1", "thr-main");
    expect(env.row("fixer:r1")!.nodeId).toBeNull();
  });

  it("after the checks failed, before anybody read the change", async () => {
    const env = setUp({ tasks: [task("K1")], checks: [false] });
    await env.written();
    expect(env.starts).toEqual([]);
    expectWarmRepair(env, "fixer:r1", "thr-K1");
    await env.handIn("thr-K1");
    expect(env.rolesStarted()).toEqual(["code-critic"]);
  });

  it("of one card among two", async () => {
    const env = setUp();
    await env.written();
    await env.reviewed([["K1", "src/K1.ts:4 loses a line"]]);
    expectWarmRepair(env, "fixer:r1:card:K1", "thr-K1");
  });

  it("of two cards that one agent repairs: whoever of them finished last", async () => {
    const env = setUp({ tasks: [task("K1"), task("K2", { ownsPaths: ["src/K1.ts"] })] });
    await env.written();
    await env.reviewed([["K1", "src/K1.ts:4 loses a line"], ["K2", "src/K1.ts:9 shows a wrong sum"]]);
    expectWarmRepair(env, "fixer:r1:card:K1+K2", "thr-K2");
    expect(env.continueThread.mock.calls[0]![0].text).toContain("loses a line");
    expect(env.continueThread.mock.calls[0]![0].text).toContain("shows a wrong sum");
  });

  it("and to a new chat when BB does not take the message", async () => {
    const env = setUp({ takes: false });
    await env.written();
    await env.reviewed([["K1", "src/K1.ts:4 loses a line"]]);
    expect(env.continueThread).toHaveBeenCalledOnce();
    expect(env.rolesStarted()).toEqual(["code-critic", "code-worker"]);
    expect(env.row("fixer:r1:card:K1")!.threadId).toBe(env.starts.at(-1)!.threadId);
    expect(env.starts.at(-1)!.prompt).toContain("loses a line");
    expect(env.starts.at(-1)!.prompt).not.toContain("You wrote this earlier");
    // The chat of the coder is its own work again.
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ threadId: "thr-K1", status: "completed" });
  });

  it("but the second one to a new chat of the second company, which the writer's company then reads", async () => {
    const env = setUp({ tasks: [task("K1")] });
    await env.written();
    expect(env.starts.at(-1)).toMatchObject({ modelRole: "code-critic", providerId: "codex" });
    await env.reviewed([["K1", "src/K1.ts:4 loses a line"]]);
    await env.handIn("thr-K1");
    expect(env.starts.at(-1)).toMatchObject({ modelRole: "code-critic", providerId: "codex" });
    await env.reviewed([["K1", "src/K1.ts:4 still loses a line"]]);

    expect(env.continueThread).toHaveBeenCalledOnce();
    const strong = env.starts.at(-1)!;
    expect(strong).toMatchObject({ modelRole: "fixer-strong", providerId: "codex", model: codex.model });
    expect(strong.prompt).not.toContain("You wrote this earlier");
    expect(env.row("fixer:r2")!.threadId).toBe(strong.threadId);

    await env.handIn(strong.threadId);
    expect(env.starts.at(-1)).toMatchObject({ modelRole: "code-critic", providerId: "claude-code", model: claude.model });
    await env.reviewed([]);
    expect(env.pipeline().status).toBe("completed");
  });
});

/** The first coder ends its turn without a form and without the lines that stand in for one. */
const SILENT = "I have changed the file.";
const nudges = (env: ReturnType<typeof setUp>) =>
  env.continueThread.mock.calls.filter(([sent]) => sent.text.includes("ended without calling graph_orchestrator_submit_result"));

describe("an agent that ended without its form", () => {
  it("is not reminded when the form arrives within five seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const env = setUp({ tasks: [task("K1")] });
    const ended = env.idle("thr-K1", SILENT);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(env.row("wave_exec:w0:K1")!.status).toBe("running");
    env.submit("thr-K1");
    await vi.advanceTimersByTimeAsync(1);
    await ended;
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ status: "completed", verdict: "pass" });
    expect(env.continueThread).not.toHaveBeenCalled();
  });

  it("is reminded once after five seconds, and its form then counts without a repair or a stalled neighbour", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const env = setUp();
    const ended = env.idle("thr-K1", SILENT);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(env.continueThread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await ended;
    expect(nudges(env)).toHaveLength(1);
    expect(nudges(env)[0]![0]).toMatchObject({ threadId: "thr-K1" });
    expect(env.row("wave_exec:w0:K1")!.status).toBe("running");

    await env.handIn("thr-K2");
    expect(env.row("wave_exec:w0:K2")!.status).toBe("completed");
    await env.handIn("thr-K1");
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ status: "completed", verdict: "pass" });
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", fixRound: 0 });
    expect(env.rolesStarted()).toEqual(["code-critic"]);
    expect(env.continueThread).toHaveBeenCalledOnce();
  });

  it("is left alone when an old end of its chat arrives while it answers the reminder", async () => {
    const env = setUp({ tasks: [task("K1")], graceMs: 0, chatState: "running" });
    await env.idle("thr-K1", SILENT);
    await env.idle("thr-K1", SILENT);
    expect(env.row("wave_exec:w0:K1")!.status).toBe("running");
    expect(nudges(env)).toHaveLength(1);
  });

  it("is taken at its word when it ends again without the form", async () => {
    const env = setUp({ tasks: [task("K1")], graceMs: 0 });
    await env.idle("thr-K1", SILENT);
    expect(env.row("wave_exec:w0:K1")!.status).toBe("running");
    await env.idle("thr-K1", SILENT);
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ status: "completed", verdict: "blocked", blockers: [MISSING_STATUS_BLOCKER] });
    expect(nudges(env)).toHaveLength(1);
  });

  it("is taken at its word at once when its chat does not take the reminder", async () => {
    const env = setUp({ tasks: [task("K1")], graceMs: 0, takes: false });
    await env.idle("thr-K1", SILENT);
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ status: "completed", verdict: "blocked", blockers: [MISSING_STATUS_BLOCKER] });
    expect(nudges(env)).toHaveLength(1);
  });

  it("can still answer in plain text lines when its provider has no submit tool", async () => {
    const env = setUp({ tasks: [task("K1")], graceMs: 0 });
    await env.idle("thr-K1", SILENT);
    expect(nudges(env)).toHaveLength(1);
    const nudgeText = nudges(env)[0]![0].text;
    expect(nudgeText).toContain("HANDOFF_STATUS:");
    expect(nudgeText).toContain("HANDOFF_SUMMARY:");
    expect(nudgeText).toContain("HANDOFF_BLOCKERS:");

    await env.idle("thr-K1", "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: Implemented K1.\nHANDOFF_BLOCKERS: []");
    expect(env.row("wave_exec:w0:K1")).toMatchObject({ status: "completed", verdict: "pass", blockers: [] });
    expect(env.pipeline().stage).toBe("review_fanout");
    expect(env.debug).toHaveBeenCalledWith(
      "promptBudget",
      expect.stringContaining("[HandoffPrompts.build]"),
      expect.objectContaining({
        stage: "review_fanout",
        total: expect.any(Number) as number,
        roleBoundary: expect.any(Number) as number,
        handoffContext: expect.any(Number) as number,
        stageMission: expect.any(Number) as number,
      }),
    );
  });

  it("names the text fallback lines directly when submit_result arrives for an unknown thread", () => {
    const env = setUp({ tasks: [task("K1")] });
    const answer = env.driver.submitStageResult("thr-not-registered-yet", { status: "pass", summary: "Done." });
    expect(answer.ok).toBe(false);
    expect(answer.message).toContain("HANDOFF_STATUS:");
    expect(answer.message).toContain("HANDOFF_SUMMARY:");
    expect(answer.message).toContain("HANDOFF_BLOCKERS:");
  });
});
