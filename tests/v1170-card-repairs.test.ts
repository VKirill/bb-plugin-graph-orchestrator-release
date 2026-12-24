import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { cardRepairKey, cardsOfRepair } from "@/src/contracts/stage-keys";
import {
  handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { WHOLE_CHANGE } from "@/src/contracts/stage-result-schemas";
import { computeFindingId } from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const OWN = {
  mode: "own" as const, sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/copies/run", branchName: "feat/run",
  baseCommit: "a".repeat(40),
};

function task(nodeId: string, extra: Partial<HandoffWaveTask> = {}): HandoffWaveTask {
  return {
    nodeId, title: "Result " + nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [],
    doneWhen: [nodeId + ".1 It works"], ...extra,
  };
}
const cards = (...ids: string[]) => ids.map((id) => task(id));

function run(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-cards", runId: "run-cards", projectId: "proj-invented", environmentId: null, workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: "thr-owner", routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 1,
    fixerEscalationAttempts: 1, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: cards("K1", "K2", "K3"), error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["spec-critic", "code-critic"], riskZones: [] },
    runWorkspace: OWN, ...overrides,
  });
}

interface Start { key: string; stage: string; model: string; threadId: string; threadKey: string; prompt: string }
type Finding = [task: string, problem: string, number?: string];

/** A run whose cards are written and whose two reviewers read the change. */
function setUp(overrides: Partial<HandoffPipelineRecord> = {}, accepted: () => ReadonlySet<string> = () => new Set()) {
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
  } as unknown as BbPluginApi, { nowFn: () => (now += 1) });
  repo.migrate();
  const starts: Start[] = [];
  const known = new Map<string, string>();
  let checks = 0;
  const notices: string[] = [];
  let startsLeft = Number.POSITIVE_INFINITY;
  const newDriver = () => createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: async ({ role, modelRole, threadKey, title, prompt, stage }) => {
        if (startsLeft <= 0) throw new Error("the server is stopping");
        startsLeft -= 1;
        // BB answers a key it knows with the chat it has.
        const old = known.get(String(threadKey));
        const threadId = old ?? "thr-" + String(starts.length + 1);
        if (old === undefined) {
          known.set(String(threadKey), threadId);
          starts.push({ key: title ?? "", stage: String(stage), model: String(modelRole), threadId, threadKey: String(threadKey), prompt });
        }
        return { ok: true, role, threadId, reused: old !== undefined, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      },
    },
    coreBridgeService: { notifyThread: async (notice: object) => {
      notices.push(JSON.stringify(notice));
      return { delivered: true, via: "vk-system-notice" };
    }, publishRealtime: () => undefined } as never,
    autonomyLedgerRepo: { listAcceptedFindings: () => [...accepted()].map((findingId, index) => ({ number: "A" + String(index + 1), findingId, text: "" })), recordRunOutcome: () => undefined, getTrackRecord: () => null, recordFrictionEntries: () => undefined } as never,
    runStage0Check: async () => {
      checks += 1;
      return { ok: true, summary: "green" };
    },
    nowFn: () => (now += 1),
  });
  let driver = newDriver();
  const { reviewChange: _change, setAside: _aside, ...input } = run(overrides);
  const { pipelineId } = repo.createPipeline(input);
  const add = (stage: "wave_exec" | "review_fanout", stageKey: string, modelRole: string, nodeId: string | null): void => {
    const threadId = "thr-" + stageKey;
    repo.insertStageThreadSync({
      pipelineId, stage, stageKey, threadId, role: "critic", modelRole, providerId: null, model: null,
      waveIndex: nodeId === null ? null : 0, nodeId,
    });
    if (nodeId !== null) repo.completeStageThread({ threadId, status: "completed", verdict: "pass", summary: "done", blockers: [], error: null });
  };
  for (const { nodeId } of input.waveTasks) add("wave_exec", "wave_exec:w0:" + nodeId, "code-worker", nodeId);
  for (const kind of ["spec-critic", "code-critic"]) add("review_fanout", "review_fanout:r0:" + kind, kind, null);

  const records = () => repo.listStageThreads(pipelineId);
  const running = (stage: string) => records().filter((record) => record.stage === stage && record.status === "running");
  const handIn = async (threadId: string, form: object): Promise<void> => {
    expect(driver.submitStageResult(threadId, complete(repo, threadId, { summary: "Done.", ...form }))).toMatchObject({ ok: true });
    await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
  };
  /** The one agent at work on exactly these cards. */
  const repairOf = (ids: string) => running("fixer").find(({ stageKey }) => cardsOfRepair(stageKey)?.nodeIds.join("+") === ids)!;
  return {
    repo, starts, records, handIn, repairOf, notices,
    driver: () => driver,
    pipeline: () => repo.getPipelineById(pipelineId)!,
    checks: () => checks,
    /** The cards every working repair is about; "whole" for one agent for everything. */
    repairs: () => running("fixer").map(({ stageKey }) => cardsOfRepair(stageKey)?.nodeIds.join("+") ?? "whole"),
    promptOf: (threadId: string) => starts.find((start) => start.threadId === threadId)!.prompt,
    /** Both reviewers of the round answer; the spec reviewer last. */
    async reviewed(code: Finding[], spec: Finding[] = []) {
      for (const [kind, found] of [["code-critic", code], ["spec-critic", spec]] as const) {
        const { threadId } = running("review_fanout").find(({ modelRole }) => modelRole === kind)!;
        await handIn(threadId, {
          status: found.length === 0 ? "pass" : "fail",
          findings: found.map(([about, problem, number]) => ({
            problem, scenario: "somebody uses it", effect: "ordinary_use", task: about, ...(number === undefined ? {} : { number }),
          })),
        });
      }
    },
    repaired: async (ids: string) => handIn(repairOf(ids).threadId, { status: "pass", prevention: { stage: "structure", how: "The type forbids it." } }),
    /** The server stops after it has started so many more agents. */
    stopAfter: (count: number) => { startsLeft = count; },
    restart: () => { startsLeft = Number.POSITIVE_INFINITY; driver = newDriver(); },
    wait: (ms: number) => { now += ms; },
  };
}

