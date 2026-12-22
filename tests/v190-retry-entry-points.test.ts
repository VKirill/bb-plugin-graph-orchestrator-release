import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { HandoffPipelineRecord, HandoffStage } from "@/src/contracts/handoff-schemas";
import {
  createHandoffDriverService,
  createHandoffSqliteRepo,
} from "@/src/modules/execution-pool/server";
import { stableHandoffThreadKey } from "@/src/modules/execution-pool";

const NOW = 1_770_000_000_000;
const HOST_LOST = "Thread interrupted because the host daemon disconnected";
const PASS = "HANDOFF_STATUS: pass\nHANDOFF_SUMMARY: invented slice done\nHANDOFF_BLOCKERS: []";
const PEER_KEY = "wave_exec:w0:peer-task";
const OWED_KEY = "wave_exec:w0:owed-task";

function createHarness(options: {
  throwOn?: (attempt: number) => boolean;
  maxParallel?: number;
  hostConnected?: boolean;
  stage0Ok?: boolean;
  contentAiPassed?: boolean;
} = {}) {
  const db = new Database(":memory:");
  const bb = {
    storage: {
      database: () => db,
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const sql of statements) {
          if (sql.includes("handoff_")) {
            try {
              target.exec(sql);
            } catch (error) {
              if (!String(error).includes("duplicate column name")) throw error;
            }
          }
        }
      },
    },
  } as unknown as BbPluginApi;
  let now = NOW;
  let hostConnected = options.hostConnected ?? true;
  const repo = createHandoffSqliteRepo(bb, { nowFn: () => now });
  repo.migrate();
  const attempts: Array<Record<string, unknown>> = [];
  const started: Array<Record<string, unknown>> = [];
  const driver = createHandoffDriverService({
    handoffRepo: repo,
    executionPoolService: {
      spawnRoleThread: vi.fn(async params => {
        attempts.push({ ...params });
        if (options.throwOn?.(attempts.length) === true) {
          throw new Error("invented 429 rate limit from the provider");
        }
        const threadId = "thr_invented_" + String(attempts.length);
        started.push({ ...params, threadId });
        return {
          ok: true,
          threadId,
          reused: false,
          role: params.role,
          modelRole: params.modelRole,
          providerId: "invented-provider",
          model: "invented-model",
          policyEnforcement: "stock-advisory" as const,
          via: "stock-sqlite-key" as const,
        };
      }),
    },
    coreBridgeService: {
      notifyThread: vi.fn(async () => ({ delivered: true, via: "vk-system-notice" as const })),
      publishRealtime: vi.fn(),
    },
    isHostConnected: () => hostConnected,
    runStage0Check: async () => options.stage0Ok === false
      ? { ok: false, summary: "STAGE0 invented exit=1", blockers: ["invented stage0 failure"] }
      : { ok: true, summary: "STAGE0 invented exit=0" },
    runContentAiDetect: async () => ({
      score: options.contentAiPassed === true ? 10 : 80,
      threshold: 35,
      passed: options.contentAiPassed === true,
      flags: options.contentAiPassed === true ? [] : ["invented slop"],
    }),
    nowFn: () => now,
  });
  return {
    db,
    repo,
    driver,
    attempts,
    started,
    advanceMs(value: number) {
      now += value;
    },
    setHostConnected(value: boolean) {
      hostConnected = value;
    },
    now: () => now,
  };
}

type Harness = ReturnType<typeof createHarness>;

