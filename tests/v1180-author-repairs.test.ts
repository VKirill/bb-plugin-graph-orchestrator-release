import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handoffPipelineRecordSchema } from "@/src/contracts/handoff-schemas";
import { chatOf } from "@/src/contracts/stage-keys";
import { stageResultParameters } from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) cleanups.pop()?.(); });

const task = (nodeId: string) => ({ nodeId, title: nodeId, prompt: "Do " + nodeId, waveIndex: 0, ownsPaths: ["src/" + nodeId + ".ts"], dependsOn: [] });
const SONNET = { providerId: "claude-code", model: "claude-sonnet-5-6" };

/** Two coders have finished; the checks pass and reviewers read. */
function setUp(options: { taken?: boolean; configured?: { providerId: string; model: string } } = {}) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  let now = 1_700_000_000_000;
  const repo = createHandoffSqliteRepo({
    storage: { database: () => db, migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); } },
  } as unknown as BbPluginApi, { nowFn: () => (now += 1) });
  repo.migrate();
  const starts: Array<{ modelRole: string; prompt: string }> = [];
  const continueThread = vi.fn(async (_task: { threadId: string; text: string }) => options.taken ?? true);
  const chat: { lastActivityAt: number | null } = { lastActivityAt: null };
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: async ({ role, modelRole, prompt }) => {
        starts.push({ modelRole: String(modelRole), prompt });
        return { ok: true, role, threadId: "thr-new-" + String(starts.length), reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      },
    },
    coreBridgeService: {
      notifyThread: async () => ({ delivered: true }), publishRealtime: () => undefined, continueThread,
      inspectThreadCompletion: async ({ threadId }: { threadId: string }) => threadId === "thr-K1"
        ? { state: "idle", output: "The old report of K1.", error: null, lastActivityAt: chat.lastActivityAt }
        : { state: "active", output: null, error: null, lastActivityAt: now },
    } as never,
    resolveRoleModel: async () => options.configured ?? SONNET,
    runStage0Check: async () => ({ ok: true, summary: "green" }),
    nowFn: () => (now += 1),
  });
  const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
    pipelineId: "hp", runId: "run", projectId: "proj", environmentId: "env", workspaceRoot: "/copy", hostId: "host", parentThreadId: "thr-owner", routeKind: "feature",
    workType: "backend", title: "Invented run", goal: "Do it.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 1, fixerEscalationAttempts: 2,
    autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "review_fanout", status: "running", fixRound: 0,
    currentWaveIndex: 0, waveTasks: [task("K1"), task("K2")], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic"], riskZones: [] },
  });
  const { pipelineId } = repo.createPipeline(input);
  for (const nodeId of ["K1", "K2"]) {
    repo.insertStageThreadSync({ pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:" + nodeId, threadId: "thr-" + nodeId, role: "code-worker", modelRole: "code-worker", ...SONNET, waveIndex: 0, nodeId });
    repo.saveStageResult({ threadId: "thr-" + nodeId, pipelineId, result: { status: "pass", summary: "Wrote " + nodeId + ".", blockers: [], why: "It was simpler." } });
    repo.completeStageThread({ threadId: "thr-" + nodeId, status: "completed", verdict: "pass", summary: "Wrote " + nodeId + "." });
  }
  const handIn = async (threadId: string, form: object) => {
    expect(driver.submitStageResult(threadId, { status: "pass", summary: "Done.", ...form })).toMatchObject({ ok: true });
    await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
  };
  const review = async (round: string, tasks: string[]) => {
    repo.insertStageThreadSync({ pipelineId, stage: "review_fanout", stageKey: "review_fanout:" + round + ":code-critic", threadId: "thr-critic-" + round, role: "critic", modelRole: "code-critic", providerId: "codex", model: "gpt-6.3-astra" });
    await handIn("thr-critic-" + round, { status: "fail", findings: tasks.map((nodeId) => ({ problem: "src/" + nodeId + ".ts:4 loses a line", scenario: "a file is saved", effect: "ordinary_use", task: nodeId })) });
  };
  return {
    repo, driver, starts, continueThread, chat, handIn, review, pipelineId,
    records: () => repo.listStageThreads(pipelineId), at: () => now, wait: (ms: number) => { now += ms; },
    row: (stageKey: string) => repo.listStageThreads(pipelineId).find((record) => record.stageKey === stageKey),
  };
}

describe("the author of a card", () => {
  it("repairs it in the same chat, and both answers stay", async () => {
    const env = setUp();
    await env.review("r0", ["K1"]);
    expect(env.starts).toEqual([]);
    expect(env.continueThread).toHaveBeenCalledOnce();
    expect(env.continueThread.mock.calls[0]![0]).toMatchObject({ threadId: "thr-K1", text: expect.stringContaining("You wrote this earlier in this chat") as string });
    expect(env.continueThread.mock.calls[0]![0].text).toContain("loses a line");

    const repair = env.records().find(({ stage }) => stage === "fixer")!;
    expect(repair).toMatchObject({ threadId: "thr-K1", status: "running", nodeId: null, ...SONNET });
    const written = env.row("wave_exec:w0:K1")!;
    expect(written).toMatchObject({ status: "completed", summary: "Wrote K1." });
    expect(chatOf(written.threadId)).toBe("thr-K1");
    expect(env.repo.readStageResult(written.threadId).result).toMatchObject({ why: "It was simpler." });
    expect(env.repo.readStageResult("thr-K1").result).toBeNull();

    await env.handIn("thr-K1", { prevention: { stage: "structure", how: "The type forbids it." } });
    expect(env.row(repair.stageKey)).toMatchObject({ status: "completed", verdict: "pass" });
    // The next round of checks and reviews begins.
    expect(env.starts.map(({ modelRole }) => modelRole)).toEqual(["code-critic"]);
  });

  it("of several cards is whoever of them finished last", async () => {
    const env = setUp();
    env.repo.updatePipelineState({ pipelineId: env.pipelineId, waveTasks: [task("K1"), { ...task("K2"), ownsPaths: ["src/K1.ts"] }] });
    await env.review("r0", ["K1", "K2"]);
    expect(env.starts).toEqual([]);
    expect(env.continueThread).toHaveBeenCalledOnce();
    expect(env.continueThread.mock.calls[0]![0].threadId).toBe("thr-K2");
    expect(env.records().find(({ stage }) => stage === "fixer")).toMatchObject({ stageKey: "fixer:r1:card:K1+K2", threadId: "thr-K2" });
  });

  it("is not asked when somebody else has to look", async () => {
    const anotherModel = setUp({ configured: { providerId: "codex", model: "gpt-6.3-astra" } });
    await anotherModel.review("r0", ["K1"]);
    const notTaken = setUp({ taken: false });
    await notTaken.review("r0", ["K1"]);
    for (const env of [anotherModel, notTaken]) {
      expect(env.starts.map(({ modelRole }) => modelRole)).toEqual(["code-worker"]);
      expect(env.starts[0]!.prompt).not.toContain("You wrote this earlier");
      expect(env.row("wave_exec:w0:K1")!.threadId).toBe("thr-K1");
    }
    expect(anotherModel.continueThread).not.toHaveBeenCalled();
  });

  it("is waited for: what its chat showed before the repair is no answer, and a chat that never begins is replaced", async () => {
    const env = setUp();
    env.chat.lastActivityAt = env.at();
    await env.review("r0", ["K1"]);
    const { stageKey } = env.records().find(({ stage }) => stage === "fixer")!;
    await env.driver.reconcileRunningPipelines();
    expect(env.row(stageKey)).toMatchObject({ status: "running" });
    env.wait(6 * 60_000);
    await env.driver.reconcileRunningPipelines();
    expect(env.starts.map(({ modelRole }) => modelRole)).toHaveLength(1);
    expect(env.starts[0]!.prompt).toContain("loses a line");
  });

  it("gets the task once, whenever the server stops and whatever answer gets lost", async () => {
    // The server stops while the task is on its way: the handover stands already.
    const stopped = setUp();
    stopped.continueThread.mockImplementationOnce(async () => {
      expect(stopped.records().find(({ stage }) => stage === "fixer")).toMatchObject({ threadId: "thr-K1", status: "running" });
      return true;
    });
    await stopped.review("r0", ["K1"]);
    await stopped.driver.reconcileRunningPipelines();
    expect(stopped.continueThread).toHaveBeenCalledTimes(1);
    expect(stopped.starts).toEqual([]);

    // BB took it, but its answer was lost: the chat is at work, so nobody else starts beside it.
    const lost = setUp({ taken: false });
    lost.continueThread.mockImplementationOnce(async () => { lost.chat.lastActivityAt = lost.at() + 1000; return false; });
    await lost.review("r0", ["K1"]);
    expect(lost.starts).toEqual([]);
    expect(lost.records().find(({ stage }) => stage === "fixer")).toMatchObject({ threadId: "thr-K1", status: "running" });
  });

  it("is not answered for by an old look at its chat, and what it handed in counts when BB cannot say how old it is", async () => {
    // The sweep looks at the chat of the coder and hears nothing for a while. Meanwhile the chat gets the repair.
    const slow = setUp();
    const stageKey = "fixer:r1:card:K1";
    slow.repo.insertStageThreadSync({ pipelineId: slow.pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K3", threadId: "thr-K3", role: "code-worker", modelRole: "code-worker", ...SONNET, waveIndex: 0, nodeId: "K3" });
    slow.repo.completeStageThread({ threadId: "thr-K3", status: "completed", verdict: "pass", summary: "Wrote K3." });
    slow.repo.handChatOver("thr-K3", { pipelineId: slow.pipelineId, stage: "fixer", stageKey, threadId: "thr-K3", role: "code-worker", modelRole: "code-worker", ...SONNET, waveIndex: null, nodeId: null });
    await slow.driver.handleThreadFailed({ threadId: "thr-K3", stageKey: "wave_exec:w0:K3", error: "the coder broke off" });
    await slow.driver.handleThreadIdle({ threadId: "thr-K3", stageKey: "wave_exec:w0:K3", lastAssistantText: "The old report." });
    await slow.driver.handleThreadArchived({ threadId: "thr-K3", stageKey: "wave_exec:w0:K3" });
    expect(slow.row(stageKey)).toMatchObject({ status: "running" });

    const env = setUp();
    await env.review("r0", ["K1"]);
    const repair = env.records().find(({ stage }) => stage === "fixer")!;
    env.wait(6 * 60_000);
    await env.driver.reconcileRunningPipelines();
    // BB could not say when the chat was last at work, so the old report is no reason to replace it yet.
    expect(env.row(repair.stageKey)).toMatchObject({ status: "running" });
    expect(env.driver.submitStageResult("thr-K1", { status: "blocked", summary: "Asked.", blockers: ["CSV is open"], stopReason: "owner_input", ownerNeed: "Allow CSV files?" })).toMatchObject({ ok: true });
    await env.driver.reconcileRunningPipelines();
    expect(env.row(repair.stageKey)).toMatchObject({ status: "completed", verdict: "blocked" });
    expect(env.repo.getPipelineById(env.pipelineId)).toMatchObject({ status: "awaiting_human", ownerNeed: expect.stringContaining("Allow CSV files?") as string });
    expect(env.starts).toEqual([]);
  });

  it("hands both in with one form, because a chat keeps the tools it began with", () => {
    expect(stageResultParameters("fixer")).toEqual(stageResultParameters("wave_exec"));
  });
});