describe("findings of several cards", () => {
  it("are repaired side by side, each agent with its own, and checked once when all are done", async () => {
    const env = setUp();
    await env.reviewed([["K1", "src/K1.ts:1 loses a line"], ["K2", "src/K2.ts:2 shows a wrong sum"]], [["K1", "src/K1.ts:9 ignores the limit"]]);

    expect(env.pipeline()).toMatchObject({ stage: "fixer", fixRound: 1 });
    expect(env.repairs()).toEqual(["K1", "K2"]);
    const first = env.promptOf(env.repairOf("K1").threadId);
    const second = env.promptOf(env.repairOf("K2").threadId);
    expect(first).toContain("loses a line");
    expect(first).toContain("ignores the limit");
    expect(first).not.toContain("wrong sum");
    expect(second).toContain("wrong sum");
    expect(second).not.toContain("loses a line");
    expect(second).not.toContain("ignores the limit");
    // Each knows whose files are not its own.
    expect(first).toMatch(/not yours:\n- K2 /);
    expect(second).toMatch(/not yours:\n- K1 /);

    await env.repaired("K1");
    expect([env.pipeline().stage, env.checks()]).toEqual(["fixer", 0]);
    await env.repaired("K2");
    expect(env.checks()).toBe(1);
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", fixRound: 1 });
    await env.reviewed([]);
    expect(env.pipeline().status).toBe("completed");
  });

  it.each([
    ["the cards own the same file", [task("K1", { ownsPaths: ["src/all.ts"] }), task("K2", { ownsPaths: ["src/all.ts"] }), task("K3")]],
    ["one owns a file in the folder of the other", [task("K1", { ownsPaths: ["src/a/**"] }), task("K2", { ownsPaths: ["src/a/b.ts"] }), task("K3")]],
    ["one may touch everything", [task("K1", { ownsPaths: ["src/K1.ts", "**/*.md"] }), task("K2"), task("K3", { ownsPaths: ["lib/x.ts"] })]],
  ])("go to one agent when %s", async (_name, waveTasks) => {
    const env = setUp({ waveTasks });
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    expect(env.repairs()).toEqual(["K1+K2"]);
    const prompt = env.promptOf(env.repairOf("K1+K2").threadId);
    expect(prompt).toContain("one — somebody");
    expect(prompt).toContain("two — somebody");
  });

  it("go to one agent when two cards share a finding, and the third is repaired beside it", async () => {
    const env = setUp();
    await env.reviewed([["K1", "the same defect"], ["K3", "three"]], [["K2", "the same defect"]]);
    expect(env.repairs()).toEqual(["K1+K2", "K3"]);
    expect(env.promptOf(env.repairOf("K3").threadId)).not.toContain("the same defect");
  });

  it("join by way of a third card, in whatever order they come", async () => {
    const env = setUp({ waveTasks: [task("K1"), task("K2"), task("K3", { ownsPaths: ["src/K1.ts", "src/K2.ts"] }), task("K4")] });
    await env.reviewed([["K2", "two"], ["K4", "four"], ["K1", "one"], ["K3", "three"]]);
    expect(env.repairs().sort()).toEqual(["K1+K2+K3", "K4"]);
  });

  it("go to one agent for everything as soon as one of them is about the whole change", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"], [WHOLE_CHANGE, "the parts do not fit"]]);
    expect(env.repairs()).toEqual(["whole"]);
    const prompt = env.starts.at(-1)!.prompt;
    for (const text of ["one — somebody", "two — somebody", "the parts do not fit"]) expect(prompt).toContain(text);
  });

  it("two reviewers with the same number mean two findings and two agents", async () => {
    const env = setUp({ coderFixAttempts: 2, fixerEscalationAttempts: 2 });
    await env.reviewed([["K1", "one"]], [["K1", "another"]]);
    await env.repaired("K1");
    await env.reviewed([["K1", "one is still there", "F1"]], [["K2", "two came with it", "F1"]]);
    expect(env.repairs().sort()).toEqual(["K1", "K2"]);
    expect(env.promptOf(env.repairOf("K1").threadId)).not.toContain("two came with it");
    expect(env.promptOf(env.repairOf("K2").threadId)).not.toContain("one is still there");
  });

  it("start nobody for what the owner accepted", async () => {
    const env = setUp({}, () => new Set([computeFindingId("two — somebody uses it")]));
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    expect(env.repairs()).toEqual(["K1"]);
  });
});