function seedPipeline(
  harness: Harness,
  stage: HandoffStage = "wave_exec",
  options: { routeKind?: HandoffPipelineRecord["routeKind"]; workType?: HandoffPipelineRecord["workType"] } = {},
): HandoffPipelineRecord {
  const task = (nodeId: string) => ({
    nodeId,
    title: "Invented " + nodeId,
    prompt: "Implement " + nodeId + ".",
    waveIndex: 0,
    ownsPaths: ["src/" + nodeId + ".ts"],
    dependsOn: [],
    workType: "backend" as const,
  });
  return harness.repo.createPipeline({
    runId: "run_invented_entry",
    projectId: "proj-invented",
    environmentId: "env-invented",
    workspaceRoot: "/invented/workspace",
    hostId: "host-invented",
    parentThreadId: "thr_parent_invented",
    routeKind: options.routeKind ?? "feature",
    workType: options.workType ?? "backend",
    title: "Invented entry point run",
    goal: "Verify stored retries with invented evidence.",
    qualityLoopMode: "blockers-only",
    maxFixRounds: 2,
    autoEscalateFailures: 2,
    maxParallelWorkers: 2,
    pilotFirstRequired: false,
    allowGreenAutoAdvance: true,
    stage,
    waveTasks: [task("peer-task"), task("owed-task")],
  });
}

function insertWorker(harness: Harness, pipeline: HandoffPipelineRecord, stageKey: string, threadId: string): void {
  harness.repo.insertStageThreadSync({
    pipelineId: pipeline.pipelineId,
    stage: "wave_exec",
    stageKey,
    threadId,
    role: "code-worker",
    modelRole: "code-worker",
    providerId: "invented-provider",
    model: "invented-model",
    waveIndex: 0,
    nodeId: stageKey.split(":")[2]!,
  });
}

type StoredState =
  | "pending spawn"
  | "infrastructure wait"
  | "nothing stored"
  | "failed with no stage record";

/** The run owes the owed-task worker; `stored` says what remembers that. */
function seedOwed(harness: Harness, pipeline: HandoffPipelineRecord, stored: Exclude<StoredState, "failed with no stage record">): void {
  if (stored !== "nothing stored") {
    insertWorker(harness, pipeline, OWED_KEY, "thr_owed_old");
    harness.repo.completeStageThread({ threadId: "thr_owed_old", status: "failed", error: HOST_LOST });
  }
  harness.advanceMs(1);
  if (stored === "pending spawn") {
    harness.repo.recordPendingSpawn({
      pipelineId: pipeline.pipelineId,
      stage: "wave_exec",
      stageKey: OWED_KEY + ":retry1",
      spec: {
        stage: "wave_exec",
        thread: {
          stageKey: OWED_KEY + ":retry1",
          threadKey: stableHandoffThreadKey(pipeline.pipelineId, OWED_KEY + ":retry1"),
          role: "code-worker",
          modelRole: "code-worker",
          title: "Invented owed retry",
          prompt: "Retry the invented slice.",
          waveIndex: 0,
          nodeId: "owed-task",
        },
      },
    });
  }
  if (stored === "infrastructure wait") {
    harness.repo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      infrastructureWaits: {
        [OWED_KEY]: { stageKey: OWED_KEY, stage: "wave_exec", kind: "host_offline", startedAt: harness.now() },
      },
    });
  }
}

type EntryPoint =
  | "thread idle"
  | "thread failed"
  | "thread archived"
  | "thread interrupted"
  | "reconcile sweep"
  | "infrastructure wait end"
  | "host work finished (stage0)"
  | "host work finished (content_ai_detect)"
  | "resume"
  | "retry"
  | "continue"
  | "advance";

const ALL_ENTRIES: readonly EntryPoint[] = [
  "thread idle",
  "thread failed",
  "thread archived",
  "thread interrupted",
  "reconcile sweep",
  "infrastructure wait end",
  "host work finished (stage0)",
  "host work finished (content_ai_detect)",
  "resume",
  "retry",
  "continue",
  "advance",
];

const ALL_STATES: readonly StoredState[] = [
  "pending spawn",
  "infrastructure wait",
  "nothing stored",
  "failed with no stage record",
];

