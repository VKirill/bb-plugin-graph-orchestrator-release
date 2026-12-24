import type { BbPluginApi } from "@get-bb/plugin-sdk";
import Database from "better-sqlite3";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  handoffPipelineRecordSchema,
  type HandoffPipelineRecord,
  type HandoffStage,
  type HandoffStageThreadRecord,
  type HandoffWaveTask,
} from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf, cardsOfRepair } from "@/src/contracts/stage-keys";
import { createBbRuntimeRepo, extractThreadTokenUsage } from "@/src/modules/core-bridge/server";
import {
  extractStructuredHandoffVerdict,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  initialHandoffStageForRoute,
  outcomeOfAnswer,
  planNextHandoffTransition,
} from "@/src/modules/execution-pool";
import { createHandoffDriverService, createHandoffSqliteRepo } from "@/src/modules/execution-pool/server";
import { formatLogLine } from "@/src/shared/logger";

function usageEvent(totalTokens: number, more: Record<string, number> = {}): unknown {
  return { type: "thread/tokenUsage/updated", data: { tokenUsage: { total: { totalTokens, ...more } } } };
}

const contextEvent: unknown = { type: "thread/contextWindowUsage/updated", data: { contextWindowUsage: {} } };

describe("extractThreadTokenUsage", () => {
  it("takes the last total while the totals only grow", () => {
    expect(extractThreadTokenUsage([
      usageEvent(100, { cacheReadInputTokens: 40, cachedInputTokens: 99, outputTokens: 5 }),
      contextEvent,
      usageEvent(300, { cachedInputTokens: 150, outputTokens: 12 }),
    ])).toEqual({
      totalTokens: 300,
      cacheReadTokens: 150,
      outputTokens: 12,
      tokenUsageEvents: 2,
      contextWindowEvents: 1,
      underReportedLikely: false,
    });
  });

  it("keeps what was counted before every reset of the session", () => {
    expect(extractThreadTokenUsage([
      usageEvent(1_830_816, { cacheReadInputTokens: 1000, outputTokens: 10 }),
      usageEvent(810_259, { cacheReadInputTokens: 500, outputTokens: 4 }),
      usageEvent(2_810_624, { cacheReadInputTokens: 2000, outputTokens: 30 }),
    ])).toMatchObject({ totalTokens: 1_830_816 + 2_810_624, cacheReadTokens: 3000, outputTokens: 40 });
    expect(extractThreadTokenUsage([usageEvent(500), usageEvent(200), usageEvent(100)])?.totalTokens).toBe(800);
  });

  it("flags a chat with many steps and few token reports", () => {
    const events = [
      ...Array.from({ length: 61 }, () => contextEvent),
      usageEvent(10),
      usageEvent(20),
      usageEvent(30),
    ];
    expect(extractThreadTokenUsage(events)).toMatchObject({
      tokenUsageEvents: 3, contextWindowEvents: 61, underReportedLikely: true,
    });
  });

  it("says nothing without token events", () => {
    expect(extractThreadTokenUsage([])).toBeUndefined();
    expect(extractThreadTokenUsage([contextEvent, null, "x", { type: "thread/tokenUsage/updated" }])).toBeUndefined();
  });

  it("reads every page of an idle chat into the completion snapshot", async () => {
    const stored = Array.from({ length: 150 }, (_, index) => ({
      ...(usageEvent(index + 1) as Record<string, unknown>), seq: index + 1,
    }));
    const threads = {
      get: async () => ({ status: "idle" }),
      output: async () => ({ output: "done" }),
      events: {
        list: async ({ afterSeq = 0, limit, types }: { afterSeq?: number; limit: number; types?: string[] }) =>
          types === undefined ? [] : stored.filter(({ seq }) => seq > afterSeq).slice(0, limit),
      },
    };
    const repo = createBbRuntimeRepo({ sdk: { threads } } as unknown as BbPluginApi);
    const snapshot = await repo.inspectThreadCompletion({ threadId: "thr-usage" });
    expect(snapshot.tokenUsage).toMatchObject({ totalTokens: 150, tokenUsageEvents: 150 });
  });

  it("shows token counts in the log and still hides a text under such a name", () => {
    const line = formatLogLine("Test", "stageTiming", "done", {
      tokensTotal: 12, outputTokens: null, cacheRead: 3, totalTokens: "sk-not-a-count", apiToken: 5,
    });
    expect(line).toContain("\"tokensTotal\":12");
    expect(line).toContain("\"outputTokens\":null");
    expect(line).toContain("\"totalTokens\":\"[REDACTED]\"");
    expect(line).toContain("\"apiToken\":\"[REDACTED]\"");
  });
});