describe("more cards than free places", () => {
  const many = { maxParallelWorkers: 2, waveTasks: cards("K1", "K2", "K3", "K4") };
  const all: Finding[] = [["K1", "one"], ["K2", "two"], ["K3", "three"], ["K4", "four"]];
  const started = (env: ReturnType<typeof setUp>) =>
    env.records().flatMap(({ stageKey }) => cardsOfRepair(stageKey)?.nodeIds ?? []).sort();

  it("lose none: the next starts when a place gets free, and the checks wait for the last", async () => {
    const env = setUp(many);
    await env.reviewed(all);
    expect(env.repairs()).toEqual(["K1", "K2"]);
    await env.repaired("K2");
    expect(env.repairs()).toEqual(["K1", "K3"]);
    await env.repaired("K1");
    expect(env.repairs()).toEqual(["K3", "K4"]);
    await env.repaired("K3");
    expect(env.checks()).toBe(0);
    await env.repaired("K4");
    expect(env.checks()).toBe(1);
    expect(started(env)).toEqual(["K1", "K2", "K3", "K4"]);
  });

  it.each([0, 1, 2])("lose none and start none twice when the server stops after %i of three starts", async (count) => {
    const env = setUp({ ...many, maxParallelWorkers: 3 });
    env.stopAfter(count);
    await env.reviewed(all).catch(() => undefined);
    expect(env.repairs()).toHaveLength(count);
    env.restart();
    await env.driver().reconcileRunningPipelines();
    expect(env.repairs().sort()).toEqual(["K1", "K2", "K3"]);
    await env.driver().reconcileRunningPipelines();
    await env.repaired("K1");
    expect(env.repairs().sort()).toEqual(["K2", "K3", "K4"]);
    for (const id of ["K2", "K3", "K4"]) await env.repaired(id);
    expect(started(env)).toEqual(["K1", "K2", "K3", "K4"]);
    expect(env.starts.filter(({ stage }) => stage === "fixer")).toHaveLength(4);
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", fixRound: 1 });
  });

  it("are divided again when the server stopped before any start was written down", async () => {
    const env = setUp(many);
    env.stopAfter(0);
    await env.reviewed(all).catch(() => undefined);
    env.repo.clearPendingSpawn(env.pipeline().pipelineId);
    env.restart();
    await env.driver().reconcileRunningPipelines();
    expect(env.pipeline()).toMatchObject({ stage: "fixer", fixRound: 1 });
    expect(env.repairs()).toEqual(["K1", "K2"]);
    expect(env.promptOf(env.repairOf("K2").threadId)).not.toContain("one — somebody");
  });

  it("start when the server stopped between the end of one repair and the start of the next", async () => {
    const env = setUp({ ...many, maxParallelWorkers: 1, waveTasks: cards("K1", "K2") });
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    env.repo.completeStageThread({ threadId: env.repairOf("K1").threadId, status: "completed", verdict: "pass", summary: "done", blockers: [], error: null });
    env.restart();
    await env.driver().reconcileRunningPipelines();
    expect(env.repairs()).toEqual(["K2"]);
    expect(env.checks()).toBe(0);
  });

  it("start nobody for a card whose finding the owner accepted while it waited", async () => {
    const accepted = new Set<string>();
    const env = setUp({ ...many, waveTasks: cards("K1", "K2", "K3") }, () => accepted);
    await env.reviewed([["K1", "one"], ["K2", "two"], ["K3", "three"]]);
    accepted.add(computeFindingId("three — somebody uses it"));
    await env.repaired("K1");
    expect(env.repairs()).toEqual(["K2"]);
    await env.repaired("K2");
    expect(env.checks()).toBe(1);
  });

  it("wait while the run is paused and go on after it", async () => {
    const env = setUp(many);
    await env.reviewed(all);
    await env.driver().pauseOrResume({ runId: "run-cards", action: "pause" });
    await env.repaired("K1");
    await env.repaired("K2");
    expect(env.repairs()).toEqual([]);
    await env.driver().pauseOrResume({ runId: "run-cards", action: "resume" });
    expect(env.repairs()).toEqual(["K3", "K4"]);
  });
});

