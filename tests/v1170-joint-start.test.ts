import Database from "better-sqlite3";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";
import { planNextHandoffTransition } from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { complete } from "./fixtures/forms";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

type Deps = Parameters<typeof createHandoffDriverService>[0];
type CheckInput = Parameters<NonNullable<Deps["runStage0Check"]>>[0];
type CheckResult = Awaited<ReturnType<NonNullable<Deps["runStage0Check"]>>>;
type Check = (input: CheckInput) => Promise<CheckResult> | CheckResult;

const OWN = {
  mode: "own" as const, sourcePath: "/work/project", repoRoot: "/work/project", worktreePath: "/copies/run", branchName: "feat/run",
  baseCommit: "a".repeat(40),
};
const FIRST = "1".repeat(40);
const OTHER = "2".repeat(40);
const KINDS = ["spec-critic", "code-critic"];

function changeOf(tree: string, round = "r0"): ReviewChange {
  return {
    patchPath: ".orchestrator/tmp/change-" + round + ".patch", baseCommit: OWN.baseCommit, tree, headCommit: OWN.baseCommit, round,
    fileCount: 1, added: 1, deleted: 0, files: [{ path: "src/K1.ts", added: 1, deleted: 0, omitted: false }], otherPaths: [], otherPathCount: 0,
  };
}

const K1: HandoffWaveTask = {
  nodeId: "K1", title: "Result K1", prompt: "Do K1", waveIndex: 0, ownsPaths: ["src/K1.ts"], dependsOn: [], doneWhen: ["K1.1 It works"],
};