describe("stageTiming", () => {
  it("is logged when the look of the hub finds a finished stage", async () => {
    const db = new Database(":memory:");
    const clock = { now: 1_700_000_000_000 };
    const repo = createHandoffSqliteRepo({
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
      },
    } as unknown as BbPluginApi, { nowFn: () => clock.now });
    repo.migrate();
    const info = vi.fn();
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      nowFn: () => clock.now,
      logger: { scope: "Test", level: "debug", debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() },
      executionPoolService: { spawnRoleThread: async () => { throw new Error("nobody is to be started"); } } as never,
      coreBridgeService: {
        notifyThread: async () => ({ delivered: true }),
        publishRealtime: () => undefined,
        inspectThreadCompletion: async () => ({
          state: "idle", output: "HANDOFF_STATUS: blocked\nHANDOFF_SUMMARY: heard\nHANDOFF_BLOCKERS: [\"x\"]", error: null,
          tokenUsage: { totalTokens: 900, cacheReadTokens: 700, outputTokens: 50, tokenUsageEvents: 1, contextWindowEvents: 9, underReportedLikely: true },
        }),
      } as never,
    });
    const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
      ...startingPipeline({ routeKind: "fix", research: false, autoAdvance: true, quickLoop: false, maxFixRounds: 1, turns: [] }),
      pipelineId: "hp", runId: "run-timing",
    });
    const { pipelineId } = repo.createPipeline(input);
    repo.insertStageThreadSync({
      pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", threadId: "thr-K1",
      role: "code-worker", modelRole: "code-worker", model: "model-x", waveIndex: 0, nodeId: "K1",
    });
    clock.now += 90_000;
    await driver.reconcileRunningPipelines();
    const timingCalls = info.mock.calls.filter(([category]) => category === "stageTiming");
    expect(timingCalls).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("stageTiming", "Stage completed", {
      pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", model: "model-x", wallMs: 90_000,
      tokensTotal: 900, cacheRead: 700, outputTokens: 50, underReportedLikely: true,
    });
    db.close();
  });

  it("is not logged when reconcile wakes a silent chat with the missing-status reminder", async () => {
    const db = new Database(":memory:");
    const clock = { now: 1_700_000_000_000 };
    const repo = createHandoffSqliteRepo({
      storage: {
        database: () => db,
        migrate: (target: Database.Database, statements: readonly string[]) => { for (const statement of statements) target.exec(statement); },
      },
    } as unknown as BbPluginApi, { nowFn: () => clock.now });
    repo.migrate();
    const info = vi.fn();
    const continueThread = vi.fn(async () => true);
    const driver = createHandoffDriverService({
      handoffRepo: repo,
      nowFn: () => clock.now,
      missingStatusGraceMs: 0,
      logger: { scope: "Test", level: "debug", debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() },
      executionPoolService: { spawnRoleThread: async () => { throw new Error("nobody is to be started"); } } as never,
      coreBridgeService: {
        notifyThread: async () => ({ delivered: true }),
        publishRealtime: () => undefined,
        continueThread,
        inspectThreadCompletion: async () => ({
          state: "idle", output: "I changed the file.", error: null,
          tokenUsage: { totalTokens: 500, cacheReadTokens: 300, outputTokens: 40, tokenUsageEvents: 1, contextWindowEvents: 3, underReportedLikely: false },
        }),
      } as never,
    });
    const { reviewChange: _change, setAside: _aside, ...input } = handoffPipelineRecordSchema.parse({
      ...startingPipeline({ routeKind: "fix", research: false, autoAdvance: true, quickLoop: false, maxFixRounds: 1, turns: [] }),
      pipelineId: "hp-nudge", runId: "run-timing-nudge",
    });
    const { pipelineId } = repo.createPipeline(input);
    repo.insertStageThreadSync({
      pipelineId, stage: "wave_exec", stageKey: "wave_exec:w0:K1", threadId: "thr-K1",
      role: "code-worker", modelRole: "code-worker", model: "model-x", waveIndex: 0, nodeId: "K1",
    });
    clock.now += 60_000;
    await driver.reconcileRunningPipelines();
    expect(continueThread).toHaveBeenCalledOnce();
    expect(info.mock.calls.filter(([category]) => category === "stageTiming")).toEqual([]);
    db.close();
  });
});

