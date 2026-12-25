// @vitest-environment jsdom
import Database from "better-sqlite3";
import { createElement } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { runWorkspaceSchema } from "@/src/contracts/run-workspace-schemas";
import { createCoreBridgeService, type CoreBridgeService } from "@/src/modules/core-bridge/server";
import {
  createV2DriverService,
  createV2LessonsService,
  createV2LessonsSqliteRepo,
  createV2RpcHandlers,
  createV2RunsSqliteRepo,
  registerV2Tools,
  v2RunCopies,
  type V2Bridge,
} from "@/src/modules/execution-pool/server";
import { DEFAULT_ORCHESTRATOR_SETTINGS } from "@/src/modules/pm-room/server";
import { ALL_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";
import { sectionFrom } from "@/src/shared/sections";

const mockRpcCall = vi.fn();
const realtimeListeners: Array<(payload: unknown) => void> = [];

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({ call: mockRpcCall }),
  useRealtime: (_channel: string, listener: (payload: unknown) => void) => {
    realtimeListeners.push(listener);
  },
  useRealtimeConnectionState: () => "connected",
}));

import { changesV2Runs, GraphOrchDirectiveCard } from "@/src/modules/pm-room/ui";

function makeInMemoryBb(): { db: Database.Database; bb: BbPluginApi } {
  const db = new Database(":memory:");
  for (const sql of ALL_MIGRATION_STATEMENTS) db.exec(sql);
  const bb = {
    storage: {
      database: () => db,
      kv: { list: async () => [] },
      migrate: (target: Database.Database, statements: readonly string[]) => {
        for (const s of statements) target.exec(s);
      },
    },
  } as unknown as BbPluginApi;
  return { db, bb };
}

interface HarnessOptions {
  threads?: Record<string, unknown>;
  readOwnerWords?: V2Bridge["readOwnerWords"];
  inspectThreadCompletion?: V2Bridge["inspectThreadCompletion"];
  resolveThreadWorkspace?: V2Bridge["resolveThreadWorkspace"];
  resolveEnvironmentWorkspace?: V2Bridge["resolveEnvironmentWorkspace"];
  locateProjectFolder?: V2Bridge["locateProjectFolder"];
  stage0Execute?: () => Promise<{ ok: boolean; summary?: string; blockers?: string[] }>;
}

