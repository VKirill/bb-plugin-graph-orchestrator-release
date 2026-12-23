import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

const OWN = { mode: "own" as const, sourcePath: "/p", repoRoot: "/p", worktreePath: "/copies/run", branchName: "feat/run" };

function setUp() {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  const clock = { now: 1_700_000_000_000 };
  const repo = createHandoffSqliteRepo({
    storage: { database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); } },
  } as unknown as BbPluginApi, { nowFn: () => clock.now });
  repo.migrate();
  const agent = { state: "running" };
  const inspectThreadCompletion = vi.fn(async (_input: { threadId: string; stopIfActive?: boolean }) => ({ state: agent.state, output: null, error: null }));
  const releaseRunWorkspace = vi.fn(async (_pipeline: HandoffPipelineRecord) => undefined);
  const looked: string[] = [];
  const driver = createHandoffDriverService({
    handoffRepo: repo, nowFn: () => clock.now, releaseRunWorkspace,
    executionPoolService: { spawnRoleThread: async () => { throw new Error("nobody is to be started"); } } as never,
    coreBridgeService: { notifyThread: async () => ({ delivered: true }), publishRealtime: () => undefined, inspectThreadCompletion } as never,
    readLivePage: async ({ url }) => {
      looked.push(url);
      return { result: "absent", status: 200, detail: "The page answered 200." };
    },
  });
  const add = (runId: string, extra: Partial<Record<keyof HandoffPipelineRecord, unknown>> = {}): HandoffPipelineRecord => {
    clock.now += 1;
    const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
      pipelineId: "hp", runId, projectId: "proj", environmentId: null, workspaceRoot: "/copies/run", hostId: "host", parentThreadId: "thr-other", routeKind: "fix",
      workType: "backend", title: runId, goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 1, coderFixAttempts: 1, fixerEscalationAttempts: 1,
      autoEscalateFailures: 1, maxParallelWorkers: 1, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", fixRound: 0,
      currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null, runWorkspace: OWN, ...extra,
    });
    return repo.createPipeline(input);
  };
  const end = (runId: string, status: "completed" | "failed"): void => {
    clock.now += 1;
    repo.updatePipelineState({ pipelineId: repo.getPipelineByRunId(runId)!.pipelineId, status, completedAt: clock.now });
  };
  return { repo, driver, agent, inspectThreadCompletion, releaseRunWorkspace, looked, clock, add, end };
}