/** What the world answers the next time the run waits for it. */
type Answer =
  | "pass"
  | "fail"
  | "blocked"
  | "no_status"
  | "broke"
  | "broke_transient"
  | "archived"
  | "host_lost"
  | "host_cut"
  | "wait_check";

interface Turn {
  /** Which of the running agents answers. */
  pick: number;
  answer: Answer;
  hostConnected: boolean;
  /** How many cards a plan has. */
  cards: number;
}

interface Scenario {
  routeKind: "feature" | "fix";
  research: boolean;
  autoAdvance: boolean;
  quickLoop: boolean;
  maxFixRounds: number;
  twoTier?: boolean;
  turns: Turn[];
}

const answerArbitrary: fc.Arbitrary<Answer> = fc.oneof(
  { weight: 12, arbitrary: fc.constant("pass" as const) },
  { weight: 1, arbitrary: fc.constant("fail" as const) },
  { weight: 1, arbitrary: fc.constant("blocked" as const) },
  { weight: 1, arbitrary: fc.constant("no_status" as const) },
  { weight: 1, arbitrary: fc.constant("broke" as const) },
  { weight: 1, arbitrary: fc.constant("broke_transient" as const) },
  { weight: 1, arbitrary: fc.constant("archived" as const) },
  { weight: 1, arbitrary: fc.constant("host_lost" as const) },
  { weight: 1, arbitrary: fc.constant("host_cut" as const) },
  { weight: 1, arbitrary: fc.constant("wait_check" as const) },
);

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  routeKind: fc.constantFrom("feature" as const, "fix" as const),
  research: fc.boolean(),
  autoAdvance: fc.boolean(),
  quickLoop: fc.boolean(),
  maxFixRounds: fc.integer({ min: 0, max: 3 }),
  twoTier: fc.boolean(),
  // Repeated from the start when used up, so an adversary that never gives in is covered too.
  turns: fc.array(fc.record({
    pick: fc.nat(7),
    answer: answerArbitrary,
    hostConnected: fc.boolean(),
    cards: fc.integer({ min: 1, max: 3 }),
  }), { minLength: 1, maxLength: 40 }),
});

/** Far above what any run takes; a run that gets here goes in circles. */
const STEP_BOUND = 1500;
const EDITING_STAGES: ReadonlySet<HandoffStage> = new Set(["wave_exec", "fixer", "recovery_architect"]);

function cardsOfPlan(count: number): HandoffWaveTask[] {
  return Array.from({ length: count }, (_, index) => ({
    nodeId: "card-" + String(index),
    title: "Card " + String(index),
    prompt: "Do card " + String(index),
    waveIndex: index === 2 ? 1 : 0,
    ownsPaths: ["src/card-" + String(index)],
    dependsOn: index === 2 ? ["card-0"] : [],
  }));
}

function startingPipeline(scenario: Scenario): HandoffPipelineRecord {
  return {
    pipelineId: "hp-prop",
    runId: "run-prop",
    projectId: "proj-prop",
    environmentId: null,
    workspaceRoot: null,
    hostId: null,
    parentThreadId: "thr-parent",
    routeKind: scenario.routeKind,
    title: "Property run",
    goal: "Terminate.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: scenario.maxFixRounds,
    ...(scenario.twoTier === true
      ? { coderFixAttempts: Math.ceil(scenario.maxFixRounds / 2), fixerEscalationAttempts: Math.floor(scenario.maxFixRounds / 2) }
      : {}),
    autoEscalateFailures: 2,
    maxParallelWorkers: 3,
    pilotFirstRequired: true,
    allowGreenAutoAdvance: scenario.autoAdvance,
    quickLoopEligible: scenario.quickLoop,
    parallelResearchEnabled: scenario.research,
    stage: initialHandoffStageForRoute(scenario.routeKind, "backend", scenario.research),
    status: "running",
    fixRound: 0,
    currentWaveIndex: 0,
    waveTasks: [],
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
  };
}