describe("a repair that breaks off", () => {
  it("is started again with the same findings, and its neighbour goes on", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    const { threadId } = env.repairOf("K1");
    await env.driver().handleThreadFailed({ threadId, error: "the model stopped" });
    expect(env.repairs().sort()).toEqual(["K1", "K2"]);
    const again = env.repairOf("K1");
    expect(again.threadId).not.toBe(threadId);
    expect(env.promptOf(again.threadId)).toContain("one — somebody");
    expect(env.promptOf(again.threadId)).not.toContain("two — somebody");
    expect(env.promptOf(again.threadId)).toContain("The previous attempt broke off: the model stopped");
    await env.repaired("K2");
    expect(env.checks()).toBe(0);
    await env.repaired("K1");
    expect(env.checks()).toBe(1);
  });

  it("does not hold up the others for ever, and keeps its place in the queue", async () => {
    const env = setUp({ maxParallelWorkers: 1, waveTasks: cards("K1", "K2") });
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    for (let tries = 0; tries < 3; tries += 1) {
      expect(env.repairs()).toEqual(["K1"]);
      await env.driver().handleThreadFailed({ threadId: env.repairOf("K1").threadId, error: "the model stopped" });
    }
    expect(env.repairs()).toEqual(["K2"]);
    await env.repaired("K2");
    expect(env.checks()).toBe(1);
  });

  it("counts once, however often it was started", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"]]);
    await env.driver().handleThreadFailed({ threadId: env.repairOf("K1").threadId, error: "the model stopped" });
    await env.repaired("K1");
    await env.reviewed([["K1", "one is still there", "F1"]]);
    expect(env.repairs()).toEqual(["K1"]);
    expect(env.pipeline().setAside ?? []).toEqual([]);
  });

  it("comes back with its own findings after the machine was away", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    await env.driver().handleThreadFailed({ threadId: env.repairOf("K1").threadId, error: "Host daemon disconnected" });
    env.wait(20 * 60_000);
    await env.driver().reconcileRunningPipelines();
    expect(env.repairs().sort()).toEqual(["K1", "K2"]);
    const prompt = env.promptOf(env.repairOf("K1").threadId);
    expect(prompt).toContain("one — somebody");
    expect(prompt).not.toContain("two — somebody");
  });
});