function run(overrides: Partial<HandoffPipelineRecord> = {}): HandoffPipelineRecord {
  return handoffPipelineRecordSchema.parse({
    pipelineId: "hp-joint", runId: "run-joint", projectId: "proj-invented", environmentId: null, workspaceRoot: "/copies/run",
    hostId: "host-invented", parentThreadId: "thr-owner", routeKind: "feature", workType: "backend", title: "Invented run",
    goal: "The whole invented request.", qualityLoopMode: "blockers-only", maxFixRounds: 4, coderFixAttempts: 2,
    fixerEscalationAttempts: 2, autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false,
    allowGreenAutoAdvance: true, stage: "wave_exec", status: "running", fixRound: 0, currentWaveIndex: 0,
    waveTasks: [K1], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: { version: 1, size: "normal", researchRays: [], reviewers: KINDS, riskZones: [] }, runWorkspace: OWN, ...overrides,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Checks that write the change file first and then do what the test says. */
const checksOn = (tree: string, then: Check): Check => (input) => {
  input.onChangeReady?.(changeOf(tree, input.stageKey.split(":")[1]));
  return then(input);
};
const green = (tree: string): Check => ({ stageKey }) => ({ ok: true, summary: "green", reviewChange: changeOf(tree, stageKey.split(":")[1]) });
const red = (tree: string, blocker: string): Check => ({ stageKey }) =>
  ({ ok: false, summary: "red", blockers: [blocker], reviewChange: changeOf(tree, stageKey.split(":")[1]) });

interface Start {
  kind: string;
  environmentId: string | undefined;
  threadId: string;
  threadKey: string;
  prompt: string;
  /** How many checks had ended when this agent started. */
  checksEnded: number;
}

/** Marks what an earlier version left behind: who had read the run already. A new run gets one reviewer only. */
const EARLIER = ":earlier:";

/**
 * A run whose only coder is at work. `checks` answer one after the other; the last one also answers every later call.
 * Unless `isNew`, the reviewers of its plan have read it before, as in a run started by an earlier version.
 */
function setUp(checks: Check[], overrides: Partial<HandoffPipelineRecord> = {}, isNew = false) {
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
  const events: string[] = [];
  const calls: CheckInput[] = [];
  let ended = 0;
  const failing = new Set<string>();
  const reading = { ready: true };
  const newDriver = () => createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: async ({ role, modelRole, threadKey, prompt, environmentId }) => {
        const kind = String(modelRole);
        if (failing.has(kind)) throw new Error("BB did not start " + kind);
        const threadId = "thr-" + String(starts.length + 1);
        starts.push({ kind, environmentId, threadId, threadKey: String(threadKey), prompt, checksEnded: ended });
        events.push("start " + kind);
        return { ok: true, role, threadId, reused: false, policyEnforcement: "stock-advisory", via: "stock-sqlite-key" };
      },
    },
    coreBridgeService: {
      notifyThread: async () => ({ delivered: true, via: "vk-system-notice" }),
      publishRealtime: () => undefined,
      inspectThreadCompletion: async ({ threadId, stopIfActive }: { threadId: string; stopIfActive?: boolean }) => {
        if (stopIfActive === true) events.push("stop " + threadId);
        return { state: stopIfActive === true ? "idle" : "active", output: null, error: null, lastActivityAt: now };
      },
    } as never,
    runStage0Check: async (input) => {
      calls.push(input);
      events.push("check");
      const result = await (checks[calls.length - 1] ?? checks.at(-1)!)(input);
      ended += 1;
      events.push("check ended");
      return result;
    },
    openReadingCopy: async ({ reviewChange }) => reading.ready
      ? { environmentId: "env-reading", worktreePath: "/copies/run-reading", workspacePath: "/copies/run-reading", tree: reviewChange!.tree } : null,
    restoreReviewedFiles: async (_pipeline, tree) => {
      events.push("restore " + tree.slice(0, 1));
      return { files: [], savedAs: null };
    },
    nowFn: () => (now += 1),
  });
  let driver = newDriver();
  const { reviewChange: _change, setAside: _aside, ...input } = run(overrides);
  const { pipelineId } = repo.createPipeline(input);
  repo.insertStageThreadSync({
    pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", threadId: "thr-coder", role: "code-worker", modelRole: "code-worker",
    providerId: null, model: null, waveIndex: 0, nodeId: "K1",
  });
  for (const [index, kind] of (isNew ? [] : overrides.routePlan?.reviewers ?? KINDS).entries()) {
    const threadId = "thr-earlier-" + String(index);
    repo.insertStageThreadSync({
      pipelineId, stage: "review_fanout", stageKey: "review_fanout" + EARLIER + kind, threadId, role: "critic",
      modelRole: kind, providerId: null, model: null, waveIndex: 0, nodeId: null,
    });
    repo.completeStageThread({ threadId, status: "completed", verdict: "pass" });
  }
  const handIn = async (threadId: string, form: object): Promise<void> => {
    expect(driver.submitStageResult(threadId, complete(repo, threadId, { status: "pass", summary: "Done.", ...form }))).toMatchObject({ ok: true });
    await driver.handleThreadIdle({ threadId, lastAssistantText: "Done." });
  };
  const latest = (kind: string): Start => starts.filter((start) => start.kind === kind).at(-1)!;
  return {
    starts, events, calls, repo, handIn, latest, failing, reading,
    pipeline: () => repo.getPipelineById(pipelineId)!,
    records: () => repo.listStageThreads(pipelineId).filter(({ stageKey }) => !stageKey.includes(EARLIER)),
    reviewers: () => starts.filter(({ kind }) => kind.endsWith("-critic")).map(({ kind }) => kind),
    driver: () => driver,
    coderDone: () => handIn("thr-coder", {}),
    /** The server stops: whatever it was doing is gone, only the database is left. */
    restart: () => { driver = newDriver(); },
    pass: (kind: string) => handIn(latest(kind).threadId, kind.endsWith("-critic") ? { findings: [] } : {}),
    repaired: () => handIn(starts.at(-1)!.threadId, { prevention: { stage: "structure", how: "The type forbids it." } }),
    wait: (ms: number) => { now += ms; },
  };
}

const FINDING = { findings: [{ problem: "src/K1.ts:4 loses the last line", scenario: "saving a file loses text", effect: "ordinary_use" }] };