/** The part of the driver that stores what the planner decided and what the agents answered, without any I/O. */
function createRun(scenario: Scenario) {
  let pipeline = startingPipeline(scenario);
  let threads: HandoffStageThreadRecord[] = [];
  let clock = 1000;
  let spawned = 0;

  const running = (): HandoffStageThreadRecord[] => threads.filter(({ status }) => status === "running");

  const plan = (event: HandoffPlannerEvent): HandoffPlannerAction[] => {
    // The driver drops a result of the checks that arrives after the run moved on.
    if (event.type === "stage0.completed" && pipeline.stage !== "stage0_verify") return [];
    return planNextHandoffTransition(pipeline, threads, event, {
      ...(scenario.quickLoop ? { directQuickLoopDelivery: true } : {}),
    });
  };

  const assertNothingStartsTwice = (actions: readonly HandoffPlannerAction[]): void => {
    const atWork = new Set(running().map(({ stageKey }) => stageKey));
    const started = actions.flatMap((action) =>
      action.type === "spawn_threads" ? action.threads.map(({ stageKey }) => stageKey)
        : action.type === "run_host_stage0" ? [action.stageKey] : []);
    expect(started.filter((stageKey) => atWork.has(stageKey))).toEqual([]);
    expect(new Set(started).size).toBe(started.length);
  };

  const assertDeliveryWasVerified = (): boolean => {
    const checks = threads.filter(({ stage }) => stage === "stage0_verify").at(-1);
    expect(checks).toMatchObject({ status: "completed", verdict: "pass", blockers: [] });
    const edits = threads.filter(({ stage }) => EDITING_STAGES.has(stage));
    expect(edits.filter(({ status }) => status === "running")).toEqual([]);
    // Nothing was edited after the checks that the delivery rests on.
    for (const edit of edits) expect(edit.completedAt ?? 0).toBeLessThan(checks?.completedAt ?? 0);
    const earnedQuickLoop = scenario.quickLoop && pipeline.routeKind === "fix" && pipeline.allowGreenAutoAdvance &&
      !threads.some(({ stage }) => stage === "review_fanout");
    if (!earnedQuickLoop) {
      const reviews = threads.filter(({ stage }) => stage === "review_fanout");
      expect(reviews.filter(({ status }) => status === "running")).toEqual([]);
      const lastReview = reviews.at(-1);
      expect(lastReview).toMatchObject({ status: "completed", verdict: "pass", blockers: [] });
      for (const edit of edits) expect(edit.completedAt ?? 0).toBeLessThan(lastReview?.completedAt ?? 0);
      return true;
    }
    return false;
  };

  const assertRepairBounds = (): void => {
    expect(pipeline.closingRound ?? 0).toBe(0);
    const repairThreads = threads.filter(({ stage }) => stage === "fixer" || stage === "recovery_architect");
    const uniqueRepairKeys = new Set(repairThreads.map(({ stageKey }) => baseStageKeyOf(stageKey)));
    const recoveryRounds = new Set(
      repairThreads.filter(({ stage }) => stage === "recovery_architect").map(({ stageKey }) => baseStageKeyOf(stageKey)),
    );
    expect(recoveryRounds.size).toBeLessThanOrEqual(1);
    if (scenario.maxFixRounds === 0) {
      expect(uniqueRepairKeys.size).toBe(0);
      return;
    }
    const byWaveNode = new Map<string, Set<string>>();
    const wholeRounds = new Set<string>();
    const postReviewRounds = new Set<number>();
    for (const record of repairThreads) {
      const baseKey = baseStageKeyOf(record.stageKey);
      if (record.nodeId !== null) {
        const seen = byWaveNode.get(record.nodeId) ?? new Set<string>();
        seen.add(baseKey);
        byWaveNode.set(record.nodeId, seen);
      } else {
        const cardRepair = cardsOfRepair(record.stageKey);
        if (cardRepair !== null) {
          postReviewRounds.add(cardRepair.round);
        } else {
          wholeRounds.add(baseKey);
          const roundMatch = baseKey.match(/:r(\d+)/);
          if (roundMatch?.[1] !== undefined) postReviewRounds.add(Number.parseInt(roundMatch[1], 10));
        }
      }
    }
    for (const seen of byWaveNode.values()) expect(seen.size).toBeLessThanOrEqual(scenario.maxFixRounds);
    expect(wholeRounds.size).toBeLessThanOrEqual(scenario.maxFixRounds);
    expect(postReviewRounds.size).toBeLessThanOrEqual(
      pipeline.waveTasks.length <= 1 ? scenario.maxFixRounds : scenario.maxFixRounds * 2,
    );
  };

  const record = (stage: HandoffStage, stageKey: string, role: string, modelRole: string,
    waveIndex: number | null, nodeId: string | null): void => {
    spawned += 1;
    threads = [...threads.filter((thread) => thread.stageKey !== stageKey), {
      stageThreadId: "hst-" + String(spawned),
      pipelineId: pipeline.pipelineId,
      stage,
      stageKey,
      threadId: "thr-" + String(spawned),
      role,
      modelRole,
      providerId: null,
      model: null,
      waveIndex,
      nodeId,
      status: "running",
      verdict: null,
      mergeLane: null,
      summary: null,
      blockers: [],
      waveTasks: [],
      error: null,
      createdAt: clock,
      updatedAt: clock,
      completedAt: null,
    }];
  };

  let reviewedDelivery = false;

  const apply = (actions: readonly HandoffPlannerAction[]): void => {
    assertNothingStartsTwice(actions);
    for (const action of actions) {
      clock += 1;
      if (action.type === "mark_status") {
        if (action.status === "completed") reviewedDelivery = assertDeliveryWasVerified();
        const { type: _type, ...changes } = action;
        pipeline = { ...pipeline, ...changes };
      } else if (action.type === "spawn_threads") {
        for (const thread of action.threads) {
          record(action.stage, thread.stageKey, thread.role, thread.modelRole, thread.waveIndex, thread.nodeId);
        }
      } else if (action.type === "run_host_stage0") {
        record("stage0_verify", action.stageKey, "host", "stage0-zero-llm", action.waveIndex, null);
      }
    }
  };

  const store = (threadId: string, changes: Partial<HandoffStageThreadRecord>): void => {
    clock += 1;
    threads = threads.map((thread) =>
      thread.threadId === threadId ? { ...thread, ...changes, updatedAt: clock, completedAt: clock } : thread);
  };

  const checksEnd = (thread: HandoffStageThreadRecord, turn: Turn): HandoffPlannerEvent => {
    const ok = turn.answer === "pass" || turn.answer === "wait_check";
    const blockers = ok ? [] : [
      turn.answer === "broke" ? "[infra-ci] ENOSPC: no space left on device"
        : turn.answer === "broke_transient" ? "test timed out after 5000ms" : "src/a.ts fails typecheck",
    ];
    store(thread.threadId, { status: "completed", verdict: ok ? "pass" : "fail", summary: "checks", blockers });
    return { type: "stage0.completed", ok, summary: "checks", blockers };
  };

  const agentEnds = (thread: HandoffStageThreadRecord, turn: Turn): HandoffPlannerEvent => {
    const { threadId } = thread;
    if (turn.answer === "host_lost" || turn.answer === "host_cut") {
      const error = "host daemon disconnected";
      store(threadId, { status: "failed", error });
      return {
        type: "thread.infrastructure_interrupted", threadId, error, kind: "host_daemon_disconnected",
        hostConnected: turn.answer === "host_cut", now: clock,
      };
    }
    if (turn.answer === "broke" || turn.answer === "broke_transient") {
      const error = turn.answer === "broke" ? "provider crashed" : "429 rate limit";
      store(threadId, { status: "failed", error });
      return { type: "thread.failed", threadId, error };
    }
    if (turn.answer === "archived") {
      store(threadId, { status: "archived", error: "thread archived while running" });
      return { type: "thread.archived", threadId };
    }
    const status = turn.answer === "fail" || turn.answer === "blocked" ? turn.answer : "pass";
    const text = turn.answer === "no_status" ? "I think it is done." : [
      "HANDOFF_STATUS: " + status,
      "HANDOFF_SUMMARY: " + status,
      "HANDOFF_BLOCKERS: " + (status === "pass" ? "none" : "[\"src/a.ts is wrong\"]"),
      ...(thread.stage === "spec_architect" && status === "pass"
        ? ["HANDOFF_WAVE_TASKS:", JSON.stringify(cardsOfPlan(turn.cards))] : []),
    ].join("\n");
    const verdict = outcomeOfAnswer(thread.stage, text, extractStructuredHandoffVerdict(text, thread.stage));
    store(threadId, {
      status: "completed",
      verdict: verdict.status,
      mergeLane: verdict.mergeLane,
      summary: verdict.summary,
      blockers: verdict.blockers,
      waveTasks: verdict.waveTasks,
    });
    return { type: "thread.idle", threadId, lastAssistantText: text };
  };

  const step = (turn: Turn): void => {
    const atWork = running();
    const waiting = Object.keys(pipeline.infrastructureWaits ?? {}).length > 0;
    let event: HandoffPlannerEvent;
    if (waiting && (atWork.length === 0 || turn.answer === "wait_check")) {
      // Hours pass between two looks, so a host that never comes back is given up on.
      clock += 6 * 60 * 60 * 1000;
      event = { type: "infrastructure.wait_check", hostConnected: turn.hostConnected, now: clock };
    } else if (atWork.length === 0) {
      event = { type: "manual.resume" };
    } else {
      const thread = atWork[turn.pick % atWork.length]!;
      event = thread.role === "host" ? checksEnd(thread, turn) : agentEnds(thread, turn);
    }
    const actions = plan(event);
    // A run with nobody at work and nothing to wait for must be moved on by the look of the hub.
    if (atWork.length === 0 && !waiting) expect(actions).not.toEqual([]);
    apply(actions);
    if (pipeline.status !== "running") return;
    // The same event delivered twice, and a restart of the hub, start nothing that is already at work. A repeated
    // interruption is left out: the planner would replace the agent once more, and only the driver, which drops the
    // news of a chat that is not running any more, stands in the way.
    const duplicates: HandoffPlannerEvent[] = event.type === "thread.infrastructure_interrupted" ? [] : [event];
    for (const again of [...duplicates, { type: "manual.resume" } as const]) {
      const repeated = plan(again);
      expect(plan(again)).toEqual(repeated);
      assertNothingStartsTwice(repeated);
    }
  };

  return {
    /** Runs to the end and says how it ended. */
    finish(hostKeepsDropping = false): { status: HandoffPipelineRecord["status"]; stages: Set<HandoffStage>; reviewedDelivery: boolean } {
      const stages = new Set<HandoffStage>();
      apply(plan({ type: "pipeline.started" }));
      for (let index = 0; pipeline.status === "running"; index += 1) {
        expect(index, "the run did not end, it is at " + pipeline.stage).toBeLessThan(STEP_BOUND);
        const turn = scenario.turns[index % scenario.turns.length]!;
        // The random runs let a host be lost only so often; the one that keeps dropping is tested on its own below.
        const lostNoMore = !hostKeepsDropping && index >= scenario.turns.length && turn.answer === "host_lost";
        step(lostNoMore ? { ...turn, answer: "pass" } : turn);
        for (const thread of threads) stages.add(thread.stage);
      }
      assertRepairBounds();
      return { status: pipeline.status, stages, reviewedDelivery };
    },
  };
}