it("loses no card when the machine goes away under several repairs at once", async () => {
  const env = setUp({ maxParallelWorkers: 2, waveTasks: cards("K1", "K2", "K3") });
  await env.reviewed([["K1", "one"], ["K2", "two"], ["K3", "three"]]);
  for (const id of ["K1", "K2"]) {
    await env.driver().handleThreadFailed({ threadId: env.repairOf(id).threadId, error: "Host daemon disconnected" });
  }
  env.wait(20 * 60_000);
  await env.driver().reconcileRunningPipelines();
  expect(env.repairs().sort()).toEqual(["K1", "K2"]);
  await env.repaired("K1");
  expect(env.repairs().sort()).toEqual(["K2", "K3"]);
  await env.repaired("K2");
  await env.repaired("K3");
  expect(env.checks()).toBe(1);
});

describe("a card without repairs left", () => {
  /** Nobody else is started, no file leaves the run, and the owner is told what is still open. */
  function expectLeftToTheOwner(env: ReturnType<typeof setUp>): void {
    expect(env.repairs()).toEqual([]);
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", humanStopReason: "no_progress", ownerNeed: null });
    expect(env.notices.at(-1)).toContain("one is still there");
    expect(env.pipeline().setAside ?? []).toEqual([]);
    expect(env.pipeline().waveTasks.map(({ nodeId }) => nodeId)).toEqual(["K1", "K2", "K3"]);
    expect(env.starts.map(({ stage }) => stage)).not.toContain("merge_judge");
  }

  /** K1 was repaired twice, K2 has its first finding now. */
  async function k1UsedUp(overrides: Partial<HandoffPipelineRecord> = {}) {
    const env = setUp(overrides);
    await env.reviewed([["K1", "one"]]);
    await env.repaired("K1");
    await env.reviewed([["K1", "one is still there", "F1"]]);
    await env.repaired("K1");
    return env;
  }

  it("waits for the others, gets one fresh look and then the owner, and stays in the run", async () => {
    const env = await k1UsedUp();
    await env.reviewed([["K1", "one is still there", "F1"], ["K2", "two"]]);
    expect(env.repairs()).toEqual(["K2"]);
    expect(env.promptOf(env.repairOf("K2").threadId)).not.toContain("one is still there");
    expect(env.pipeline().setAside ?? []).toEqual([]);
    await env.repaired("K2");
    await env.reviewed([["K1", "one is still there", "F1"]]);
    expect([env.pipeline().stage, env.starts.at(-1)!.model]).toEqual(["recovery_architect", "spec-architect"]);
    await env.handIn(env.starts.at(-1)!.threadId, { status: "pass", prevention: { stage: "structure", how: "The type forbids it." } });
    await env.reviewed([["K1", "one is still there", "F1"]]);
    expectLeftToTheOwner(env);
  });

  it("does not use up the repairs of the others", async () => {
    const env = await k1UsedUp();
    await env.reviewed([["K1", "one is still there", "F1"], ["K2", "two"]]);
    const first = env.starts.at(-1)!.model;
    await env.repaired("K2");
    await env.reviewed([["K1", "one is still there", "F1"], ["K2", "two is still there"]]);
    expect(env.repairs()).toEqual(["K2"]);
    // The second repair of the same card goes to a stronger model, not the first one of another card.
    expect([first, env.starts.at(-1)!.model]).toEqual(["code-worker", "fixer-strong"]);
    await env.repaired("K2");
    await env.reviewed([["K1", "one is still there", "F1"], ["K2", "two is still there"]]);
    // The rounds of the run are spent too, so nobody has another look.
    expectLeftToTheOwner(env);
    expect(env.notices.at(-1)).toContain("two is still there");
  });

  it("gets one fresh look and then the owner also in the owner's folder", async () => {
    const env = await k1UsedUp({ runWorkspace: { mode: "shared", sourcePath: "/work/project" } as never });
    await env.reviewed([["K1", "one is still there", "F1"]]);
    expect(env.pipeline().stage).toBe("recovery_architect");
    await env.handIn(env.starts.at(-1)!.threadId, { status: "pass", prevention: { stage: "structure", how: "The type forbids it." } });
    await env.reviewed([["K1", "one is still there", "F1"]]);
    expectLeftToTheOwner(env);
  });

  it("is not started when a place gets free", async () => {
    const env = await k1UsedUp({ maxParallelWorkers: 1 });
    await env.reviewed([["K1", "one is still there", "F1"], ["K2", "two"], ["K3", "three"]]);
    expect(env.repairs()).toEqual(["K2"]);
    await env.repaired("K2");
    expect(env.repairs()).toEqual(["K3"]);
    await env.repaired("K3");
    expect(env.repairs()).toEqual([]);
    expect(env.pipeline().stage).toBe("review_fanout");
  });

  it("had one of them in a repair of the whole change", async () => {
    const env = setUp();
    await env.reviewed([[WHOLE_CHANGE, "the parts do not fit"]]);
    await env.handIn(env.starts.at(-1)!.threadId, { status: "pass", prevention: { stage: "structure", how: "The type forbids it." } });
    await env.reviewed([["K1", "one"]]);
    expect(env.repairs()).toEqual(["K1"]);
    await env.repaired("K1");
    await env.reviewed([["K1", "one is still there", "F2"]]);
    // The repair of the whole change was one of the two repairs of K1.
    expect(env.repairs()).toEqual([]);
    expect(env.pipeline().stage).toBe("recovery_architect");
  });
});