describe("reviewers beside the checks", () => {
  it("are one reader of the whole change for a new run", async () => {
    const env = setUp([checksOn(FIRST, green(FIRST))], {}, true);
    await env.coderDone();
    expect(env.reviewers()).toEqual(["code-critic"]);
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
  });

  it("read in a folder of their own, and only the run's copy is left when there is none", async () => {
    const env = setUp([checksOn(FIRST, green(FIRST))]);
    await env.coderDone();
    expect(env.starts.map(({ environmentId }) => environmentId)).toEqual(["env-reading", "env-reading"]);
    for (const { prompt } of env.starts) {
      expect(prompt).toContain("/copies/run-reading/" + changeOf(FIRST).patchPath);
      // Without the other folder's name nobody can write there by its path.
      expect(prompt.replaceAll("/copies/run-reading", "")).not.toContain("/copies/run");
    }
    const without = setUp([checksOn(FIRST, green(FIRST))]);
    without.reading.ready = false;
    await without.coderDone();
    expect(without.starts.map(({ environmentId }) => environmentId)).toEqual([undefined, undefined]);
    expect(without.starts[0]!.prompt).toContain("/copies/run/" + changeOf(FIRST).patchPath);
  });

  it("keep that folder also beside one that has to start the product and needs the run's copy for it", async () => {
    const env = setUp([checksOn(FIRST, green(FIRST))], { routePlan: { version: 1, size: "normal", researchRays: [], reviewers: ["code-critic", "visual-critic"], riskZones: [] } } as never);
    await env.coderDone();
    expect(Object.fromEntries(env.starts.map(({ kind, environmentId }) => [kind, environmentId]))).toEqual({ "code-critic": "env-reading", "visual-critic": undefined });
    expect(env.starts.find(({ kind }) => kind === "visual-critic")!.prompt).toContain("/copies/run/" + changeOf(FIRST).patchPath);
  });

  it("read the change while the checks still run, and are not asked again when these pass", async () => {
    const gate = deferred<void>();
    const env = setUp([checksOn(FIRST, async (input) => { await gate.promise; return green(FIRST)(input); })]);
    const working = env.coderDone();
    await vi.waitFor(() => expect(env.reviewers()).toEqual(KINDS));

    expect(env.starts.map(({ checksEnded }) => checksEnded)).toEqual([0, 0]);
    expect(env.pipeline()).toMatchObject({ stage: "stage0_verify", reviewChange: { tree: FIRST } });
    for (const { prompt } of env.starts) {
      expect(prompt).toContain(changeOf(FIRST).patchPath);
      expect(prompt).toContain("run right now, beside you");
    }
    // One is done before the checks are; that alone moves nothing.
    const early = env.pass("spec-critic");
    expect(env.pipeline().stage).toBe("stage0_verify");
    gate.resolve();
    await Promise.all([working, early]);
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", status: "running" });
    await env.pass("code-critic");

    expect(env.pipeline().status).toBe("completed");
    expect(env.reviewers()).toEqual(KINDS);
    expect(env.calls).toHaveLength(1);
    expect(env.events.some((event) => event.startsWith("stop"))).toBe(false);
  });

  it("move the run on when all of them answered before the checks ended", async () => {
    const gate = deferred<void>();
    const env = setUp([checksOn(FIRST, async (input) => { await gate.promise; return green(FIRST)(input); })]);
    const working = env.coderDone();
    await vi.waitFor(() => expect(env.reviewers()).toEqual(KINDS));
    const answers = [env.pass("spec-critic"), env.handIn(env.latest("code-critic").threadId, { status: "fail", ...FINDING })];
    gate.resolve();
    await Promise.all([working, ...answers]);

    expect(env.pipeline()).toMatchObject({ stage: "fixer", fixRound: 1 });
    expect(env.starts.at(-1)!.prompt).toContain("loses the last line");
    expect(env.reviewers()).toEqual(KINDS);
  });

  it("do not count when the checks fail, whether they had answered or not", async () => {
    const gate = deferred<void>();
    const env = setUp([
      checksOn(FIRST, async (input) => { await gate.promise; return red(FIRST, "src/K1.ts:1 does not compile")(input); }),
      checksOn(OTHER, green(OTHER)),
    ]);
    const working = env.coderDone();
    await vi.waitFor(() => expect(env.reviewers()).toEqual(KINDS));
    const [spec, code] = env.starts;
    const answered = env.handIn(code!.threadId, { status: "fail", ...FINDING });
    gate.resolve();
    await Promise.all([working, answered]);

    expect(env.events).toContain("stop " + spec!.threadId);
    expect(env.records().filter(({ stage }) => stage === "review_fanout")).toEqual([]);
    expect(env.pipeline()).toMatchObject({ stage: "fixer", fixRound: 1 });
    const repair = env.starts.at(-1)!;
    expect(repair.prompt).toContain("does not compile");
    expect(repair.prompt).not.toContain("loses the last line");
    // Whoever answers now is too late.
    expect(env.driver().submitStageResult(spec!.threadId, { status: "pass", summary: "Done.", findings: [] })).toMatchObject({ ok: false });
    await env.driver().handleThreadIdle({ threadId: spec!.threadId, lastAssistantText: "HANDOFF_STATUS: pass" });
    expect(env.pipeline().stage).toBe("fixer");

    await env.repaired();
    expect(env.reviewers()).toEqual([...KINDS, ...KINDS]);
    expect(env.latest("code-critic").prompt).not.toContain("loses the last line");
    await env.pass("spec-critic");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
    expect(env.reviewers()).toHaveLength(4);
  });

  it("do not count when the files changed meanwhile: these go back and the checks run alone", async () => {
    const env = setUp([checksOn(FIRST, green(OTHER)), green(FIRST), checksOn(FIRST, green(FIRST))]);
    await env.coderDone();

    const [spec, code] = env.starts;
    expect(env.events.slice(0, 4).sort()).toEqual(["check", "check ended", "start code-critic", "start spec-critic"]);
    // Nobody may still write when the files are put back.
    expect(env.events.slice(4)).toEqual([
      "stop " + spec!.threadId, "stop " + code!.threadId, "restore 1", "check", "check ended", "start spec-critic", "start code-critic",
    ]);
    expect(env.calls[1]!.onChangeReady).toBeUndefined();
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", reviewChange: { tree: FIRST } });
    // The same key would open the stopped chat again.
    expect(new Set(env.starts.map(({ threadKey }) => threadKey)).size).toBe(4);
    expect(env.records().filter(({ stage }) => stage === "review_fanout").map(({ threadId }) => threadId)).toEqual(["thr-3", "thr-4"]);

    // Its checks write into the files, so in the next round the reviewers wait.
    await env.pass("spec-critic");
    await env.handIn(env.latest("code-critic").threadId, { status: "fail", ...FINDING });
    await env.repaired();
    expect(env.starts.slice(-2).map(({ kind, checksEnded }) => [kind, checksEnded])).toEqual([["spec-critic", 3], ["code-critic", 3]]);
    expect(env.reviewers()).toHaveLength(6);
  });

  it("start once more after a check that failed by chance, and only when it passed", async () => {
    const flaky = "[flaky-test] tests/a.test.ts timed out";
    const env = setUp([checksOn(FIRST, red(FIRST, flaky)), checksOn(FIRST, green(FIRST))]);
    await env.coderDone();
    expect(env.calls.map(({ stageKey }) => stageKey)).toEqual(["stage0_verify:r0", "stage0_verify:r0:retry1"]);
    expect(env.reviewers()).toEqual([...KINDS, ...KINDS]);
    expect(env.starts.slice(2).map(({ checksEnded }) => checksEnded)).toEqual([2, 2]);
    expect(new Set(env.starts.map(({ threadKey }) => threadKey)).size).toBe(4);
    expect(env.pipeline().stage).toBe("review_fanout");
  });

  it("do not count when the checks broke off", async () => {
    const env = setUp([checksOn(FIRST, async () => { throw new Error("the runner died"); })]);
    await env.coderDone();
    expect(env.events.filter((event) => event.startsWith("stop"))).toHaveLength(2);
    expect(env.records().filter(({ stage }) => stage === "review_fanout")).toEqual([]);
    expect(env.pipeline().stage).not.toBe("review_fanout");
  });

  it("start anew with the checks when the machine was away", async () => {
    const away: Check = () => ({ ok: false, error: "stage0_infrastructure_wait: the machine went away" });
    const env = setUp([checksOn(FIRST, away), checksOn(FIRST, green(FIRST))]);
    await env.coderDone();
    expect(env.pipeline()).toMatchObject({ stage: "stage0_verify", status: "running" });
    expect(env.records().filter(({ stage }) => stage === "review_fanout")).toEqual([]);
    env.wait(20 * 60_000);
    await env.driver().reconcileRunningPipelines();
    expect(env.pipeline().stage).toBe("review_fanout");
    expect(env.reviewers()).toEqual([...KINDS, ...KINDS]);
  });
});