async function enter(harness: Harness, pipeline: HandoffPipelineRecord, entry: EntryPoint): Promise<void> {
  const { driver, repo } = harness;
  const runId = pipeline.runId;
  const currentStatus = repo.getPipelineById(pipeline.pipelineId)?.status ?? pipeline.status;
  if (entry === "thread idle") {
    await driver.handleThreadIdle({ threadId: "thr_peer", lastAssistantText: PASS });
  } else if (entry === "thread failed") {
    await driver.handleThreadFailed({ threadId: "thr_peer", error: "invented worker crash" });
  } else if (entry === "thread archived") {
    await driver.handleThreadArchived({ threadId: "thr_peer" });
  } else if (entry === "thread interrupted") {
    await driver.handleThreadFailed({ threadId: "thr_peer", error: HOST_LOST });
  } else if (entry === "resume") {
    if (currentStatus !== "failed") {
      repo.updatePipelineState({ pipelineId: pipeline.pipelineId, status: "paused" });
    }
    await driver.pauseOrResume({ runId, action: "resume" });
  } else if (entry === "retry") {
    if (currentStatus !== "failed") {
      // A failed run has no running agents left.
      repo.completeStageThread({ threadId: "thr_peer", status: "completed", verdict: "pass" });
      repo.updatePipelineState({ pipelineId: pipeline.pipelineId, stage: "failed", status: "failed" });
    }
    await driver.pauseOrResume({ runId, action: "retry" });
  } else if (entry === "continue" || entry === "advance") {
    if (currentStatus !== "failed") {
      repo.updatePipelineState({ pipelineId: pipeline.pipelineId, status: "awaiting_human" });
    }
    if (entry === "continue") await driver.continuePipeline({ runId });
    else await driver.pauseOrResume({ runId, action: "advance" });
  } else if (entry === "infrastructure wait end") {
    harness.setHostConnected(false);
    await driver.reconcileRunningPipelines();
    harness.setHostConnected(true);
    await driver.reconcileRunningPipelines();
  } else {
    await driver.reconcileRunningPipelines();
  }
}