describe("a repair that needs the owner", () => {
  it("stops the run only when its neighbours are done", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    await env.handIn(env.repairOf("K1").threadId, {
      status: "blocked", blockers: ["Blue or green?"], stopReason: "owner_input", ownerNeed: "Blue or green?",
    });
    expect(env.pipeline().status).toBe("running");
    await env.repaired("K2");
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", ownerNeed: "Blue or green?" });
    expect(env.checks()).toBe(0);
  });

  it("goes on after the answer, and what it was started for is not forgotten", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    await env.repaired("K2");
    await env.handIn(env.repairOf("K1").threadId, {
      status: "blocked", blockers: ["Blue or green?"], stopReason: "owner_input", ownerNeed: "Blue or green?",
    });
    expect(await env.driver().continuePipeline({ runId: "run-cards" })).toMatchObject({ ok: true });
    expect(env.repairs()).toEqual(["whole"]);
    expect(env.starts.at(-1)!.prompt).toContain("Blue or green?");
    expect(env.starts.at(-1)!.prompt).toContain("one — somebody");
  });

  it("asks for everything that several of them need, and passes all of it on", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"], ["K3", "three"]]);
    for (const [card, need] of [["K1", "Blue or green?"], ["K2", "Email or phone?"]] as const) {
      await env.handIn(env.repairOf(card).threadId, { status: "blocked", blockers: [need], stopReason: "owner_input", ownerNeed: need });
    }
    await env.repaired("K3");
    expect(env.pipeline().ownerNeed).toBe("Blue or green?\nEmail or phone?");
    await env.driver().continuePipeline({ runId: "run-cards" });
    expect(env.starts.at(-1)!.prompt).toMatch(/Blue or green\?[\s\S]*Email or phone\?/);
  });

  it("waits for its neighbours also while another machine lookup is open", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"], ["K3", "three"]]);
    await env.driver().handleThreadFailed({ threadId: env.repairOf("K1").threadId, error: "Host daemon disconnected" });
    await env.handIn(env.repairOf("K2").threadId, { status: "blocked", blockers: ["Blue or green?"], stopReason: "owner_input", ownerNeed: "Blue or green?" });
    expect(env.pipeline()).toMatchObject({ status: "running", stage: "fixer" });
    env.wait(20 * 60_000);
    await env.driver().reconcileRunningPipelines();
    await env.repaired("K1");
    await env.repaired("K3");
    expect(env.pipeline()).toMatchObject({ status: "awaiting_human", ownerNeed: "Blue or green?" });
  });

  it("is not delivered unchecked when the owner lets the run go on", async () => {
    const env = setUp();
    await env.reviewed([["K1", "one"], ["K2", "two"]]);
    await env.repaired("K2");
    await env.handIn(env.repairOf("K1").threadId, {
      status: "blocked", blockers: ["Blue or green?"], stopReason: "owner_input", ownerNeed: "Blue or green?",
    });
    await env.driver().pauseOrResume({ runId: "run-cards", action: "advance" });
    expect(env.checks()).toBe(1);
    expect(env.pipeline()).toMatchObject({ status: "running", stage: "review_fanout" });
  });
});