describe("a reviewer that could not start beside the checks", () => {
  it("starts after them, and the other one is not started twice", async () => {
    const gate = deferred<void>();
    const env = setUp([checksOn(FIRST, async (input) => { await gate.promise; return green(FIRST)(input); })]);
    env.failing.add("code-critic");
    const working = env.coderDone();
    await vi.waitFor(() => expect(env.reviewers()).toEqual(["spec-critic"]));
    env.failing.clear();
    gate.resolve();
    await working;
    expect(env.starts.map(({ kind, checksEnded }) => [kind, checksEnded])).toEqual([["spec-critic", 0], ["code-critic", 1]]);
  });
});

describe("a restart of the server while checks and reviewers are at work", () => {
  /** The first checks never end: the server stops under them. */
  async function stopped(next: Check[]) {
    const env = setUp([checksOn(FIRST, () => new Promise<CheckResult>(() => undefined)), ...next]);
    void env.coderDone();
    await vi.waitFor(() => expect(env.reviewers()).toEqual(KINDS));
    env.restart();
    return env;
  }

  it("keeps the reviewers and what they answered when the files are the same", async () => {
    const env = await stopped([checksOn(FIRST, green(FIRST))]);
    await env.pass("spec-critic");
    expect(env.pipeline().stage).toBe("stage0_verify");
    await env.driver().reconcileRunningPipelines();
    expect(env.calls).toHaveLength(2);
    expect(env.pipeline().stage).toBe("review_fanout");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
    expect(env.reviewers()).toEqual(KINDS);
  });

  it("replaces only the one that broke off", async () => {
    const env = await stopped([checksOn(FIRST, green(FIRST))]);
    await env.driver().handleThreadFailed({ threadId: env.latest("code-critic").threadId, error: "the model stopped" });
    expect(env.pipeline().stage).toBe("stage0_verify");
    await env.driver().reconcileRunningPipelines();
    expect(env.reviewers()).toEqual([...KINDS, "code-critic"]);
    await env.pass("spec-critic");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
  });

  it("starts only the one that had not started yet", async () => {
    const env = setUp([checksOn(FIRST, () => new Promise<CheckResult>(() => undefined)), checksOn(FIRST, green(FIRST))]);
    env.failing.add("code-critic");
    void env.coderDone();
    await vi.waitFor(() => expect(env.repo.listPendingSpawns(env.pipeline().pipelineId).map(({ stageKey }) => stageKey))
      .toEqual(["review_fanout:r0:code-critic"]));
    expect(env.reviewers()).toEqual(["spec-critic"]);
    // BB may have made the chat already; only the same key leads to it instead of to a second one.
    const { thread } = env.repo.listPendingSpawns(env.pipeline().pipelineId)[0]!.spec as { thread: { threadKey: string } };
    env.restart();
    env.failing.clear();
    await env.driver().reconcileRunningPipelines();
    expect(env.reviewers()).toEqual(KINDS);
    expect(env.latest("code-critic").threadKey).toBe(thread.threadKey);
    await env.pass("spec-critic");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
  });

  it("does not bring back a chat for other files whose start was never confirmed", async () => {
    const env = setUp([checksOn(FIRST, () => new Promise<CheckResult>(() => undefined)), checksOn(OTHER, green(OTHER))]);
    env.failing.add("code-critic");
    void env.coderDone();
    await vi.waitFor(() => expect(env.repo.listPendingSpawns(env.pipeline().pipelineId)).toHaveLength(1));
    const { thread } = env.repo.listPendingSpawns(env.pipeline().pipelineId)[0]!.spec as { thread: { threadKey: string } };
    env.restart();
    env.failing.clear();
    await env.driver().reconcileRunningPipelines();
    expect(env.reviewers()).toEqual(["spec-critic", ...KINDS]);
    expect(env.latest("code-critic").threadKey).not.toBe(thread.threadKey);
  });

  it("starts them anew when the files are others", async () => {
    const env = await stopped([checksOn(OTHER, green(OTHER))]);
    await env.handIn(env.latest("code-critic").threadId, { status: "fail", ...FINDING });
    await env.driver().reconcileRunningPipelines();
    expect(env.reviewers()).toEqual([...KINDS, ...KINDS]);
    await env.pass("spec-critic");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
  });

  it("keeps them when the machine is not back yet", async () => {
    const away: Check = () => ({ ok: false, error: "stage0_infrastructure_wait: the machine is not connected" });
    const env = await stopped([away, checksOn(FIRST, green(FIRST))]);
    await env.driver().reconcileRunningPipelines();
    expect(env.pipeline().stage).toBe("stage0_verify");
    env.wait(20 * 60_000);
    await env.driver().reconcileRunningPipelines();
    expect(env.calls).toHaveLength(3);
    await env.pass("spec-critic");
    await env.pass("code-critic");
    expect(env.pipeline().status).toBe("completed");
    expect(env.reviewers()).toEqual(KINDS);
  });

  it("forgets their answers also when the repeated checks fail before there is a change file", async () => {
    const unreadable = "Stage-0 could not collect the changed files, so nobody can review or deliver them: a repository inside";
    const env = await stopped([() => ({ ok: false, summary: "red", blockers: [unreadable], reviewChange: null })]);
    await env.handIn(env.latest("code-critic").threadId, { status: "fail", ...FINDING });
    await env.driver().reconcileRunningPipelines();
    expect(env.pipeline()).toMatchObject({ stage: "fixer", fixRound: 1 });
    expect(env.records().filter(({ stage }) => stage === "review_fanout")).toEqual([]);
    expect(env.events).toContain("stop " + env.latest("spec-critic").threadId);
  });
});