describe("the chat of a run is deleted", () => {
  it("ends every run of it, however many began later, and stops its agents before their folder goes", async () => {
    const env = setUp();
    const { pipelineId } = env.add("run-old", { parentThreadId: "thr-owner", status: "paused" });
    env.repo.insertStageThreadSync({ pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", threadId: "thr-coder", role: "code-worker", modelRole: "code-worker" });
    for (let index = 0; index < 201; index += 1) env.add("run-" + String(index));

    expect(await env.driver.handleParentThreadDeleted({ threadId: "thr-owner" })).toEqual({ cleanedPipelines: 1 });
    expect(env.repo.getPipelineByRunId("run-old")?.status).toBe("failed");
    expect(env.inspectThreadCompletion).toHaveBeenCalledWith({ threadId: "thr-coder", stopIfActive: true });
    // BB did not say that the coder has stopped, so its folder stays for the next cleanup.
    expect(env.releaseRunWorkspace).not.toHaveBeenCalled();
    expect(env.repo.listRunsWithCopy("proj").map(({ runId }) => runId)).toContain("run-old");
  });
});

it("a coder that ended before its start was known is heard, not called late", async () => {
  const env = setUp();
  const { pipelineId } = env.add("run-lost", { waveTasks: [{ nodeId: "K1", title: "K1", prompt: "Do K1", waveIndex: 0, ownsPaths: ["src/K1.ts"], dependsOn: [] }] });
  const endedAt = env.clock.now;
  env.clock.now += 60_000;
  env.repo.insertStageThreadSync({ pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", threadId: "thr-K1", role: "code-worker", modelRole: "code-worker", waveIndex: 0, nodeId: "K1" });
  env.inspectThreadCompletion.mockResolvedValue({ state: "idle", output: "HANDOFF_STATUS: blocked\nHANDOFF_SUMMARY: heard\nHANDOFF_BLOCKERS: [\"x\"]", error: null, lastActivityAt: endedAt } as never);
  env.clock.now += 6 * 60_000;
  await env.driver.reconcileRunningPipelines().catch(() => undefined);
  expect(env.repo.listStageThreads(pipelineId)[0]).toMatchObject({ status: "completed", verdict: "blocked" });
});

describe("a stopped run goes on", () => {
  it("without a repair beside a coder that still writes in the same folder", async () => {
    const env = setUp();
    const task = (nodeId: string) => ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [] });
    const { pipelineId } = env.add("run-wave", { waveTasks: [task("K1"), task("K2")] });
    env.repo.updatePipelineState({ pipelineId, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "Blue or green?" });
    for (const nodeId of ["K1", "K2"]) {
      env.repo.insertStageThreadSync({ pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:" + nodeId, threadId: "thr-" + nodeId, role: "code-worker", modelRole: "code-worker", waveIndex: 0, nodeId });
    }
    env.repo.completeStageThread({ threadId: "thr-K1", status: "completed", verdict: "blocked", blockers: ["the color is open"], ownerStop: { reason: "owner_input", need: "Blue or green?" } });
    // The fixture throws as soon as an agent is started.
    expect(await env.driver.pauseOrResume({ runId: "run-wave", action: "continue" })).toMatchObject({ ok: true, reasonCode: "continued", pipeline: { status: "running", stage: "wave_exec" } });
    expect(env.repo.listStageThreads(pipelineId).map(({ status }) => status)).toEqual(["completed", "running"]);
    expect(env.repo.listStageThreads(pipelineId)[0]!.ownerStop).toEqual({ reason: "none", need: "Blue or green?" });
  });
});

describe("a button of a stopped run", () => {
  it("answers the stop it was shown for and no later one", async () => {
    const env = setUp();
    const { pipelineId } = env.add("run-asks");
    const stop = (ownerNeed: string) => { env.clock.now += 1000; return env.repo.updatePipelineState({ pipelineId, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed })!.updatedAt; };
    const seenUpdatedAt = stop("Blue or green?");
    const now = stop("May the old prices go?");
    for (const action of ["advance", "continue"] as const) {
      expect(await env.driver.pauseOrResume({ runId: "run-asks", action, seenUpdatedAt })).toMatchObject({ ok: false, reasonCode: "run_moved_on", pipeline: { ownerNeed: "May the old prices go?" } });
    }
    expect(env.repo.getPipelineById(pipelineId)).toMatchObject({ status: "awaiting_human", updatedAt: now });
    // Who saw the newest state is heard: the fixture throws as soon as an agent is started.
    const heard = await env.driver.pauseOrResume({ runId: "run-asks", action: "advance", seenUpdatedAt: now }).catch((error: unknown) => String(error));
    expect(JSON.stringify(heard)).not.toContain("run_moved_on");
  });
});

describe("a run nobody needs", () => {
  it("is not closed over a question the owner has not seen; one at work is, whatever has happened meanwhile", async () => {
    const env = setUp();
    const { pipelineId } = env.add("run-asks", { status: "paused" });
    const seenUpdatedAt = env.repo.getPipelineById(pipelineId)!.updatedAt;
    env.clock.now += 1000;
    const { updatedAt } = env.repo.updatePipelineState({ pipelineId, status: "awaiting_human", humanStopReason: "owner_input", ownerNeed: "May the old prices go?" })!;
    expect(await env.driver.pauseOrResume({ runId: "run-asks", action: "close", seenUpdatedAt })).toMatchObject({ ok: false, reasonCode: "run_moved_on", pipeline: { ownerNeed: "May the old prices go?" } });
    expect(await env.driver.pauseOrResume({ runId: "run-asks", action: "close", seenUpdatedAt: updatedAt })).toMatchObject({ ok: true, reasonCode: "closed" });
    const other = setUp();
    const atWork = other.add("run-works", { status: "running" });
    const seen = other.repo.getPipelineById(atWork.pipelineId)!.updatedAt;
    other.clock.now += 1000;
    other.repo.updatePipelineState({ pipelineId: atWork.pipelineId, stage: "review_fanout" });
    expect(await other.driver.pauseOrResume({ runId: "run-works", action: "close", seenUpdatedAt: seen })).toMatchObject({ ok: true, reasonCode: "closed" });
  });

  it("is closed whatever it was at: its agents stop, nothing is delivered and nobody is told", async () => {
    for (const status of ["running", "paused", "awaiting_human"] as const) {
      const env = setUp();
      const { pipelineId } = env.add("run", { status, ownerNeed: status === "awaiting_human" ? "Blue or green?" : null, stage: "merge_judge" });
      env.repo.insertStageThreadSync({ pipelineId, stage: "merge_judge", stageKey: "merge_judge:r0", threadId: "thr-judge", role: "judge", modelRole: "merge-judge" });
      env.clock.now += 5;
      expect(await env.driver.pauseOrResume({ runId: "run", action: "close" })).toMatchObject({
        ok: true, reasonCode: "closed", pipeline: { status: "closed", ownerNeed: null, humanStopReason: null, completedAt: env.clock.now },
      });
      expect(env.inspectThreadCompletion).toHaveBeenCalledWith({ threadId: "thr-judge", stopIfActive: true });
      expect(env.releaseRunWorkspace).not.toHaveBeenCalled();
      expect(env.repo.listUnfinishedRuns()).toEqual([]);
      expect(await env.driver.pauseOrResume({ runId: "run", action: "close" })).toMatchObject({ ok: true, reasonCode: "already_closed" });
    }
  });

  it("stays closed: neither a late answer nor a button nor a step under way brings it back", async () => {
    const env = setUp();
    const { pipelineId } = env.add("run", { status: "awaiting_human", stage: "merge_judge" });
    env.repo.insertStageThreadSync({ pipelineId, stage: "merge_judge", stageKey: "merge_judge:r0", threadId: "thr-judge", role: "judge", modelRole: "merge-judge" });
    await env.driver.pauseOrResume({ runId: "run", action: "close" });
    await env.driver.handleThreadIdle({ threadId: "thr-judge", lastAssistantText: "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: green\nHANDOFF_MERGE_LANE: green" });
    for (const action of ["resume", "advance", "retry", "continue", "pause"] as const) expect((await env.driver.pauseOrResume({ runId: "run", action })).ok, action).toBe(false);
    env.repo.updatePipelineState({ pipelineId, status: "running", stage: "fixer" });
    expect(env.repo.getPipelineByRunId("run")).toMatchObject({ status: "closed", stage: "merge_judge" });
  });

  it("is not closed after it has ended by itself", async () => {
    const env = setUp();
    env.add("run");
    env.end("run", "completed");
    expect(await env.driver.pauseOrResume({ runId: "run", action: "close" })).toMatchObject({ ok: false, reasonCode: "pipeline_ended", pipeline: { status: "completed" } });
  });
});

describe("a run that has ended", () => {
  it("is not tried again in a folder that is gone", async () => {
    const env = setUp();
    const { pipelineId } = env.add("run-gone");
    env.end("run-gone", "failed");
    env.repo.markRunWorkspaceRemoved(pipelineId);
    const answer = await env.driver.pauseOrResume({ runId: "run-gone", action: "retry" });
    expect(answer).toMatchObject({ ok: false, reasonCode: "working_copy_removed" });
    expect(answer.message).toContain("feat/run");
    expect(env.repo.listRunsWithCopy()).toEqual([]);
  });

  it("is found by when it ended, not by when it began", () => {
    const env = setUp();
    for (const runId of ["first", "second", "third", "elsewhere"]) env.add(runId, runId === "elsewhere" ? { projectId: "proj-b" } : {});
    for (const runId of ["third", "elsewhere", "second", "first"]) env.end(runId, runId === "second" ? "failed" : "completed");
    expect(env.repo.listLastFinishedRuns({ projectId: "proj", limit: 2 }).map(({ runId }) => runId)).toEqual(["first", "second"]);
    expect(env.repo.listLastFinishedRuns({ limit: 9 }).map(({ runId }) => runId)).toEqual(["first", "second", "elsewhere", "third"]);
  });

  it("has its turn on the running product also when many others wait", async () => {
    const env = setUp();
    const all = Array.from({ length: 45 }, (_, index) => "https://shop.invalid/" + String(index));
    for (const url of all) {
      const { pipelineId } = env.add(url);
      env.end(url, "completed");
      env.repo.saveLiveChecks(pipelineId, [{ nodeId: "K1", look: "Look.", page: { url, expect: "990" }, state: "waiting", note: null }]);
    }
    for (let sweep = 0; sweep < 3; sweep += 1) {
      env.clock.now += 60_000;
      await env.driver.reconcileRunningPipelines();
    }
    expect(new Set(env.looked).size).toBe(all.length);
    expect(env.looked).toHaveLength(60);
  });
});