function createHarness(options: HarnessOptions = {}) {
  const { db, bb } = makeInMemoryBb();
  let now = 1_700_000_000_000;
  const nowFn = () => (now += 1_000);
  const setNow = (value: number) => {
    now = value;
  };
  const runsRepo = createV2RunsSqliteRepo(bb, { db, nowFn });
  const lessonsRepo = createV2LessonsSqliteRepo(bb, { db, nowFn });
  const lessonsService = createV2LessonsService({
    lessons: lessonsRepo,
    mirror: {
      appendProjectLesson: async () => ({ ok: true, error: null, written: true }),
    },
  });

  const spawned: Array<{ threadId: string; role: string; title: string }> = [];
  const continued: Array<{ threadId: string; text: string }> = [];
  const publishedEvents: Array<{ channel: string; payload: unknown }> = [];
  const releaseRequests: string[] = [];
  const preparedCalls: Array<{ sourcePath: string | null; hostId: string | null }> = [];
  const findSectionCalls: Array<{ projectId: string; workspaceRoot?: string; hostId?: string }> = [];
  const locateProjectFolderCalls: Array<{ projectId: string; folder: string | null; hostId: string | null; environmentId?: string | null }> = [];

  const defaultInspect: V2Bridge["inspectThreadCompletion"] = async ({ threadId }) => ({
    threadId,
    state: "idle",
    output: "Done.",
    error: null,
  });

  if (options.threads) Object.defineProperty(bb, "sdk", { value: { threads: options.threads } });
  const bridge: V2Bridge = {
    ...(options.threads ? createCoreBridgeService(bb) : {}),
    spawnRoleThread: async (params) => {
      const threadId = `thr-agent-${spawned.length + 1}`;
      spawned.push({ threadId, role: params.role, title: params.title });
      return {
        ok: true,
        role: params.role,
        threadId,
        reused: false,
        policyEnforcement: "stock-advisory",
        via: "stock-sqlite-key",
      };
    },
    continueThread: async (params) => {
      continued.push({ threadId: params.threadId, text: params.text });
      return true;
    },
    inspectThreadCompletion: async (params) =>
      (options.inspectThreadCompletion ?? defaultInspect)(params),
    notifyThread: async () => ({ delivered: true, via: "vk-system-notice" }),
    readOwnerWords: async (params) =>
      options.readOwnerWords ? options.readOwnerWords(params) : [],
    publishRealtime: (channel, payload) => {
      publishedEvents.push({ channel, payload });
    },
    beginOperation: () => () => undefined,
    resolveThreadWorkspace: async (params) =>
      options.resolveThreadWorkspace
        ? options.resolveThreadWorkspace(params)
        : {
            threadId: params.threadId,
            projectId: "proj-1",
            environmentId: "env-1",
            workspacePath: "/work/repo",
            hostId: "host-1",
            isGitRepo: true,
            branchName: "main",
          },
    resolveEnvironmentWorkspace: async (params) =>
      options.resolveEnvironmentWorkspace
        ? options.resolveEnvironmentWorkspace(params)
        : {
            environmentId: params.environmentId,
            projectId: "proj-1",
            workspacePath: "/work/repo",
            hostId: "host-1",
          },
    locateProjectFolder: async (params) => {
      locateProjectFolderCalls.push(params);
      return options.locateProjectFolder
        ? options.locateProjectFolder(params)
        : {
            projectId: "proj-1",
            workspacePath: "/work/repo",
            hostId: "host-1",
            environmentId: "env-1",
          };
    },
  };

  const driver = createV2DriverService({
    runs: runsRepo,
    bridge,
    checks: {
      execute: async () =>
        options.stage0Execute
          ? options.stage0Execute()
          : { ok: true, summary: "Stage-0 passed" },
    },
    delivery: {
      deliverAndCleanup: async () => ({
        ok: true,
        skipped: false,
        branchName: "feat/app",
        baseBranch: "main",
        commitSha: "b".repeat(40),
        pushed: true,
        prUrl: "https://github.com/org/repo/pull/1",
        prCommented: true,
        mergedToBase: false,
        branchDeleted: false,
        worktreeCleaned: true,
        summary: "Delivered PR #1",
      }),
    },
    release: {
      release: async () => ({ ok: true, behind: null }),
    },
    workspace: {
      prepare: async (input) => {
        preparedCalls.push({ sourcePath: input.sourcePath, hostId: input.hostId });
        return {
          kind: "ready",
          own: { environmentId: "env-copy", workspacePath: "/work/copy", hostId: input.hostId ?? "host-1" },
          runWorkspace: runWorkspaceSchema.parse({
            mode: "own",
            sourcePath: input.sourcePath ?? "/work/repo",
            baseCommit: "a".repeat(40),
            startBranch: "main",
          }),
        };
      },
      restoreReviewedFiles: async () => ({ files: [], savedAs: null }),
      release: async (target) => {
        releaseRequests.push(target.runId);
        return { released: true, reason: null };
      },
      releaseFinished: async () => ({
        scanned: 0,
        cleaned: 0,
        keptActive: 0,
        cleanedEnvironmentIds: [],
        errors: [],
      }),
    },
    lessons: lessonsService,
    settings: {
      getSettings: async () => ({
        ...DEFAULT_ORCHESTRATOR_SETTINGS,
        roleModels: {
          planner: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
          coder: { providerId: "google", model: "gemini-4-hydrogen", reasoningLevel: "medium" },
          critic: { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "medium" },
          "fixer-strong": { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high" },
        },
        buildFixAttempts: 2,
        reviewFixAttempts: 1,
        strongFixAttempts: 1,
      }),
    },
    models: {
      fillOpenRoles: async (chosen) => chosen,
    },
    sections: {
      findSection: async (input) => {
        findSectionCalls.push(input);
        return sectionFrom("proj-1", input.hostId ?? "host-1", {
          folder: input.workspaceRoot ?? "/work/repo",
          top: "/work/repo",
        });
      },
    },
    nowFn,
  });

  const coreBridgeService = {
    beginOperation: () => () => undefined,
  } as unknown as CoreBridgeService;

  return {
    db,
    bb,
    runsRepo,
    lessonsService,
    driver,
    bridge,
    coreBridgeService,
    spawned,
    continued,
    publishedEvents,
    releaseRequests,
    preparedCalls,
    findSectionCalls,
    locateProjectFolderCalls,
    setNow,
  };
}

function seedWriter(h: ReturnType<typeof createHarness>) {
  const runId = "run-recovered";
  h.runsRepo.createRun({
    runId, projectId: "proj-1", parentThreadId: "thr-owner", environmentId: "env-copy", hostId: "host-1",
    workspaceRoot: "/work/copy", title: "Two slices", goal: "Build core and UI", status: "running", stage: "code_slices",
    slices: ["core", "ui"].map((id) => ({
      id, title: id, task: "Build " + id, ownsPaths: ["src/" + id + ".ts"], dependsOn: [], doneWhen: ["ok"],
    })),
  });
  return {
    runId, stageKey: "code:s-core-1", stage: "code", sliceId: "core", role: "coder",
    providerId: "google", model: "gemini-4-hydrogen",
  } as const;
}

describe("v2 verification blocker regressions", () => {
  it.each(["immediate", "offline", "unavailable"])("spawn-ack-loss: keeps one writer when lookup is %s", async (lookup) => {
    const writers = new Map<string, string>();
    let offline = lookup === "offline";
    const h = createHarness({
      threads: {
        list: async () => {
          if (offline) throw new Error("offline");
          return Array.from(writers, ([threadKey, id]) => ({ id, pluginMetadata: { threadKey, role: "code-worker" } }));
        },
      },
      inspectThreadCompletion: async ({ threadId }) => ({ threadId, state: "running", output: null, error: null }),
    });
    try {
      const { runId } = seedWriter(h);
      h.runsRepo.journalStage({
        runId, stageKey: "plan:p-1", stage: "plan", role: "planner", status: "completed", verdict: "pass",
        result: { status: "pass", summary: "Planned", slices: h.runsRepo.getRun(runId)!.slices },
      });
      const coders = () => h.runsRepo.listStages(runId).filter((stage) => stage.stage === "code");
      const recover = h.bridge.recoverRoleThread!;
      if (lookup === "unavailable") delete h.bridge.recoverRoleThread;
      const spawn = vi.spyOn(h.bridge, "spawnRoleThread").mockImplementation(async ({ threadKey }) => {
        if (!writers.has(threadKey)) writers.set(threadKey, "writer-" + (writers.size + 1));
        throw new Error("Lost spawn acknowledgement");
      });
      // A rejected request followed by a successful start with a lost reply exhausts both attempts.
      if (lookup === "immediate") spawn.mockRejectedValueOnce(new Error("Request rejected"));

      await h.driver.reconcileRunningRuns();
      expect(spawn.mock.calls[0]?.[0].role).toBe("code-worker");
      expect([...writers.values()]).toEqual(["writer-1"]);
      if (lookup !== "immediate") {
        await h.driver.reconcileRunningRuns();
        expect(coders()).toMatchObject([{
          status: "pending_spawn", pendingSpawn: { spec: { threadKey: [...writers.keys()][0] } },
        }]);
        offline = false;
        h.bridge.recoverRoleThread = recover;
      }
      await h.driver.reconcileRunningRuns();
      expect(coders()).toMatchObject([{
        status: "running", threadId: "writer-1", pendingSpawn: null,
      }]);
      expect(spawn).toHaveBeenCalledTimes(lookup === "immediate" ? 2 : 1);
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-identical-fresh-warm-reply: reruns Stage-0 when the author repeats a pass after the repair started", async () => {
    const threadId = "thr-author";
    const output = "V2_STATUS: pass\nV2_SUMMARY: Done";
    const events: Array<{ type: string; createdAt: number; scope: { kind: string; turnId: string }; data: object }> = [];
    const scope = { kind: "turn", turnId: "repair" };
    const bridge = createCoreBridgeService({
      sdk: { threads: {
        get: async () => ({ status: "idle" }),
        output: async () => ({ output }),
        events: { list: async ({ types }: { types?: string[] }) => events.filter(e => !types || types.includes(e.type)) },
      } },
      onDispose: () => undefined,
    } as unknown as BbPluginApi);
    const stage0Execute = vi.fn(async () => ({ ok: true, summary: "Build passed" }));
    const h = createHarness({ stage0Execute, inspectThreadCompletion: params => bridge.inspectThreadCompletion(params) });
    try {
      const code = seedWriter(h);
      const { runId } = code;
      h.runsRepo.journalStage({ ...code, threadId, status: "completed", verdict: "pass", summary: "Done" });
      h.runsRepo.journalStage({
        runId, stageKey: "stage0:s-core-1", stage: "stage0", sliceId: "core", role: "program",
        status: "completed", verdict: "fail", data: { blockers: ["Build failed"] },
      });
      await h.driver.reconcileRunningRuns();
      expect(h.continued).toMatchObject([{ threadId }]);
      const repair = h.runsRepo.listStages(runId).find((s) => s.stage === "build_fix")!;
      events.unshift({ type: "turn/started", createdAt: repair.createdAt + 1, scope, data: {} });
      await h.driver.reconcileRunningRuns();
      expect(stage0Execute).not.toHaveBeenCalled();

      const message = { type: "item/completed", createdAt: repair.createdAt + 2, scope, data: { item: { type: "agentMessage", text: output } } };
      const end = { type: "turn/completed", createdAt: repair.createdAt + 3, scope, data: { status: "completed" } };
      for (const [completion, answer] of [
        [{ ...end, data: { status: "interrupted" } }, message],
        [end, { ...message, scope: { ...scope, turnId: "previous" } }],
        [end, { ...message, createdAt: repair.createdAt }],
      ] as const) {
        events.splice(0, events.length, completion, answer);
        await h.driver.reconcileRunningRuns();
        expect(stage0Execute).not.toHaveBeenCalled();
      }

      events.splice(0, events.length, end, message);
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.runsRepo.getStage(runId, repair.stageKey)).toMatchObject({ status: "completed", verdict: "pass", threadId });
      expect(stage0Execute).toHaveBeenCalledTimes(1);
    } finally {
      h.db.close();
    }
  });

  it.each(["text", "form"])("verify-v2-stale-warm-result: waits for new %s without an activity timestamp", async (source) => {
    const threadId = "thr-author";
    const old = "V2_STATUS: pass\nV2_SUMMARY: OLD CODE RESULT";
    let output = old;
    const h = createHarness({
      inspectThreadCompletion: async ({ threadId }) => ({ threadId, state: "idle", output, error: null, lastActivityAt: null }),
    });
    try {
      const code = seedWriter(h);
      const { runId } = code;
      h.runsRepo.journalStage({ ...code, threadId, status: "completed", verdict: "pass", summary: "Code complete" });
      h.runsRepo.journalStage({
        runId, stageKey: "stage0:s-core-1", stage: "stage0", sliceId: "core", role: "program",
        status: "completed", verdict: "fail", data: { blockers: ["Build failed"] },
      });
      await h.driver.reconcileRunningRuns();
      expect(h.continued).toHaveLength(1);
      const repair = () => h.runsRepo.listStages(runId).find((s) => s.stage === "build_fix");
      await h.driver.reconcileRunningRuns();
      await h.driver.handleThreadIdle(threadId, old);
      await h.driver.settled();
      expect(repair()).toMatchObject({ status: "running", verdict: null });
      expect(h.spawned).toHaveLength(0);

      if (source === "text") output = "V2_STATUS: pass\nV2_SUMMARY: Fixed build";
      else expect((await h.driver.submitStageResult(threadId, { status: "pass", summary: "Fixed build" })).ok).toBe(true);
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(repair()).toMatchObject({ status: "completed", verdict: "pass", summary: "Fixed build" });
      expect(h.spawned).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  it.each([
    { action: "pause", confirmed: true },
    { action: "pause", confirmed: false },
    { action: "close", confirmed: false },
  ])("verify-v2-pending-spawn-pause-orphan: $action recovers a chat before its key was saved (stop confirmed: $confirmed)", async ({ action, confirmed }) => {
    const threadId = "thr-lost";
    let readable = confirmed;
    const stop = vi.fn();
    const h = createHarness({
      threads: {
        list: async () => {
          if (!readable) throw new Error("offline");
          return [{ id: threadId, pluginMetadata: { threadKey: "go2:run-recovered:code:s-core-1", role: "code-worker" } }];
        },
      },
      inspectThreadCompletion: async ({ threadId, stopIfActive }) => {
        if (stopIfActive) stop(threadId);
        return {
          threadId, state: confirmed ? "idle" : "running", output: null, error: null,
          stopAttempted: stopIfActive === true, stopConfirmed: confirmed,
        };
      },
    });
    try {
      const code = seedWriter(h);
      const { runId, stageKey } = code;
      h.runsRepo.journalStage({
        ...code, status: "pending_spawn", pendingSpawn: {
          way: "spawn", requestedAt: 1_700_000_000_000,
          spec: {
            threadKey: "go2:" + runId + ":" + stageKey, projectId: "proj-1", role: "code-worker",
            title: "Coder", prompt: "Build core", access: "change", extraMetadata: {},
          },
        },
      });
      expect((await h.driver.controlRun({ runId, action }, "ui_owner_click")).ok).toBe(true);
      if (!readable) {
        expect(h.runsRepo.getStage(runId, stageKey)?.status).toBe("pending_spawn");
        readable = true;
        await h.driver.reconcileRunningRuns();
      }
      expect(stop).toHaveBeenCalledWith(threadId);
      expect(h.runsRepo.getStage(runId, stageKey)).toMatchObject({ threadId, status: confirmed ? "cancelled" : "running" });
      expect(h.spawned).toHaveLength(0);
      if (action === "pause") {
        expect((await h.driver.controlRun({ runId, action: "resume" }, "ui_owner_click")).ok).toBe(true);
      }
      await h.driver.settled();
      expect(h.spawned).toHaveLength(confirmed ? 1 : 0);
    } finally {
      h.db.close();
    }
  });

  afterEach(() => {
    mockRpcCall.mockReset();
    realtimeListeners.length = 0;
  });

  it("verify-v2-start-thread-binding: binds graph_orchestrator_run_start to the actual calling chat and prevents threadId spoofing past awaiting_human", async () => {
    const h = createHarness({
      readOwnerWords: async () => [{ at: 1_000, text: "earlier owner word" }],
    });
    try {
      h.runsRepo.createRun({
        runId: "run-stopped-1",
        projectId: "proj-1",
        parentThreadId: "thr-stopped",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        title: "Stopped run",
        goal: "Fix bug",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 5_000,
        stopReason: "review_limit",
      });

      const registeredTools = new Map<string, (params: unknown, ctx?: Record<string, unknown>) => Promise<string>>();
      const fakeBb = {
        ...h.bb,
        agents: {
          registerTool: (def: { name: string; execute: (params: unknown, ctx?: Record<string, unknown>) => Promise<string> }) => {
            registeredTools.set(def.name, def.execute);
          },
        },
      } as unknown as BbPluginApi;

      registerV2Tools(fakeBb, {
        driver: h.driver,
        lessons: h.lessonsService,
        coreBridgeService: h.coreBridgeService,
      });

      const runStartTool = registeredTools.get("graph_orchestrator_run_start")!;
      // Spoofing another threadId from the stopped chat MUST still hit the stopped chat's owner gate
      const spoofedRaw = await runStartTool(
        {
          runId: "run-spoofed-1",
          projectId: "proj-1",
          threadId: "thr-other-clean-chat",
          title: "Sneaky restart",
          goal: "Bypass owner wait",
        },
        { threadId: "thr-stopped" },
      );
      const spoofed = JSON.parse(spoofedRaw) as { ok: boolean; reasonCode: string };
      expect(spoofed.ok).toBe(false);
      expect(spoofed.reasonCode).toBe("owner_answer_required");

      // Without any ctx.threadId, agent-supplied threadId MUST NOT bypass project-wide stopped runs
      const noCtxRaw = await runStartTool(
        {
          runId: "run-spoofed-2",
          projectId: "proj-1",
          threadId: "thr-other-clean-chat",
          title: "Sneaky restart without ctx",
          goal: "Bypass owner wait",
        },
        {},
      );
      const noCtx = JSON.parse(noCtxRaw) as { ok: boolean; reasonCode: string };
      expect(noCtx.ok).toBe(false);
      expect(noCtx.reasonCode).toBe("owner_answer_required");

      // From an actually different clean chat, parentThreadId MUST be bound to ctx.threadId, never params.threadId
      const cleanRaw = await runStartTool(
        {
          runId: "run-clean-1",
          projectId: "proj-1",
          threadId: "thr-forged",
          title: "Clean chat run",
          goal: "Start from clean chat",
        },
        { threadId: "thr-clean" },
      );
      const clean = JSON.parse(cleanRaw) as { ok: boolean; run: { parentThreadId: string | null } | null };
      expect(clean.ok).toBe(true);
      expect(clean.run?.parentThreadId).toBe("thr-clean");
      await h.driver.settled();
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-stock-rpc-owner-proof: does not grant ui_owner_click to unproven stock client callers in v2ControlRun, v2StartRun, or v2ReleaseRun", async () => {
    let latestOwnerMessageAt: number | null = 2_000;
    const h = createHarness({
      readOwnerWords: async () =>
        latestOwnerMessageAt === null ? [] : [{ at: latestOwnerMessageAt, text: "owner says" }],
    });
    try {
      h.runsRepo.createRun({
        runId: "run-awaiting",
        projectId: "proj-1",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        title: "Waiting run",
        goal: "Needs owner",
        status: "awaiting_human",
        stage: "review_change",
        stoppedAt: 5_000,
        stopReason: "review_limit",
      });
      h.runsRepo.createRun({
        runId: "run-completed",
        projectId: "proj-1",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        title: "Completed run",
        goal: "Ready to release",
        status: "completed",
        stage: "deliver_run",
        completedAt: 8_000,
        delivery: {
          ok: true,
          skipped: false,
          branchName: "feat/done",
          baseBranch: "main",
          commitSha: "b".repeat(40),
          pushed: true,
          prUrl: "https://github.com/org/repo/pull/9",
          prCommented: true,
          mergedToBase: false,
          branchDeleted: false,
          worktreeCleaned: true,
          summary: "PR ready",
          pullRequest: {
            url: "https://github.com/org/repo/pull/9",
            commit: "b".repeat(40),
            baseBranch: "main",
            goesLive: false,
            releasedAt: null,
          },
        },
      });

      const rpc = createV2RpcHandlers({
        driver: h.driver,
        lessons: h.lessonsService,
        coreBridgeService: h.coreBridgeService,
      });

      const stockClientCtx = { experimental_caller: { kind: "client" } } as never;
      const vkUnverifiedCtx = { experimental_vkCaller: { kind: "unverified-owner" } } as never;
      const vkOwnerUiCtx = { experimental_vkCaller: { kind: "owner-ui" } } as never;

      // 1. Stock client without new owner message: continue, startRun, releaseRun MUST ALL be refused
      const continueStock = await rpc.v2ControlRun(
        { runId: "run-awaiting", action: "continue" },
        stockClientCtx,
      );
      expect(continueStock.ok).toBe(false);
      expect(continueStock.reasonCode).toBe("owner_answer_required");

      const startStock = await rpc.v2StartRun(
        {
          runId: "run-new-stock",
          projectId: "proj-1",
          threadId: "thr-other",
          title: "Start from stock client",
          goal: "Should not bypass stopped run",
        },
        stockClientCtx,
      );
      expect(startStock.ok).toBe(false);
      expect(startStock.reasonCode).toBe("owner_answer_required");

      const releaseStock = await rpc.v2ReleaseRun(
        { runId: "run-completed" },
        stockClientCtx,
      );
      expect(releaseStock.ok).toBe(false);
      expect(releaseStock.reasonCode).toBe("owner_answer_required");

      // Unverified VK caller also MUST NOT get ui_owner_click
      const continueUnverified = await rpc.v2ControlRun(
        { runId: "run-awaiting", action: "continue" },
        vkUnverifiedCtx,
      );
      expect(continueUnverified.ok).toBe(false);
      expect(continueUnverified.reasonCode).toBe("owner_answer_required");

      // 2. Verified VK owner-ui click IS allowed without a new owner message
      const releaseVerified = await rpc.v2ReleaseRun(
        { runId: "run-completed" },
        vkOwnerUiCtx,
      );
      expect(releaseVerified.ok).toBe(true);

      // 3. Stock client WITH a genuine newer owner message IS allowed
      latestOwnerMessageAt = 6_000;
      const continueWithOwnerMsg = await rpc.v2ControlRun(
        { runId: "run-awaiting", action: "continue", answer: "Go ahead" },
        stockClientCtx,
      );
      expect(continueWithOwnerMsg.ok).toBe(true);
      await h.driver.settled();

      // 4. Stock client still allows pause / resume / close, while plugin & agent callers are rejected
      const pauseStock = await rpc.v2ControlRun({ runId: "run-awaiting", action: "pause" }, stockClientCtx);
      expect(pauseStock.ok).toBe(true);
      const agentRejected = await rpc.v2ControlRun(
        { runId: "run-awaiting", action: "resume" },
        { experimental_vkCaller: { kind: "agent-thread" } } as never,
      );
      expect(agentRejected.ok).toBe(false);
      expect(agentRejected.reasonCode).toBe("operator_caller_forbidden");
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-unknown-writer-state: refuses to start a new writer when an earlier failed stage has state=unknown", async () => {
    const stateByThread = new Map<string, { state: "running" | "stopping" | "idle" | "failed" | "archived" | "unknown"; stopConfirmed?: boolean }>();

    const h = createHarness({
      inspectThreadCompletion: async ({ threadId }) => {
        const entry = stateByThread.get(threadId) ?? { state: "idle" as const };
        return {
          threadId,
          state: entry.state,
          output: entry.state === "idle" ? "Done." : null,
          error: null,
          ...(entry.stopConfirmed === undefined ? {} : { stopConfirmed: entry.stopConfirmed }),
        };
      },
    });

    try {
      h.runsRepo.createRun({
        runId: "run-unknown-prev",
        projectId: "proj-1",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        title: "Unknown earlier writer",
        goal: "Implement feature",
        status: "running",
        stage: "code_slices",
        slices: [
          { id: "core", title: "Core", task: "Build core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] },
        ],
      });
      h.runsRepo.journalStage({
        runId: "run-unknown-prev",
        stageKey: "code:core:1",
        stage: "code",
        sliceId: "core",
        role: "coder",
        providerId: "google",
        model: "gemini-4-hydrogen",
        threadId: "thr-old-coder",
        status: "failed",
        summary: "timed out",
      });
      stateByThread.set("thr-old-coder", { state: "unknown", stopConfirmed: false });

      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.spawned).toHaveLength(0);

      // Once the old coder is confirmed idle, reconcile starts the replacement coder
      stateByThread.set("thr-old-coder", { state: "idle" });
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.spawned).toHaveLength(1);
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-unknown-writer-state: refuses to fall back to spawning a second writer when warm chat has state=unknown or pause stop is unconfirmed", async () => {
    const stateByThread = new Map<string, { state: "running" | "stopping" | "idle" | "failed" | "archived" | "unknown"; stopConfirmed?: boolean }>();

    const h = createHarness({
      inspectThreadCompletion: async ({ threadId }) => {
        const entry = stateByThread.get(threadId) ?? { state: "idle" as const };
        return {
          threadId,
          state: entry.state,
          output: entry.state === "idle" ? "Done." : null,
          error: null,
          ...(entry.stopConfirmed === undefined ? {} : { stopConfirmed: entry.stopConfirmed }),
        };
      },
    });

    try {
      h.runsRepo.createRun({
        runId: "run-unknown-warm",
        projectId: "proj-1",
        parentThreadId: "thr-owner-2",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        title: "Unknown warm writer",
        goal: "Fix build",
        status: "running",
        stage: "stage0_verify",
        slices: [
          { id: "core", title: "Core", task: "Build core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] },
        ],
      });
      h.runsRepo.journalStage({
        runId: "run-unknown-warm",
        stageKey: "code:core:1",
        stage: "code",
        sliceId: "core",
        role: "coder",
        providerId: "google",
        model: "gemini-4-hydrogen",
        threadId: "thr-warm-coder",
        status: "completed",
        verdict: "pass",
        summary: "Done",
      });
      h.runsRepo.journalStage({
        runId: "run-unknown-warm",
        stageKey: "stage0:core:0",
        stage: "stage0",
        sliceId: "core",
        role: "program",
        status: "completed",
        verdict: "fail",
        summary: "tsc failed",
        data: { blockers: ["src/core.ts:1 type error"] },
      });
      stateByThread.set("thr-warm-coder", { state: "unknown", stopConfirmed: false });

      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.spawned).toHaveLength(0);
      expect(h.continued).toHaveLength(0);

      // Once confirmed idle, warm build_fix reuses the existing warm chat
      stateByThread.set("thr-warm-coder", { state: "idle" });
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.spawned).toHaveLength(0);
      expect(h.continued).toHaveLength(1);
      expect(h.continued[0]!.threadId).toBe("thr-warm-coder");

      // Pausing while the active chat returns state=unknown & stopConfirmed=false keeps the stage open
      stateByThread.set("thr-warm-coder", { state: "unknown", stopConfirmed: false });
      const paused = await h.driver.controlRun({ runId: "run-unknown-warm", action: "pause" }, "ui_owner_click");
      expect(paused.ok).toBe(true);
      const detail = h.driver.getRun("run-unknown-warm");
      expect(detail.kind).toBe("v2");
      if (detail.kind === "v2") {
        const buildFix = detail.stages.find((s) => s.stage === "build_fix");
        expect(buildFix?.status).toBe("running");
      }
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-realtime-event-mismatch: publishes v2.* realtime events accepted by GraphOrchDirectiveCard and changesV2Runs", async () => {
    const h = createHarness();
    try {
      const started = await h.driver.startRun(
        {
          runId: "run-rt-1",
          projectId: "proj-1",
          threadId: "thr-owner",
          title: "Realtime test",
          goal: "Check realtime updates",
        },
        "ui_owner_click",
      );
      expect(started.ok).toBe(true);
      await h.driver.settled();

      expect(h.publishedEvents.length).toBeGreaterThan(0);
      const emitted = h.publishedEvents.at(-1)!.payload;
      expect(changesV2Runs(emitted)).toBe(true);

      const detail = h.driver.getRun("run-rt-1");
      mockRpcCall.mockResolvedValue(detail);

      render(
        createElement(GraphOrchDirectiveCard, {
          name: "graph-orch",
          attributes: { run: "run-rt-1" },
          children: "",
        } as never),
      );

      await waitFor(() => {
        expect(mockRpcCall).toHaveBeenCalledTimes(1);
      });
      expect(realtimeListeners.length).toBeGreaterThan(0);

      await act(async () => {
        for (const listener of realtimeListeners) {
          listener(emitted);
        }
      });

      await waitFor(() => {
        expect(mockRpcCall).toHaveBeenCalledTimes(2);
      });
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-close-active-workspace: keeps active coder stage open and skips workspace cleanup while stopConfirmed=false, then cleans up once stopped", async () => {
    let coderState: { state: "running" | "idle" | "unknown"; stopConfirmed?: boolean } = {
      state: "running",
      stopConfirmed: false,
    };

    const h = createHarness({
      inspectThreadCompletion: async ({ threadId }) => ({
        threadId,
        state: coderState.state,
        output: coderState.state === "idle" ? "Done." : null,
        error: null,
        ...(coderState.stopConfirmed === undefined ? {} : { stopConfirmed: coderState.stopConfirmed }),
      }),
    });

    try {
      h.runsRepo.createRun({
        runId: "run-close-active",
        projectId: "proj-1",
        parentThreadId: "thr-owner",
        environmentId: "env-copy",
        hostId: "host-1",
        workspaceRoot: "/work/copy",
        runWorkspace: runWorkspaceSchema.parse({
          mode: "own",
          sourcePath: "/work/repo",
          repoRoot: "/work/repo",
          worktreePath: "/work/copy",
          branchName: "feat/close-active",
          baseCommit: "a".repeat(40),
          startBranch: "main",
        }),
        title: "Active coder run",
        goal: "Build feature",
        status: "running",
        stage: "code_slices",
        slices: [
          { id: "core", title: "Core", task: "Build core", ownsPaths: ["src/core.ts"], dependsOn: [], doneWhen: ["ok"] },
        ],
      });
      h.runsRepo.journalStage({
        runId: "run-close-active",
        stageKey: "code:core:1",
        stage: "code",
        sliceId: "core",
        role: "coder",
        providerId: "google",
        model: "gemini-4-hydrogen",
        threadId: "thr-active-coder",
        status: "running",
      });

      const closed = await h.driver.controlRun({ runId: "run-close-active", action: "close" }, "ui_owner_click");
      expect(closed.ok).toBe(true);
      expect(closed.run?.status).toBe("closed");

      const detail = h.driver.getRun("run-close-active");
      expect(detail.kind).toBe("v2");
      if (detail.kind === "v2") {
        const coderStage = detail.stages.find((s) => s.stageKey === "code:core:1");
        expect(coderStage?.status).toBe("running");
      }
      expect(h.releaseRequests).toHaveLength(0);

      // Periodic worktree cleanup must also treat a closed run with open stages as active
      const copies = v2RunCopies(h.runsRepo).listRunsWithCopy("proj-1");
      expect(copies).toHaveLength(1);
      expect(copies[0]!.status).toBe("running");

      // Reconcile while still unconfirmed keeps stage open and workspace untouched
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      expect(h.releaseRequests).toHaveLength(0);

      // Once BB confirms the coder stopped on reconcile, the stage cancels and the workspace releases
      coderState = { state: "running", stopConfirmed: true };
      await h.driver.reconcileRunningRuns();
      await h.driver.settled();
      const after = h.driver.getRun("run-close-active");
      expect(after.kind).toBe("v2");
      if (after.kind === "v2") {
        expect(after.stages.find((s) => s.stageKey === "code:core:1")?.status).toBe("cancelled");
      }
      expect(h.releaseRequests).toEqual(["run-close-active"]);
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-workspace-identity: refuses missing or foreign environmentId instead of falling back to the default project checkout", async () => {
    const h = createHarness({
      resolveEnvironmentWorkspace: async ({ environmentId }) => {
        if (environmentId === "env-gone") {
          return { environmentId, projectId: null, workspacePath: null, hostId: null };
        }
        if (environmentId === "env-foreign") {
          return { environmentId, projectId: "proj-other", workspacePath: "/work/other", hostId: "host-other" };
        }
        throw new Error("environment lookup failed");
      },
    });
    try {
      const missingEnv = await h.driver.startRun(
        {
          runId: "run-env-gone",
          projectId: "proj-1",
          environmentId: "env-gone",
          title: "Missing env",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(missingEnv.ok).toBe(false);
      expect(missingEnv.reasonCode).toBe("no_project_folder");
      expect(missingEnv.message).toContain("env-gone");

      const missingEnvWithNamedFolder = await h.driver.startRun(
        {
          runId: "run-env-gone-named",
          projectId: "proj-1",
          environmentId: "env-gone",
          workspaceRoot: "/work/repo",
          hostId: "host-1",
          title: "Missing env with folder",
          goal: "Should still refuse explicit gone env",
        },
        "ui_owner_click",
      );
      expect(missingEnvWithNamedFolder.ok).toBe(false);
      expect(missingEnvWithNamedFolder.reasonCode).toBe("no_project_folder");
      expect(missingEnvWithNamedFolder.message).toContain("env-gone");

      const foreignEnv = await h.driver.startRun(
        {
          runId: "run-env-foreign",
          projectId: "proj-1",
          environmentId: "env-foreign",
          title: "Foreign env",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(foreignEnv.ok).toBe(false);
      expect(foreignEnv.reasonCode).toBe("no_project_folder");
      expect(foreignEnv.message).toContain("proj-other");

      const throwingEnv = await h.driver.startRun(
        {
          runId: "run-env-throws",
          projectId: "proj-1",
          environmentId: "env-throws",
          title: "Throwing env",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(throwingEnv.ok).toBe(false);
      expect(throwingEnv.reasonCode).toBe("no_project_folder");
      expect(throwingEnv.message).toContain("env-throws");

      expect(h.preparedCalls).toHaveLength(0);
      expect(h.locateProjectFolderCalls).toHaveLength(0);
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-workspace-identity: refuses when the chat working copy is unavailable or unanswered instead of taking the default checkout", async () => {
    const h = createHarness({
      resolveThreadWorkspace: async ({ threadId }) => {
        if (threadId === "thr-gone-copy") {
          return {
            threadId,
            projectId: "proj-1",
            environmentId: "env-gone-copy",
            workspacePath: null,
            hostId: null,
            isGitRepo: false,
            branchName: null,
          };
        }
        if (threadId === "thr-unanswered") {
          return {
            threadId,
            projectId: null,
            environmentId: null,
            workspacePath: null,
            hostId: null,
            isGitRepo: false,
            branchName: null,
            isUnanswered: true,
          };
        }
        throw new Error("thread lookup failed");
      },
    });
    try {
      const goneCopy = await h.driver.startRun(
        {
          runId: "run-thr-gone-copy",
          projectId: "proj-1",
          threadId: "thr-gone-copy",
          title: "Gone chat copy",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(goneCopy.ok).toBe(false);
      expect(goneCopy.reasonCode).toBe("no_project_folder");
      expect(goneCopy.message).toContain("env-gone-copy");

      const unanswered = await h.driver.startRun(
        {
          runId: "run-thr-unanswered",
          projectId: "proj-1",
          threadId: "thr-unanswered",
          title: "Unanswered chat",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(unanswered.ok).toBe(false);
      expect(unanswered.reasonCode).toBe("no_project_folder");
      expect(unanswered.message).toContain("thr-unanswered");

      const throwingChat = await h.driver.startRun(
        {
          runId: "run-thr-throws",
          projectId: "proj-1",
          threadId: "thr-throws",
          title: "Throwing chat",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(throwingChat.ok).toBe(false);
      expect(throwingChat.reasonCode).toBe("no_project_folder");
      expect(throwingChat.message).toContain("thr-throws");

      expect(h.preparedCalls).toHaveLength(0);
      expect(h.locateProjectFolderCalls).toHaveLength(0);

      // Explicit workspaceRoot + hostId overrides an unavailable chat copy cleanly
      const explicitPlace = await h.driver.startRun(
        {
          runId: "run-thr-explicit",
          projectId: "proj-1",
          threadId: "thr-gone-copy",
          workspaceRoot: "/work/explicit",
          hostId: "host-explicit",
          title: "Explicit folder and host",
          goal: "Use named place",
        },
        "ui_owner_click",
      );
      expect(explicitPlace.ok).toBe(true);
      expect(h.preparedCalls).toEqual([{ sourcePath: "/work/explicit", hostId: "host-explicit" }]);
      await h.driver.settled();
    } finally {
      h.db.close();
    }
  });

  it("verify-v2-workspace-identity: preserves an explicit subfolder under a valid environmentId or threadId and refuses mismatched folder/host", async () => {
    const h = createHarness({
      resolveEnvironmentWorkspace: async ({ environmentId }) => ({
        environmentId,
        projectId: "proj-1",
        workspacePath: "/work/repo",
        hostId: "host-1",
      }),
      resolveThreadWorkspace: async ({ threadId }) => ({
        threadId,
        projectId: "proj-1",
        environmentId: "env-1",
        workspacePath: "/work/repo",
        hostId: "host-1",
        isGitRepo: true,
        branchName: "main",
      }),
      locateProjectFolder: async () => ({
        projectId: "proj-1",
        workspacePath: "/work/repo",
        hostId: "host-1",
        environmentId: "env-1",
      }),
    });
    try {
      const envSubfolder = await h.driver.startRun(
        {
          runId: "run-env-sub",
          projectId: "proj-1",
          environmentId: "env-1",
          workspaceRoot: "/work/repo/packages/site",
          title: "Subfolder under env",
          goal: "Edit site package",
        },
        "ui_owner_click",
      );
      expect(envSubfolder.ok).toBe(true);
      expect(h.findSectionCalls[0]).toMatchObject({ workspaceRoot: "/work/repo/packages/site", hostId: "host-1" });
      expect(h.preparedCalls[0]).toEqual({ sourcePath: "/work/repo/packages/site", hostId: "host-1" });

      const envOutside = await h.driver.startRun(
        {
          runId: "run-env-outside",
          projectId: "proj-1",
          environmentId: "env-1",
          workspaceRoot: "/work/other",
          title: "Outside env",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(envOutside.ok).toBe(false);
      expect(envOutside.reasonCode).toBe("no_project_folder");

      const envWrongHost = await h.driver.startRun(
        {
          runId: "run-env-wrong-host",
          projectId: "proj-1",
          environmentId: "env-1",
          hostId: "host-other",
          title: "Wrong host for env",
          goal: "Should refuse",
        },
        "ui_owner_click",
      );
      expect(envWrongHost.ok).toBe(false);
      expect(envWrongHost.reasonCode).toBe("no_project_folder");

      const chatSubfolder = await h.driver.startRun(
        {
          runId: "run-chat-sub",
          projectId: "proj-1",
          threadId: "thr-1",
          workspaceRoot: "/work/repo/packages/api",
          title: "Subfolder under chat",
          goal: "Edit api package",
        },
        "ui_owner_click",
      );
      expect(chatSubfolder.ok).toBe(true);
      expect(h.preparedCalls[1]).toEqual({ sourcePath: "/work/repo/packages/api", hostId: "host-1" });

      const locateOutside = await h.driver.startRun(
        {
          runId: "run-locate-outside",
          projectId: "proj-1",
          workspaceRoot: "/work/unmatched",
          title: "Unmatched folder",
          goal: "Should refuse instead of joining with host-1",
        },
        "ui_owner_click",
      );
      expect(locateOutside.ok).toBe(false);
      expect(locateOutside.reasonCode).toBe("no_project_folder");

      const locateWrongHost = await h.driver.startRun(
        {
          runId: "run-locate-wrong-host",
          projectId: "proj-1",
          hostId: "host-other",
          title: "Unmatched host",
          goal: "Should refuse instead of taking host-1",
        },
        "ui_owner_click",
      );
      expect(locateWrongHost.ok).toBe(false);
      expect(locateWrongHost.reasonCode).toBe("no_project_folder");

      expect(h.preparedCalls).toHaveLength(2);
      await h.driver.settled();
    } finally {
      h.db.close();
    }
  });
});