it("starts no more agents than the run may still have", async () => {
  const env = setUp({ maxParallelWorkers: 4, waveTasks: cards("K1", "K2", "K3", "K4") });
  const { pipelineId } = env.pipeline();
  for (let left = env.records().length; left < 46; left += 1) {
    const threadId = "thr-old-" + String(left);
    env.repo.insertStageThreadSync({
      pipelineId, stage: "research_fanout", stageKey: "research_fanout:" + String(left), threadId, role: "research-readonly", modelRole: "research",
      providerId: null, model: null, waveIndex: null, nodeId: null,
    });
    env.repo.completeStageThread({ threadId, status: "completed", verdict: "pass", summary: "done", blockers: [], error: null });
  }
  await env.reviewed([["K1", "one"], ["K2", "two"], ["K3", "three"], ["K4", "four"]]);
  expect(env.repairs()).toEqual(["K1", "K2"]);
});

it("names the cards of a repair in its key, also after a retry, and refuses names that would blur it", () => {
  expect(cardsOfRepair(cardRepairKey(3, ["K1", "K-2.b"])! + ":retry2")).toEqual({ round: 3, nodeIds: ["K1", "K-2.b"] });
  expect([[], ["K1+K2"], ["K1:retry1"], ["K 1"], ["K".repeat(200)]].map((ids) => cardRepairKey(1, ids))).toEqual([null, null, null, null, null]);
  expect(["fixer:r1", "fixer:c1", "wave_exec:w0:K1"].map((key) => cardsOfRepair(key))).toEqual([null, null, null]);
});