describe("v1.9.0 one gate for stored retries", () => {
  const matrix = ALL_ENTRIES.flatMap(entry =>
    ALL_STATES.map(stored => ({ entry, stored })));

  it.each(matrix)("$entry x $stored plans one agent for the current stage and loses no stored retry", async ({ entry, stored }) => {
    const isStage0 = entry === "host work finished (stage0)";
    const isContentDetect = entry === "host work finished (content_ai_detect)";
    const harness = createHarness({
      hostConnected: entry !== "infrastructure wait end",
      stage0Ok: isStage0 ? false : true,
      contentAiPassed: false,
    });
    try {
      if (stored === "failed with no stage record") {
        const pipeline = seedPipeline(harness, "spec_architect");
        harness.repo.updatePipelineState({ pipelineId: pipeline.pipelineId, stage: "failed", status: "failed" });
        await enter(harness, pipeline, entry);
        await harness.driver.reconcileRunningPipelines();

        const current = harness.repo.getPipelineById(pipeline.pipelineId)!;
        if (entry === "retry") {
          expect(harness.started).toHaveLength(1);
          expect(current.status).toBe("running");
          expect(current.stage).toBe("spec_architect");
          expect(harness.repo.listStageThreads(pipeline.pipelineId).every(row => row.stage === current.stage)).toBe(true);
        } else {
          expect(harness.attempts).toHaveLength(0);
          expect(current.status).toBe("failed");
        }
        return;
      }

      if (entry === "continue" || entry === "advance") {
        const pipeline = seedPipeline(harness, "spec_architect");
        if (stored === "pending spawn") {
          harness.repo.recordPendingSpawn({
            pipelineId: pipeline.pipelineId,
            stage: "spec_architect",
            stageKey: "spec_architect:r0",
            spec: {
              stage: "spec_architect",
              thread: {
                stageKey: "spec_architect:r0",
                threadKey: "invented-leftover",
                role: "pm-readonly",
                modelRole: "spec-architect",
                title: "Invented leftover",
                prompt: "Leftover.",
              },
            },
          });
        } else if (stored === "infrastructure wait") {
          harness.repo.insertStageThreadSync({
            pipelineId: pipeline.pipelineId,
            stage: "spec_architect",
            stageKey: "spec_architect:r0",
            threadId: "thr_spec_old",
            role: "pm-readonly",
            modelRole: "spec-architect",
            providerId: "invented-provider",
            model: "invented-model",
          });
          harness.repo.completeStageThread({ threadId: "thr_spec_old", status: "failed", error: HOST_LOST });
          harness.repo.updatePipelineState({
            pipelineId: pipeline.pipelineId,
            infrastructureWaits: {
              "spec_architect:r0": {
                stageKey: "spec_architect:r0",
                stage: "spec_architect",
                kind: "host_offline",
                startedAt: harness.now(),
              },
            },
          });
        }
        await enter(harness, pipeline, entry);
        await harness.driver.reconcileRunningPipelines();

        const current = harness.repo.getPipelineById(pipeline.pipelineId)!;
        const running = harness.repo.listStageThreads(pipeline.pipelineId).filter(row => row.status === "running");
        expect(harness.started).toHaveLength(1);
        expect(running).toHaveLength(1);
        expect(running[0]?.stage).toBe(current.stage);
        expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toEqual([]);
        expect(current.infrastructureWaits).toEqual({});
        return;
      }

      if (isStage0) {
        const pipeline = seedPipeline(harness, "stage0_verify");
        const hostThreadId = "host-stage0:" + pipeline.pipelineId + ":stage0_verify:r0";
        harness.repo.insertStageThreadSync({
          pipelineId: pipeline.pipelineId,
          stage: "stage0_verify",
          stageKey: "stage0_verify:r0",
          threadId: hostThreadId,
          role: "host",
          modelRole: "stage0-zero-llm",
          providerId: null,
          model: null,
          waveIndex: 0,
          nodeId: null,
        });
        if (stored === "pending spawn") {
          harness.repo.recordPendingSpawn({
            pipelineId: pipeline.pipelineId,
            stage: "stage0_verify",
            stageKey: "stage0_verify:r0:owed",
            spec: {
              stage: "stage0_verify",
              thread: {
                stageKey: "stage0_verify:r0:owed",
                threadKey: stableHandoffThreadKey(pipeline.pipelineId, "stage0_verify:r0:owed"),
                role: "code-worker",
                modelRole: "code-worker",
                title: "Invented owed host retry",
                prompt: "Retry owed slice.",
              },
            },
          });
        } else if (stored === "infrastructure wait") {
          harness.repo.completeStageThread({ threadId: hostThreadId, status: "completed", verdict: "fail", error: "stage0_infrastructure_wait" });
          harness.repo.updatePipelineState({
            pipelineId: pipeline.pipelineId,
            infrastructureWaits: {
              "stage0_verify:r0": {
                stageKey: "stage0_verify:r0",
                stage: "stage0_verify",
                kind: "host_offline",
                startedAt: harness.now(),
              },
            },
          });
        }
        await enter(harness, pipeline, entry);
        await harness.driver.reconcileRunningPipelines();

        const current = harness.repo.getPipelineById(pipeline.pipelineId)!;
        const running = harness.repo.listStageThreads(pipeline.pipelineId).filter(row => row.status === "running");
        expect(harness.started).toHaveLength(1);
        if (stored === "pending spawn") {
          expect(String(harness.started[0]?.title)).toMatch(/owed/i);
        }
        expect(running.every(row => row.stage === current.stage)).toBe(true);
        expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toEqual([]);
        expect(current.infrastructureWaits).toEqual({});
        return;
      }

      if (isContentDetect) {
        const pipeline = seedPipeline(harness, "content_ai_detect", { routeKind: "docs", workType: "content-post" });
        const hostThreadId = "content-ai-detect:" + pipeline.pipelineId + ":content_ai_detect:r0";
        harness.repo.insertStageThreadSync({
          pipelineId: pipeline.pipelineId,
          stage: "content_ai_detect",
          stageKey: "content_ai_detect:r0",
          threadId: hostThreadId,
          role: "host",
          modelRole: "deterministic-ai-slop",
          providerId: null,
          model: null,
        });
        if (stored === "pending spawn") {
          harness.repo.recordPendingSpawn({
            pipelineId: pipeline.pipelineId,
            stage: "content_ai_detect",
            stageKey: "content_ai_detect:r0:owed",
            spec: {
              stage: "content_ai_detect",
              thread: {
                stageKey: "content_ai_detect:r0:owed",
                threadKey: stableHandoffThreadKey(pipeline.pipelineId, "content_ai_detect:r0:owed"),
                role: "docs-writer",
                modelRole: "content-writer",
                title: "Invented owed content retry",
                prompt: "Retry owed content.",
              },
            },
          });
        } else if (stored === "infrastructure wait") {
          // A wait from the left content_draft stage must clear without restarting the old writer.
          harness.repo.updatePipelineState({
            pipelineId: pipeline.pipelineId,
            infrastructureWaits: {
              "content_draft:r0": {
                stageKey: "content_draft:r0",
                stage: "content_draft",
                kind: "host_offline",
                startedAt: harness.now(),
              },
            },
          });
        }
        await enter(harness, pipeline, entry);
        await harness.driver.reconcileRunningPipelines();

        const current = harness.repo.getPipelineById(pipeline.pipelineId)!;
        const running = harness.repo.listStageThreads(pipeline.pipelineId).filter(row => row.status === "running");
        expect(harness.started).toHaveLength(1);
        if (stored === "pending spawn") {
          expect(String(harness.started[0]?.title)).toMatch(/owed/i);
        }
        expect(running.every(row => row.stage === current.stage)).toBe(true);
        expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toEqual([]);
        expect(current.infrastructureWaits).toEqual({});
        return;
      }

      // Running wave_exec entries: peer worker runs and produces thread events while owed-task is owed.
      const pipeline = seedPipeline(harness);
      insertWorker(harness, pipeline, PEER_KEY, "thr_peer");
      seedOwed(harness, pipeline, stored);
      if (entry === "infrastructure wait end" && stored === "infrastructure wait") {
        await harness.driver.reconcileRunningPipelines();
        expect(harness.started).toHaveLength(0);
      }
      await enter(harness, pipeline, entry);
      await harness.driver.reconcileRunningPipelines();

      const owed = harness.started.filter(spawn => String(spawn.title).match(/owed/i) !== null);
      const current = harness.repo.getPipelineById(pipeline.pipelineId)!;
      const running = harness.repo.listStageThreads(pipeline.pipelineId).filter(row => row.status === "running");
      // With nothing stored the records alone decide which single agent comes next (a repair
      // agent after a failed peer); with something stored it must be the owed worker.
      if (stored !== "nothing stored") expect(owed).toHaveLength(1);
      expect(running.every(row => row.stage === current.stage)).toBe(true);
      expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toEqual([]);
      expect(current.infrastructureWaits).toEqual({});
      // An interrupted peer also gets its own replacement; nothing else may start.
      expect(harness.started).toHaveLength(entry === "thread interrupted" ? 2 : 1);
    } finally {
      harness.db.close();
    }
  });

  it("advance refused on infrastructure_offline preserves stored retries and waits", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, "wave_exec");
      seedOwed(harness, pipeline, "pending spawn");
      harness.repo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        status: "awaiting_human",
        humanStopReason: "infrastructure_offline",
        infrastructureWaits: {
          [OWED_KEY]: { stageKey: OWED_KEY, stage: "wave_exec", kind: "host_offline", startedAt: harness.now() },
        },
      });

      const res = await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "advance" });

      expect(res.ok).toBe(false);
      expect(harness.started).toHaveLength(0);
      expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toHaveLength(1);
      expect(Object.keys(harness.repo.getPipelineById(pipeline.pipelineId)?.infrastructureWaits ?? {})).toEqual([OWED_KEY]);
    } finally {
      harness.db.close();
    }
  });

  it("retry restarts the first agent of a run whose first spawn used up its attempts", async () => {
    const harness = createHarness({ throwOn: attempt => attempt <= 4 });
    try {
      await harness.driver.startPipeline({
        runId: "run_invented_first_spawn",
        projectId: "proj-invented",
        parentThreadId: "thr_parent_invented",
        title: "Invented first spawn run",
        goal: "Add an invented export endpoint with tests.",
        routeKind: "feature",
        workType: "backend",
      }).catch(() => undefined);
      expect(harness.attempts).toHaveLength(1);
      for (const pause of [0, 5 * 60_000, 15 * 60_000]) {
        harness.advanceMs(pause);
        await harness.driver.reconcileRunningPipelines();
      }
      const failed = harness.driver.listPipelines({}).at(0)!;
      expect(failed.status).toBe("failed");
      expect(failed.failedStage).not.toBeNull();
      expect(harness.started).toHaveLength(0);

      const retried = await harness.driver.pauseOrResume({ runId: failed.runId, action: "retry" });
      expect(retried.ok).toBe(true);
      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]?.threadKey).toBe(harness.attempts[0]?.threadKey);
      expect(retried.pipeline).toMatchObject({ status: "running", stage: failed.failedStage });
    } finally {
      harness.db.close();
    }
  });

  it("retry starts the stored stage when a failed run has neither records nor intents", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness, "wave_exec");
      harness.repo.updatePipelineState({ pipelineId: pipeline.pipelineId, stage: "failed", status: "failed" });
      const retried = await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "retry" });
      expect(retried.pipeline).toMatchObject({ status: "running", stage: "wave_exec" });
      expect(harness.started).toHaveLength(2);
    } finally {
      harness.db.close();
    }
  });

  it("pause and resume keeps a stored transient retry instead of planning a closing fixer", async () => {
    const harness = createHarness({ throwOn: attempt => attempt === 1 });
    try {
      const pipeline = seedPipeline(harness);
      insertWorker(harness, pipeline, PEER_KEY, "thr_peer");
      harness.repo.completeStageThread({ threadId: "thr_peer", status: "completed", verdict: "pass" });
      insertWorker(harness, pipeline, OWED_KEY, "thr_owed");
      await harness.driver.handleThreadFailed({ threadId: "thr_owed", error: "429 rate limit" })
        .catch(() => undefined);
      await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "pause" });
      await harness.driver.pauseOrResume({ runId: pipeline.runId, action: "resume" });

      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]?.threadKey).toBe(harness.attempts[0]?.threadKey);
      expect(harness.repo.getPipelineById(pipeline.pipelineId)?.stage).toBe("wave_exec");
    } finally {
      harness.db.close();
    }
  });

  it("does not restore the old worker's wait when the fixer past the interruption limit fails to spawn", async () => {
    const harness = createHarness({ throwOn: attempt => attempt === 1 });
    try {
      const pipeline = seedPipeline(harness);
      insertWorker(harness, pipeline, PEER_KEY, "thr_peer");
      harness.repo.completeStageThread({ threadId: "thr_peer", status: "completed", verdict: "pass" });
      insertWorker(harness, pipeline, OWED_KEY, "thr_owed");
      harness.repo.updatePipelineState({
        pipelineId: pipeline.pipelineId,
        infrastructureInterruptionCounts: { [OWED_KEY]: 3 },
      });
      // Not a transient retry candidate once both retry keys are used.
      for (const suffix of [":retry1", ":retry2"]) {
        insertWorker(harness, pipeline, OWED_KEY + suffix, "thr_owed" + suffix);
        if (suffix === ":retry1") {
          harness.repo.completeStageThread({ threadId: "thr_owed" + suffix, status: "failed", error: HOST_LOST });
        }
      }
      harness.repo.completeStageThread({ threadId: "thr_owed", status: "failed", error: HOST_LOST });
      await harness.driver.handleThreadFailed({ threadId: "thr_owed:retry2", error: HOST_LOST });

      const after = harness.repo.getPipelineById(pipeline.pipelineId)!;
      expect(after.stage).toBe("fixer");
      expect(after.infrastructureWaits).toEqual({});

      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();
      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]?.threadKey).toBe(harness.attempts[0]?.threadKey);
      expect(harness.repo.listStageThreads(pipeline.pipelineId).find(row => row.status === "running")?.stage)
        .toBe("fixer");
    } finally {
      harness.db.close();
    }
  });

  /** The peer worker has used up its interruption limit and both retry keys. */
  function insertExhaustedPeer(harness: Harness, pipeline: HandoffPipelineRecord): void {
    for (const suffix of ["", ":retry1"]) {
      insertWorker(harness, pipeline, PEER_KEY + suffix, "thr_peer_old" + suffix);
      harness.repo.completeStageThread({ threadId: "thr_peer_old" + suffix, status: "failed", error: HOST_LOST });
    }
    insertWorker(harness, pipeline, PEER_KEY + ":retry2", "thr_peer");
    harness.repo.updatePipelineState({
      pipelineId: pipeline.pipelineId,
      infrastructureInterruptionCounts: { [PEER_KEY]: 3 },
    });
  }

  it.each([
    { replay: "succeeds", failures: 1 },
    { replay: "fails once more", failures: 2 },
  ])("a fourth interruption of a peer keeps another worker's stored retry (replay $replay)", async ({ failures }) => {
    const harness = createHarness({ throwOn: attempt => attempt <= failures });
    try {
      const pipeline = seedPipeline(harness);
      insertExhaustedPeer(harness, pipeline);
      insertWorker(harness, pipeline, OWED_KEY, "thr_owed");
      await harness.driver.handleThreadFailed({ threadId: "thr_owed", error: "429 rate limit" })
        .catch(() => undefined);
      expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toHaveLength(1);

      await harness.driver.handleThreadFailed({ threadId: "thr_peer", error: HOST_LOST });
      harness.advanceMs(5 * 60_000);
      await harness.driver.reconcileRunningPipelines();

      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]?.threadKey).toBe(harness.attempts[0]?.threadKey);
      expect(harness.repo.getPipelineById(pipeline.pipelineId)?.stage).toBe("wave_exec");
      expect(harness.repo.listPendingSpawns(pipeline.pipelineId)).toEqual([]);
    } finally {
      harness.db.close();
    }
  });

  it("a fourth interruption of a peer does not start a fixer over another worker's host wait", async () => {
    const harness = createHarness();
    try {
      const pipeline = seedPipeline(harness);
      insertExhaustedPeer(harness, pipeline);
      seedOwed(harness, pipeline, "infrastructure wait");

      await harness.driver.handleThreadFailed({ threadId: "thr_peer", error: HOST_LOST });

      const after = harness.repo.getPipelineById(pipeline.pipelineId)!;
      expect(harness.started).toHaveLength(0);
      expect(after.stage).toBe("wave_exec");
      expect(Object.keys(after.infrastructureWaits ?? {})).toEqual([OWED_KEY]);
      expect(after.infrastructureInterruptionCounts?.[PEER_KEY]).toBe(4);
    } finally {
      harness.db.close();
    }
  });

  it.each(["reconcile sweep", "resume"] as const)(
    "%s does not restart a worker from a wait stored for a stage the run already left",
    async (entry) => {
      const harness = createHarness();
      try {
        const pipeline = seedPipeline(harness, "fixer");
        seedOwed(harness, pipeline, "infrastructure wait");
        harness.repo.insertStageThreadSync({
          pipelineId: pipeline.pipelineId,
          stage: "fixer",
          stageKey: "fixer:r0",
          threadId: "thr_fixer",
          role: "code-worker",
          modelRole: "code-worker",
          providerId: "invented-provider",
          model: "invented-model",
          waveIndex: 0,
          nodeId: null,
        });
        harness.repo.updatePipelineState({
          pipelineId: pipeline.pipelineId,
          infrastructureInterruptionCounts: { [OWED_KEY]: 4 },
        });

        await enter(harness, pipeline, entry);

        expect(harness.attempts).toHaveLength(0);
        const after = harness.repo.getPipelineById(pipeline.pipelineId)!;
        expect(after.stage).toBe("fixer");
        expect(after.infrastructureWaits).toEqual({});

        // The stale wait must not hold the current stage's result either.
        await harness.driver.handleThreadIdle({ threadId: "thr_fixer", lastAssistantText: PASS });
        expect(harness.repo.getPipelineById(pipeline.pipelineId)!.stage).not.toBe("fixer");
      } finally {
        harness.db.close();
      }
    },
  );
});