describe("a run in the owner's folder", () => {
  const shared = { runWorkspace: { mode: "shared" as const, sourcePath: "/work/project" } };

  it("has its reviewers wait for the checks", async () => {
    const env = setUp([checksOn(FIRST, green(FIRST))], shared);
    await env.coderDone();
    expect(env.starts.map(({ kind, checksEnded }) => [kind, checksEnded])).toEqual([["spec-critic", 1], ["code-critic", 1]]);
  });

  it("is read again after a retry, because the files there may have changed", async () => {
    const env = setUp([green(FIRST), green(OTHER)], { ...shared, routePlan: null, workType: "backend" });
    await env.coderDone();
    const kinds = env.reviewers();
    // Every reviewer breaks off, again and again, so the run ends without a verdict.
    for (let tries = 0; tries < 8 && env.pipeline().status === "running"; tries += 1) {
      await env.driver().handleThreadFailed({ threadId: env.records().find(({ status }) => status === "running")!.threadId, error: "the model stopped" });
    }
    await env.driver().pauseOrResume({ runId: "run-joint", action: "retry" } as never);
    expect(env.pipeline()).toMatchObject({ stage: "review_fanout", status: "running", reviewChange: { tree: OTHER } });
    expect(env.reviewers()).toEqual([...kinds, ...kinds]);
  });
});

it("starts no reviewer early for a change that may be delivered without one", () => {
  const checks: HandoffStageThreadRecord = {
    stageThreadId: "st-1", pipelineId: "hp-joint", stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "host-1", role: "host",
    modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: 0, nodeId: null, status: "running", verdict: null, mergeLane: null,
    waveTasks: [], summary: null, blockers: [], error: null, createdAt: 2, updatedAt: 2, completedAt: null,
  };
  const tiny = run({
    routeKind: "fix", stage: "stage0_verify", quickLoopEligible: true, reviewChange: changeOf(FIRST),
    routePlan: { version: 1, size: "tiny", researchRays: [], reviewers: ["code-critic"], riskZones: [] } as never,
  });
  const started = (directQuickLoopDelivery: boolean) =>
    planNextHandoffTransition(tiny, [checks], { type: "stage0.started" }, { directQuickLoopDelivery }).length;
  expect([started(true), started(false)]).toEqual([0, 1]);
});