describe("progressPipeline invariants", () => {
  it("ends every run, bounds repairs, delivers only verified work and never starts running work twice", async () => {
    const ends = new Set<string>();
    const reached = new Set<HandoffStage>();
    let reviewedDeliveries = 0;
    await fc.assert(
      fc.property(scenarioArbitrary, (scenario) => {
        const { status, stages, reviewedDelivery } = createRun(scenario).finish();
        expect(["completed", "failed", "awaiting_human", "closed"]).toContain(status);
        ends.add(status);
        if (reviewedDelivery) reviewedDeliveries += 1;
        for (const stage of stages) reached.add(stage);
      }),
      { numRuns: 1000, seed: 20261224 },
    );
    // Without these the invariants above would hold for runs that never got anywhere.
    expect(reviewedDeliveries).toBeGreaterThan(0);
    expect([...ends].sort()).toEqual(["awaiting_human", "completed", "failed"]);
    expect([...reached]).toEqual(expect.arrayContaining([
      "research_fanout", "spec_architect", "plan_critic", "wave_exec", "stage0_verify", "review_fanout", "fixer",
    ]));
    // No run that starts today asks the merge judge; only rows of an earlier version still name it.
    expect(reached.has("merge_judge")).toBe(false);
  }, 120_000);

  // Interruptions count also across a reconnect, or a host that drops, comes back and drops again would get a new
  // agent every time.
  it("ends a run on a host that keeps dropping and coming back", () => {
    const turn = (answer: Answer, hostConnected: boolean): Turn => ({ pick: 0, answer, hostConnected, cards: 1 });
    createRun({
      routeKind: "feature", research: false, autoAdvance: false, quickLoop: false, maxFixRounds: 0,
      turns: [turn("pass", true), turn("host_lost", false), turn("pass", false)],
    }).finish(true);
  });
});
